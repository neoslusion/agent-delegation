import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { packageDelegation, PLUGIN, ROOT } from '../scripts/dev/package-delegation.mjs';
import { taskRoot } from '../scripts/lib/task-api.mjs';
import { appendTaskEvent } from '../scripts/lib/task-events.mjs';

test('packaged plugin delegates, verifies and reports a result through MCP', { timeout: 30000 }, async () => {
  packageDelegation();
  const temp = realpathSync(tmpdir());
  const cache = mkdtempSync(join(temp, 'delegation-e2e-'));
  const plugin = join(cache, 'plugin');
  const client = new Client({ name: 'delegation-e2e', version: '1.0.0' });
  try {
    cpSync(PLUGIN, plugin, { recursive: true });
    assert.match(readFileSync(join(plugin, 'skills', 'delegate', 'SKILL.md'), 'utf8'), /^name: delegate$/m);
    const manifest = JSON.parse(readFileSync(join(plugin, '.mcp.json'), 'utf8'));
    const server = manifest.mcpServers.delegation;
    assert.equal(server.command, 'node');
    writeFileSync(join(cache, 'verify.cjs'), "require('node:fs').writeFileSync('verified.txt', 'verified');\n");
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: server.args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}', plugin)),
      cwd: cache,
      env: {
        AGENT_DELEGATION_DATA: join(cache, 'data'),
        AGENT_SESSION_ID: 'e2e-parent',
        CLAUDE_PROJECT_DIR: cache,
        CLAUDE_BINARY: join(ROOT, 'tests', 'fixtures', 'fake-executor.mjs'),
        CODEX_ACP_BINARY: join(ROOT, 'tests', 'fixtures', 'fake-rpc-provider.mjs'),
        RPC_FIXTURE_SCENARIO: JSON.stringify({ modes: ['read-only', 'workspace-write'] }),
        FAKE_EXECUTOR_SCENARIO: '{}',
      },
    }));
    const call = async (name, args) => {
      const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 10000 });
      return { isError: response.isError, text: response.content[0].text };
    };
    const assignment = { task: 'Reply with PONG', executor: 'claude', requestId: 'hello', checks: ['node verify.cjs'] };
    const launch = await call('delegate_task', assignment);
    assert.ok(!launch.isError, launch.text);
    const receipt = JSON.parse(launch.text);
    assert.equal(receipt.created, true);
    assert.match(receipt.wakeCommand, /--wake/);

    const waited = await call('task_wait', { taskId: receipt.taskId, timeoutMs: 8000 });
    assert.ok(!waited.isError, waited.text);
    const result = JSON.parse(waited.text);
    assert.equal(result.task.status, 'completed');
    assert.equal(result.task.result.response.trim(), 'PONG');
    assert.equal(result.task.checkResults[0].exitCode, 0);
    assert.equal(readFileSync(join(cache, 'verified.txt'), 'utf8'), 'verified');

    const retry = await call('delegate_task', assignment);
    assert.ok(!retry.isError, retry.text);
    assert.equal(JSON.parse(retry.text).taskId, receipt.taskId);
    assert.equal(JSON.parse(retry.text).created, false);
    const changed = await call('delegate_task', { ...assignment, checks: ['node other.cjs'] });
    assert.equal(changed.isError, true);
    assert.match(changed.text, /different acceptance checks/);

    const acp = await call('task_follow_up', { taskId: receipt.taskId, task: 'Reply with PONG', executor: 'codex', integration: 'acp' });
    assert.ok(!acp.isError, acp.text);
    const acpReceipt = JSON.parse(acp.text);
    assert.equal(acpReceipt.integration, 'acp');
    const acpResult = await call('task_wait', { taskId: acpReceipt.taskId, timeoutMs: 8000 });
    assert.ok(!acpResult.isError, acpResult.text);
    assert.equal(JSON.parse(acpResult.text).task.result.response, 'PONG');

    const env = { ...process.env, AGENT_DELEGATION_DATA: join(cache, 'data'), AGENT_SESSION_ID: 'e2e-parent' };
    const root = taskRoot(cache, env);
    for (let index = 0; index < 17; index++) appendTaskEvent(root, receipt.taskId, 'task.input_required', { summary: `input-${index}` });
    const cli = (script, args, input, overrides) => {
      const child = spawnSync(process.execPath, [join(plugin, 'scripts', script), ...args], {
        cwd: cache, env: { ...env, ...overrides }, input, encoding: 'utf8', windowsHide: true,
      });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    const read = (...args) => cli('agent-runner.mjs', ['notifications', ...args]);
    assert.deepEqual(read('--session-id', 'other-parent'), []);
    const initial = read();
    assert.equal(initial.length, 16);
    assert.deepEqual(read(), initial);
    const input = JSON.stringify({ cwd: cache, session_id: 'e2e-parent', hook_event_name: 'UserPromptSubmit' });
    const deliver = overrides => cli('delegation-notifications-hook.mjs', [], input, overrides);
    assert.deepEqual(deliver({ AGENT_DELEGATION_WORKER: '1' }), {});
    const delivered = JSON.parse(deliver().hookSpecificOutput.additionalContext.split('\n')[1]);
    assert.deepEqual(delivered.map(event => event.sequence), initial.map(event => event.sequence));
    const remaining = read('--ack');
    assert.ok(remaining.some(event => event.data.summary === 'input-16'));
    assert.ok([...initial, ...remaining].some(event => event.taskId === acpReceipt.taskId && event.type === 'task.completed'));
    assert.deepEqual(read(), []);
  } finally {
    await client.close();
    if (dirname(realpathSync(cache)) === temp) rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
  }
});
