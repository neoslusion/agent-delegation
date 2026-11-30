import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMain } from '../scripts/agent-runner.mjs';
import { taskRoot } from '../scripts/lib/task-api.mjs';
import { readJobFile } from '../scripts/lib/state.mjs';
import { readTaskEvents } from '../scripts/lib/task-events.mjs';
import { MODEL_UNAVAILABLE } from '../scripts/lib/executors/opencode.mjs';

const FREE_USAGE_ERROR = 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.';

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'opencode-cancel-'));
  const env = { ...process.env, AGENT_SESSION_ID: 'parent', AGENT_DELEGATION_DATA: cwd };
  delete env.AGENT_DELEGATION_WORKER;
  delete env.NODE_TEST_CONTEXT;
  return { cwd, env, root: taskRoot(cwd, env) };
}

async function command(c, args) {
  let output = '', error = '';
  const code = await runMain(args, { ...c, out: { write: text => { output += text; } }, err: { write: text => { error += text; } } });
  return { code, output, error, json: () => JSON.parse(output) };
}

function writeFakeOpencode(c) {
  writeFileSync(join(c.cwd, 'fake-opencode.mjs'), [
    "import { writeFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    "if (args[0] === '--version') { console.log('fake opencode 1'); process.exit(0); }",
    "if (args[0] === 'api') {",
    '  if (process.env.FAKE_ABORT_DELAY_MS) await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_ABORT_DELAY_MS)));',
    '  if (process.env.FAKE_ABORT_CAPTURE) writeFileSync(process.env.FAKE_ABORT_CAPTURE, JSON.stringify({ args }));',
    "  if (process.env.FAKE_ABORT_FAIL === '1') { console.error('abort unavailable'); process.exit(7); }",
    "  process.stdout.write(JSON.stringify({ interrupted: true }) + '\\n');",
    '  process.exit(0);',
    '}',
    "if (args[0] === 'run') {",
    '  for await (const chunk of process.stdin) {}',
    '  if (process.env.FAKE_RUN_ERROR) {',
    "    process.stdout.write(JSON.stringify({ type: 'error', error: { message: process.env.FAKE_RUN_ERROR } }) + '\\n');",
    '    process.exit(1);',
    '  }',
    "  process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: process.env.FAKE_SESSION_ID }) + '\\n');",
    '  if (process.env.FAKE_READY) writeFileSync(process.env.FAKE_READY, process.env.FAKE_SESSION_ID);',
    '  await new Promise(resolve => setTimeout(resolve, 60000));',
    '  process.exit(0);',
    '}',
    'process.exit(0);',
  ].join('\n'));
}

async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return false;
}

function prepare(c, label, extra = {}) {
  Object.assign(c.env, {
    OPENCODE_BINARY: join(c.cwd, 'fake-opencode.mjs'),
    FAKE_SESSION_ID: `ses_fake_${label}_${Date.now()}`,
    FAKE_ABORT_CAPTURE: join(c.cwd, 'abort.json'),
    FAKE_READY: join(c.cwd, 'ready'),
    ...extra,
  });
  writeFakeOpencode(c);
  return c;
}

async function delegateAndWait(c) {
  const delegated = await command(c, ['delegate', 'do some work', '--executor', 'opencode', '--json']);
  assert.equal(delegated.code, 0, delegated.error);
  const id = delegated.json().taskId;
  const sid = c.env.FAKE_SESSION_ID;
  assert.ok(await waitFor(() => existsSync(c.env.FAKE_READY)), 'the fake run never started');
  assert.ok(await waitFor(() => readJobFile(c.root, id)?.conversationId === sid), 'the session id was not persisted while the task was running');
  return { id, sid };
}

test('a running OpenCode task persists its session id and cancel aborts that session', async () => {
  const c = prepare(fixture(), 'ok');
  const { id, sid } = await delegateAndWait(c);
  assert.equal(readJobFile(c.root, id).status, 'running');

  const cancelled = await command(c, ['cancel', id]);
  assert.equal(cancelled.code, 0, cancelled.error);

  const call = JSON.parse(readFileSync(c.env.FAKE_ABORT_CAPTURE, 'utf8'));
  assert.equal(call.args[0], 'api');
  assert.equal(call.args[1], 'session.interrupt');
  assert.ok(call.args.includes(`sessionID=${sid}`), `abort did not use the task's session id: ${call.args.join(' ')}`);

  const event = readTaskEvents(c.root, id).find(item => item.type === 'task.provider_abort');
  assert.ok(event, 'task.provider_abort was not recorded');
  assert.equal(event.data.ok, true);
  assert.equal(event.data.method, 'opencode api session.interrupt');
  assert.equal(event.data.error, undefined);
  assert.equal(readJobFile(c.root, id).status, 'cancelled');
});

test('a slow `opencode api` abort is tolerated', { timeout: 60000 }, async () => {
  const c = prepare(fixture(), 'slow', { FAKE_ABORT_DELAY_MS: '7000' });
  const { id } = await delegateAndWait(c);
  assert.equal(readJobFile(c.root, id).status, 'running');

  const cancelled = await command(c, ['cancel', id]);
  assert.equal(cancelled.code, 0, cancelled.error);

  const event = readTaskEvents(c.root, id).find(item => item.type === 'task.provider_abort');
  assert.ok(event, 'task.provider_abort was not recorded');
  assert.equal(event.data.ok, true);
  assert.equal(event.data.error, undefined);
});

test('a failing provider abort is recorded with ok:false and the task is still cancelled', async () => {
  const c = prepare(fixture(), 'fail', { FAKE_ABORT_FAIL: '1' });
  const { id, sid } = await delegateAndWait(c);

  const cancelled = await command(c, ['cancel', id]);
  assert.equal(cancelled.code, 0, cancelled.error);

  const call = JSON.parse(readFileSync(c.env.FAKE_ABORT_CAPTURE, 'utf8'));
  assert.ok(call.args.includes(`sessionID=${sid}`));

  const event = readTaskEvents(c.root, id).find(item => item.type === 'task.provider_abort');
  assert.ok(event, 'task.provider_abort was not recorded');
  assert.equal(event.data.ok, false);
  assert.equal(event.data.method, 'opencode api session.interrupt');
  assert.match(event.data.error, /abort unavailable/);
  assert.equal(readJobFile(c.root, id).status, 'cancelled');
});

test('an OpenCode task that hits the executor timeout aborts its service session', { timeout: 60000 }, async () => {
  const c = prepare(fixture(), 'timeout');
  const delegated = await command(c, ['delegate', 'do some work', '--executor', 'opencode', '--timeout-ms', '6000', '--json']);
  assert.equal(delegated.code, 0, delegated.error);
  const id = delegated.json().taskId;
  const sid = c.env.FAKE_SESSION_ID;

  assert.ok(await waitFor(() => readJobFile(c.root, id)?.status === 'failed', 30000), 'the timed-out task never became failed');

  const call = JSON.parse(readFileSync(c.env.FAKE_ABORT_CAPTURE, 'utf8'));
  assert.equal(call.args[0], 'api');
  assert.equal(call.args[1], 'session.interrupt');
  assert.ok(call.args.includes(`sessionID=${sid}`), `abort did not use the task's session id: ${call.args.join(' ')}`);

  const event = readTaskEvents(c.root, id).find(item => item.type === 'task.provider_abort');
  assert.ok(event, 'task.provider_abort was not recorded');
  assert.equal(event.data.ok, true);
  assert.match(readJobFile(c.root, id).errorMessage, /timed out/);
  assert.equal(readJobFile(c.root, id).unavailable, undefined);
});

test('MODEL_UNAVAILABLE matches OpenCode\'s free usage limit message', () => {
  assert.equal(MODEL_UNAVAILABLE.test(FREE_USAGE_ERROR), true);
});

test('a failed OpenCode task from a usage limit is marked unavailable', async () => {
  const c = prepare(fixture(), 'usage', { FAKE_RUN_ERROR: FREE_USAGE_ERROR });
  const delegated = await command(c, ['delegate', 'do some work', '--executor', 'opencode', '--json']);
  assert.equal(delegated.code, 0, delegated.error);
  const id = delegated.json().taskId;

  assert.ok(await waitFor(() => readJobFile(c.root, id)?.status === 'failed', 15000), 'the usage-limited task never became failed');
  const job = readJobFile(c.root, id);
  assert.equal(job.unavailable, true);
  const event = readTaskEvents(c.root, id).find(item => item.type === 'task.failed');
  assert.ok(event, 'task.failed was not recorded');
  assert.equal(event.data.unavailable, true);
});

test('a quality failure from OpenCode is not marked unavailable', async () => {
  const c = prepare(fixture(), 'quality', { FAKE_RUN_ERROR: 'Compilation failed: something broke' });
  const delegated = await command(c, ['delegate', 'do some work', '--executor', 'opencode', '--json']);
  assert.equal(delegated.code, 0, delegated.error);
  const id = delegated.json().taskId;

  assert.ok(await waitFor(() => readJobFile(c.root, id)?.status === 'failed', 15000), 'the failed task never became failed');
  const job = readJobFile(c.root, id);
  assert.equal(job.status, 'failed');
  assert.equal(job.unavailable, undefined);
  const event = readTaskEvents(c.root, id).find(item => item.type === 'task.failed');
  assert.ok(event, 'task.failed was not recorded');
  assert.equal(event.data.unavailable, undefined);
});
