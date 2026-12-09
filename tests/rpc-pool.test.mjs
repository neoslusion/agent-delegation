import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from '../scripts/lib/fs.mjs';
import { runCodexAppServer } from '../scripts/lib/executors/codex-app-server.mjs';
import { runAntigravityAcp } from '../scripts/lib/executors/antigravity-acp.mjs';
import { runMain } from '../scripts/agent-runner.mjs';

const binary = join(import.meta.dirname, 'fixtures/fake-rpc-provider.mjs');

function pooledFixture(scenario = {}) {
  const cwd = makeTempDir('pool-cwd-');
  const dataRoot = makeTempDir('pool-data-');
  const capture = join(cwd, 'capture.jsonl');
  const env = {
    ...process.env,
    AGENT_DELEGATION_DATA: dataRoot,
    AGENT_DELEGATION_POOL: '1',
    AGENT_DELEGATION_POOL_STRICT: '1',
    AGENT_DELEGATION_POOL_IDLE_MS: '15000',
    RPC_FIXTURE_SCENARIO: JSON.stringify(scenario),
    RPC_FIXTURE_CAPTURE: capture,
  };
  const records = () => readFileSync(capture, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  return { cwd, dataRoot, env, records };
}

async function runCli(argv, env) {
  let out = '', err = '';
  const code = await runMain(argv, { env, out: { write: s => { out += s; } }, err: { write: s => { err += s; } } });
  return { code, out, err };
}

test('warm provider pool reuses initialized Codex App Server across turns and reports status/stop', async () => {
  const c = pooledFixture();
  try {
    const events1 = [], events2 = [];
    const r1 = await runCodexAppServer({ prompt: 'turn 1', options: { binary, timeoutMs: 5000 }, onTaskEvent: e => events1.push(e) }, c);
    assert.equal(r1.status, 'completed', r1.error);
    assert.equal(events1.find(e => e.type === 'session.started')?.data?.pooled, false);

    const r2 = await runCodexAppServer({ prompt: 'turn 2', options: { binary, conversation: r1.conversationId, timeoutMs: 5000 }, onTaskEvent: e => events2.push(e) }, c);
    assert.equal(r2.status, 'completed', r2.error);
    assert.equal(events2.find(e => e.type === 'session.started')?.data?.pooled, true);

    const initCalls = c.records().filter(r => r.method === 'initialize');
    assert.equal(initCalls.length, 1, 'second turn should reuse the already-initialized app-server');

    const status = await runCli(['pool', 'status', '--json'], c.env);
    assert.equal(status.code, 0, status.err);
    const parsed = JSON.parse(status.out);
    assert.equal(parsed.running, true);
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0].kind, 'codex-app-server');
    assert.equal(parsed.entries[0].busy, false);
  } finally {
    const stopped = await runCli(['pool', 'stop', '--json'], c.env);
    assert.equal(stopped.code, 0, stopped.err);
  }
});

test('warm provider pool reuses initialized ACP server and evicts failed providers', async () => {
  const c = pooledFixture({ permission: true });
  try {
    const events1 = [], events2 = [];
    const r1 = await runAntigravityAcp({ prompt: 'acp 1', options: { binary, approveAll: true, timeoutMs: 5000 }, onTaskEvent: e => events1.push(e) }, c);
    assert.equal(r1.status, 'completed', r1.error);
    assert.equal(events1.find(e => e.type === 'session.started')?.data?.pooled, false);

    const r2 = await runAntigravityAcp({ prompt: 'acp 2', options: { binary, approveAll: true, conversation: r1.conversationId, timeoutMs: 5000 }, onTaskEvent: e => events2.push(e) }, c);
    assert.equal(r2.status, 'completed', r2.error);
    assert.equal(events2.find(e => e.type === 'session.started')?.data?.pooled, true);

    const initCalls = c.records().filter(r => r.method === 'initialize');
    assert.equal(initCalls.length, 1, 'second ACP turn should skip initialize');

    // A failed turn (unknown model) must discard the provider rather than leave dirty state in the pool.
    const bad = await runAntigravityAcp({ prompt: 'bad', options: { binary, model: 'does-not-exist', timeoutMs: 5000 } }, c);
    assert.equal(bad.status, 'failed');
    const status = await runCli(['pool', 'status', '--json'], c.env);
    const parsed = JSON.parse(status.out);
    assert.equal(parsed.entries.length, 0, 'failed turn must evict the leased provider');
  } finally {
    await runCli(['pool', 'stop', '--json'], c.env);
  }
});
