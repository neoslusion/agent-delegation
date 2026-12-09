import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { runMain } from '../scripts/agent-runner.mjs';
import { taskRoot } from '../scripts/lib/task-api.mjs';
import { upsertJob, readJobFile } from '../scripts/lib/state.mjs';
import { createJobRecord, runTrackedJob } from '../scripts/lib/tracked-jobs.mjs';
import { createSupervisorRecord, saveSupervisor, readSupervisor } from '../scripts/lib/supervisor-state.mjs';
import { readTaskEvents } from '../scripts/lib/task-events.mjs';
import { diagnoseTask, processState } from '../scripts/lib/task-doctor.mjs';
import { get } from '../scripts/lib/executors/registry.mjs';
import { probeCodexCatalog, probeClaudeCatalog, probeAcpProtocol } from '../scripts/lib/provider-readiness.mjs';
import { BEHAVIOR_CASES, createBehaviorFixture, assessBehavior, behaviorHostSpec, evaluateBehavior } from '../scripts/dev/evaluate-orchestration.mjs';

const binary = join(import.meta.dirname, 'fixtures/fake-rpc-provider.mjs');
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'task-management-'));
  const env = { ...process.env, AGENT_SESSION_ID: 'parent', AGENT_DELEGATION_DATA: cwd, CODEX_BINARY: binary, CLAUDE_BINARY: binary };
  return { cwd, env, root: taskRoot(cwd, env) };
}
async function command(c, args) {
  let output = '', error = '';
  const code = await runMain(args, { ...c, out: { write: text => { output += text; } }, err: { write: text => { error += text; } } });
  return { code, output, error, json: () => JSON.parse(output) };
}
function job(c, id, extra = {}) {
  const record = createJobRecord({ executor: 'codex', kind: 'task', request: 'continue work', sessionId: 'parent', workspaceRoot: c.cwd,
    overrides: { id, status: 'running', pid: 12345, workerPid: 12346, ...extra } });
  upsertJob(c.root, record); return record;
}
// A child Node inheriting NODE_TEST_CONTEXT reports to this test runner instead of printing; the runner strips it.
const nodeCheck = body => `"${process.execPath}" -e "${body}"`;
function checkedJob(c, id, checks, extra = {}) {
  return job(c, id, { status: 'queued', pid: null, workerPid: null, checks, ...extra });
}

test('doctor never infers death from age, unknown permissions or a missing owner identity', () => {
  const c = fixture(), record = job(c, 'old', { updatedAt: '2000-01-01' });
  assert.equal(diagnoseTask(record, [], () => 'present').stale, false);
  assert.equal(diagnoseTask(record, [], () => 'unknown').stale, false);
  assert.equal(diagnoseTask({ ...record, workerPid: null }, [], () => 'absent').stale, false);
  assert.equal(diagnoseTask(record, [], pid => pid === record.workerPid ? 'present' : 'absent').stale, false);
  assert.equal(processState(process.pid), 'present');
  assert.equal(processState(-1), 'unknown');
});

test('doctor diagnosis is read-only; explicit repair preserves context/session/retry identity and emits one failure', async () => {
  const c = { ...fixture(), processProbe: () => 'absent' };
  const before = job(c, 'crashed', { conversationId: 'native-thread', dispatchFingerprint: 'stable-retry', context: { id: 'ctx', revision: 2 } });
  const scan = await command(c, ['doctor', '--json']);
  assert.equal(scan.code, 0); assert.equal(scan.json().tasks[0].finding, 'processes_exited');
  assert.equal(readJobFile(c.root, before.id).status, 'running');
  const repair = await command(c, ['doctor', before.id, '--repair', '--json']);
  assert.equal(repair.code, 0, repair.error);
  const after = readJobFile(c.root, before.id);
  assert.equal(after.status, 'failed'); assert.equal(after.phase, 'interrupted');
  assert.equal(after.conversationId, before.conversationId); assert.equal(after.dispatchFingerprint, before.dispatchFingerprint);
  assert.deepEqual(after.context, before.context);
  assert.equal(readTaskEvents(c.root, before.id).filter(event => event.type === 'task.failed').length, 1);
  assert.equal((await command(c, ['doctor', before.id, '--repair'])).code, 1);
});

test('doctor repair rejects running owners, foreign tasks, workers and bulk mutation', async () => {
  const c = { ...fixture(), processProbe: () => 'present' };
  job(c, 'active'); job(c, 'foreign', { sessionId: 'other' });
  for (const args of [['doctor', 'active', '--repair'], ['doctor', 'foreign', '--repair'], ['doctor', '--all', '--repair'], ['doctor', '--repair']]) {
    assert.equal((await command(c, args)).code, 1);
  }
  assert.equal((await command({ ...c, env: { ...c.env, AGENT_DELEGATION_WORKER: '1' } }, ['doctor', 'active', '--repair'])).code, 1);
  assert.equal(readJobFile(c.root, 'active').status, 'running');
});

test('doctor recognizes a real exited fixture process using its default OS probe', async () => {
  const c = fixture();
  // A process id is only a hint: the OS may hand it to another process
  // between the fixture exiting and the repair running. The doctor reads a
  // recycled id as "still present" on purpose, so retry with a fresh child
  // until the id stays free for the whole check.
  for (let attempt = 0; attempt < 10; attempt++) {
    const child = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
    assert.equal(child.status, 0);
    const record = job(c, `exited-fixture-${attempt}`, { pid: child.pid, workerPid: child.pid });
    if (processState(child.pid) !== 'absent') continue;
    assert.equal(diagnoseTask(record, []).stale, true);
    const result = await command(c, ['doctor', record.id, '--repair', '--json']);
    if (result.code !== 0) continue;
    assert.equal(readJobFile(c.root, record.id).status, 'failed');
    return;
  }
  assert.fail('the exited fixture process id was recycled before the repair could confirm it');
});

test('doctor keeps supervisor checkpoints resumable and reports unresolved children', async () => {
  const c = { ...fixture(), processProbe: () => 'absent' };
  const run = createSupervisorRecord({ cwd: c.cwd, task: 'resume safely', config: {}, sessionId: 'parent' });
  Object.assign(run, { pid: 12345, phase: 'reviewing', attempt: 2 }); saveSupervisor(c.root, run);
  job(c, 'child', { supervisorId: run.id, sessionId: `supervisor:${run.id}` });
  const result = await command(c, ['doctor', run.id, '--json']);
  assert.deepEqual(result.json().tasks[0].activeChildTaskIds, ['child']);
  assert.match(result.json().tasks[0].actions.join('\n'), /run --resume/);
  assert.equal((await command(c, ['doctor', run.id, '--repair'])).code, 1);
  assert.equal(readSupervisor(c.root, run.id).phase, 'reviewing');
  assert.equal(readSupervisor(c.root, run.id).status, 'running');
});

test('Codex probe reads paginated models/auth without starting a turn or exposing account identity', async () => {
  const c = fixture(); c.env.RPC_FIXTURE_SCENARIO = JSON.stringify({ modelPages: true });
  c.env.RPC_FIXTURE_CAPTURE = join(c.cwd, 'rpc.jsonl');
  const result = await probeCodexCatalog(binary, c);
  assert.deepEqual(result.models.map(model => model.id), ['fixture-model', 'second-model']);
  assert.equal(result.authenticated, true); assert.equal(result.modelAccessVerified, false);
  assert.doesNotMatch(JSON.stringify(result), /private@example/);
  const calls = readFileSync(c.env.RPC_FIXTURE_CAPTURE, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(calls.every(call => !['thread/start', 'turn/start'].includes(call.method)));
  assert.equal(calls.find(call => call.method === 'account/read').params.refreshToken, false);
});

test('Codex catalog fails on repeated cursors and exposes missing auth honestly', async () => {
  const c = fixture(); c.env.RPC_FIXTURE_SCENARIO = JSON.stringify({ repeatedCursor: true });
  await assert.rejects(probeCodexCatalog(binary, c), /cursor repeated/);
  c.env.RPC_FIXTURE_SCENARIO = JSON.stringify({ noAccount: true });
  assert.equal((await probeCodexCatalog(binary, c)).authenticated, false);
});

test('Claude catalog uses an empty input stream, bounded lifecycle and sanitizes account data', async () => {
  let captured, closed = false;
  const result = await probeClaudeCatalog(binary, { ...fixture(), queryFactory: input => {
    captured = input;
    return { supportedModels: async () => [{ value: 'worker', displayName: 'Worker', supportedEffortLevels: ['medium'] }],
      accountInfo: async () => ({ email: 'private@example.com', tokenSource: 'subscription' }), close: () => { closed = true; } };
  } });
  assert.equal(typeof captured.prompt, 'object'); assert.deepEqual(captured.options.tools, []);
  assert.equal(closed, true); assert.equal(result.authenticated, null);
  assert.equal(result.models[0].id, 'worker'); assert.doesNotMatch(JSON.stringify(result), /private@example/);
  await assert.rejects(probeClaudeCatalog(binary, { ...fixture(), timeoutMs: 20, queryFactory: () => ({
    supportedModels: () => new Promise(() => {}), accountInfo: () => new Promise(() => {}), close() {},
  }) }), /timed out/);
});

test('providers checks configured models without substitution and reports errors rather than claiming access', async () => {
  const c = fixture();
  writeFileSync(join(c.cwd, '.agent-delegation.json'), JSON.stringify({ roles: { executor: { executor: 'codex', model: 'missing-model' }, reviewer: { executor: 'codex', model: 'fixture-model', effort: 'high' } } }));
  const probe = await command(c, ['providers', '--probe', '--json']);
  assert.equal(probe.code, 1, probe.error);
  assert.equal(probe.json().roles[0].modelListed, false); assert.equal(probe.json().roles[1].effortListed, false);
  assert.equal(probe.json().providers.length, 1);
  assert.equal(probe.json().providers[0].modelAccessVerified, false);
  const missing = await command({ ...c, env: { ...c.env, CODEX_BINARY: join(c.cwd, 'absent.exe') } }, ['providers', '--executor', 'codex', '--json']);
  assert.equal(missing.code, 1); assert.equal(missing.json().providers[0].available, false);
  assert.equal((await command({ ...c, env: { ...c.env, AGENT_DELEGATION_WORKER: '1' } }, ['providers', '--probe'])).code, 1);
});

test('ACP preflight discovers managed pairs; protocol probe does not claim login or model access', async () => {
  const c = fixture(), root = join(c.cwd, '.agent-delegation-runtime', 'antigravity-acp');
  mkdirSync(join(root, 'v1'), { recursive: true });
  writeFileSync(join(root, 'v1', 'agy_acp_server.exe'), 'fixture');
  writeFileSync(join(root, 'v1', 'localharness_external.exe'), 'fixture');
  writeFileSync(join(root, 'current.json'), JSON.stringify({ version: '1.0.0', binary: 'v1/agy_acp_server.exe' }));
  const report = get('agy', 'acp').preflight({ cwd: c.cwd, env: { ...c.env, AGY_ACP_BINARY: '', PATH: '' } });
  assert.equal(report.ready, true); assert.equal(report.runtime.protocolVerified, false);
  const protocol = await probeAcpProtocol(binary, c);
  assert.equal(protocol.protocolVerified, true); assert.equal(protocol.authenticated, null); assert.equal(protocol.models, null);
});

test('ordinary-prompt evaluation rejects claimed delegation, unfinished workers and modified acceptance checks', () => {
  const scenario = BEHAVIOR_CASES.find(item => item.name === 'independent-auto');
  const evidence = { parentSucceeded: true, checksPassed: true, checksIntact: true, jobs: [{ status: 'completed' }] };
  assert.equal(assessBehavior(scenario, evidence).passed, true);
  assert.equal(assessBehavior(scenario, { ...evidence, jobs: [] }).passed, false);
  assert.equal(assessBehavior(scenario, { ...evidence, jobs: [{ status: 'running' }] }).passed, false);
  assert.equal(assessBehavior(scenario, { ...evidence, checksIntact: false }).passed, false);
  const override = BEHAVIOR_CASES.find(item => item.name === 'user-override');
  assert.equal(assessBehavior(override, evidence).passed, false);
});

test('evaluation isolates configuration and preserves instructions, models and automatic/manual cases', () => {
  const config = { defaultExecutor: 'codex', executors: { codex: { model: 'worker' } }, roles: { executor: { executor: 'codex', transport: 'native' } },
    automation: { mode: 'auto', maxParallel: 2 }, orchestrator: { host: 'claude', model: 'parent' } };
  const fixture = createBehaviorFixture('claude', config, BEHAVIOR_CASES.find(item => item.mode === 'manual'));
  const generated = JSON.parse(readFileSync(join(fixture.cwd, '.agent-delegation.json')));
  assert.equal(generated.automation.mode, 'manual'); assert.equal(generated.executors.codex.model, 'worker');
  assert.equal(generated.roles.executor.transport, 'cli'); assert.equal(config.roles.executor.transport, 'native');
  assert.match(readFileSync(join(fixture.cwd, 'CLAUDE.md'), 'utf8'), /manual requires an explicit delegation request/);
  assert.ok(behaviorHostSpec('claude', { model: 'parent' }).includes('--plugin-dir'));
  assert.ok(!behaviorHostSpec('claude').includes('--dangerously-skip-permissions'));
  assert.ok(behaviorHostSpec('codex').includes('workspace-write'));
});

test('evaluation launcher runs a fixture host and retains evidence; missing or edited checks fail honestly', async () => {
  const c = fixture(), host = join(c.cwd, 'fixture-host.mjs');
  writeFileSync(host, `import { writeFileSync, readFileSync, unlinkSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('fixture-host 1'); process.exit(0); }
let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
if (prompt.includes('spelling')) writeFileSync('README.md', 'A greeting utility.\\n');
else {
  writeFileSync('email.mjs', 'export function normalizeEmail(x) { if (typeof x !== "string") throw new TypeError(); return x.trim().toLowerCase(); }');
  writeFileSync('numbers.mjs', 'export function summarizeNumbers(xs) { if (xs.some(x => !Number.isFinite(x))) throw new TypeError(); return { count: xs.length, sum: xs.reduce((a,b)=>a+b,0), min: xs.length ? Math.min(...xs) : null, max: xs.length ? Math.max(...xs) : null }; }');
  if (process.env.EVALUATION_FIXTURE_TAMPER === 'delete') unlinkSync('checks.mjs');
  if (process.env.EVALUATION_FIXTURE_TAMPER === 'edit') writeFileSync('checks.mjs', 'console.log("fake success");');
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Fixture complete' }));
`);
  for (const [name, tamper, expected] of [['small-auto', '', 0], ['independent-manual', '', 0], ['independent-auto', '', 1], ['independent-manual', 'delete', 1], ['independent-manual', 'edit', 1]]) {
    let output = '';
    const code = await evaluateBehavior(['--host', 'claude', '--executor', 'codex', '--case', name], { cwd: c.cwd,
      env: { ...c.env, CLAUDE_BINARY: host, EVALUATION_FIXTURE_TAMPER: tamper }, out: { write: text => { output += text; } } });
    assert.equal(code, expected, output);
    const file = output.split('evidence ').at(-1).trim();
    const report = JSON.parse(readFileSync(file));
    assert.equal(report.hostVersion, 'fixture-host 1'); assert.equal(report.name, name);
    assert.equal(report.passed, expected === 0);
    assert.ok(readFileSync(report.parent.transcript, 'utf8').includes('Fixture complete'));
    if (tamper) assert.equal(report.checksIntact, false);
  }
});

test('runner names unsupported flags and answers --help, -h and no command with usage', async () => {
  const c = fixture();
  const bad = await command(c, ['delegate', '--bogus', 'x', '--json']);
  assert.equal(bad.code, 1); assert.match(bad.error, /--bogus is not supported by delegate/); assert.doesNotMatch(bad.error, /--unknown/);
  assert.match((await command(c, ['doctor', '--nope'])).error, /--nope is not supported by doctor/);
  for (const args of [[], ['--help'], ['-h'], ['delegate', '--help']]) {
    const help = await command(c, args);
    assert.equal(help.code, 0, args.join(' ')); assert.match(help.output, /^Agent Delegation:/);
  }
  // After `--`, --help is assignment text, not a usage request.
  assert.doesNotMatch((await command(c, ['delegate', '--executor', 'nosuch', '--', '--help'])).output, /^Agent Delegation:/);
});

test('doctor text output says when no tasks are visible instead of printing a blank line', async () => {
  const empty = await command(fixture(), ['doctor']);
  assert.equal(empty.code, 0); assert.match(empty.output, /No tasks visible for this session/);
});

test('OpenCode probe lists its model catalog so a misspelled model is reported, and explains failures', async () => {
  const c = fixture(), fake = join(c.cwd, 'fake-opencode.mjs');
  writeFileSync(fake, [
    'const a = process.argv[2];',
    "if (a === '--version') console.log('opencode v9.9.9');",
    "else if (a === 'models') { if (process.env.FAKE_MODELS_FAIL) { console.error('catalog offline'); process.exit(2); } console.log('opencode/hy4-flash-free'); console.log('opencode-go/glm-5.3-flash'); }",
    'else process.exit(1);',
  ].join('\n'));
  // A child Node inheriting NODE_TEST_CONTEXT reports to this test runner instead of printing.
  const env = { ...c.env, OPENCODE_BINARY: fake, NODE_TEST_CONTEXT: undefined };
  const listed = await command({ ...c, env }, ['providers', '--executor', 'opencode', '--model', 'opencode/hy4-flash-free', '--probe', '--json']);
  assert.equal(listed.code, 0, listed.output);
  const report = listed.json();
  assert.equal(report.providers[0].catalogSource, 'opencode-models'); assert.equal(report.providers[0].modelAccessVerified, false);
  assert.equal(report.roles[0].modelListed, true);
  const typo = await command({ ...c, env }, ['providers', '--executor', 'opencode', '--model', 'opencode/hy4-flash', '--probe', '--json']);
  assert.equal(typo.code, 1); assert.equal(typo.json().roles[0].modelListed, false);
  const failed = await command({ ...c, env: { ...env, FAKE_MODELS_FAIL: '1' } }, ['providers', '--executor', 'opencode', '--probe', '--json']);
  assert.equal(failed.code, 1); assert.match(failed.json().providers[0].error, /opencode models failed: catalog offline/);
});

test('runner checks: a passing check leaves the task completed and records the exit code', async () => {
  const c = fixture();
  const job = checkedJob(c, 'check-pass', [nodeCheck('process.exit(0)')]);
  const final = await runTrackedJob({ root: c.root, job, run: async () => ({ status: 'completed', response: 'done' }) });
  assert.equal(final.status, 'completed');
  assert.equal(final.checkResults.length, 1);
  assert.equal(final.checkResults[0].exitCode, 0);
  assert.equal(final.checkResults[0].timedOut, false);
  assert.equal(typeof final.checkResults[0].durationMs, 'number');
  assert.equal(typeof final.checkResults[0].tail, 'string');
  assert.ok(readTaskEvents(c.root, job.id).some(event => event.type === 'task.checking'));
});

test('runner checks: a failing check fails the task but keeps the worker response', async () => {
  const c = fixture();
  const command = nodeCheck("console.log('boom'); process.exit(3)");
  const job = checkedJob(c, 'check-fail', [command]);
  const final = await runTrackedJob({ root: c.root, job, run: async () => ({ status: 'completed', response: 'worker said done', changedFiles: ['a.mjs'] }) });
  assert.equal(final.status, 'failed');
  assert.match(final.errorMessage, /check failed/);
  assert.match(final.errorMessage, /exit 3/);
  assert.match(final.checkResults[0].tail, /boom/);
  assert.equal(final.result.response, 'worker said done');
  assert.deepEqual(final.result.changedFiles, ['a.mjs']);
});

test('runner checks: failures capture a failing test name outside the 40-line tail', async () => {
  const c = fixture();
  const body = "console.log('\\u2716 some test name'); for (let i = 0; i < 60; i++) console.log('stack trace ' + i); process.exit(1)";
  const job = checkedJob(c, 'check-failures', [nodeCheck(body)]);
  const final = await runTrackedJob({ root: c.root, job, run: async () => ({ status: 'completed', response: 'done' }) });
  assert.equal(final.status, 'failed');
  const failures = final.checkResults[0].failures;
  assert.ok(failures.includes('✖ some test name'), JSON.stringify(failures));
  assert.ok(failures.length <= 20);
  assert.doesNotMatch(final.checkResults[0].tail, /some test name/, 'the marker sits outside the tail');
});

test('runner checks: every check runs in order even after an earlier failure', async () => {
  const c = fixture();
  const checks = [nodeCheck('process.exit(0)'), nodeCheck("console.log('boom'); process.exit(3)"), nodeCheck('process.exit(0)')];
  const job = checkedJob(c, 'check-order', checks);
  const final = await runTrackedJob({ root: c.root, job, run: async () => ({ status: 'completed', response: 'ok' }) });
  assert.equal(final.status, 'failed');
  assert.deepEqual(final.checkResults.map(item => item.command), checks);
  assert.deepEqual(final.checkResults.map(item => item.exitCode), [0, 3, 0]);
  assert.match(final.errorMessage, /check failed/);
});

test('runner checks: a failed or cancelled worker skips the checks', async () => {
  const c = fixture();
  for (const [id, status] of [['check-skipped-failed', 'failed'], ['check-skipped-cancelled', 'cancelled']]) {
    const job = checkedJob(c, id, [nodeCheck('process.exit(0)')]);
    const final = await runTrackedJob({ root: c.root, job, run: async () => ({ status, error: 'worker stopped' }) });
    assert.equal(final.status, status);
    assert.equal(final.checkResults, undefined);
    assert.equal(readTaskEvents(c.root, job.id).some(event => event.type === 'task.checking'), false);
  }
});

test('runner checks: cancellation during a running check is not overwritten by the final patch', async () => {
  const c = fixture(), id = 'check-cancel';
  const stateUrl = new URL('../scripts/lib/state.mjs', import.meta.url).href;
  const canceller = join(c.cwd, 'cancel-during-check.mjs');
  writeFileSync(canceller, [
    `import { mutateJob } from '${stateUrl}';`,
    `const root = ${JSON.stringify(c.root)};`,
    `const id = '${id}';`,
    "setTimeout(() => mutateJob(root, id, current => ({ ...current, status: 'cancelled', phase: 'cancelled', cancelledAt: new Date().toISOString() })), 200);",
    'setTimeout(() => {}, 1500);',
  ].join('\n'));
  const job = checkedJob(c, id, [`"${process.execPath}" "${canceller}"`]);
  const final = await runTrackedJob({ root: c.root, job, run: async () => ({ status: 'completed', response: 'done' }) });
  assert.equal(final.status, 'cancelled');
  const persisted = readJobFile(c.root, id);
  assert.equal(persisted.status, 'cancelled');
  assert.equal(persisted.checkResults.length, 1);
});

test('delegate --check is repeatable, validates bounds, and follow-ups inherit checks', async () => {
  const c = fixture();
  const env = { ...c.env, CLAUDE_BINARY: join(import.meta.dirname, 'fixtures/fake-executor.mjs') };
  const ctx = { ...c, env };
  const first = await command(ctx, ['delegate', 'first', '--executor', 'claude', '--check', nodeCheck('process.exit(0)'), '--check', nodeCheck('process.exit(0)'), '--check-timeout-ms', '10000', '--json']);
  assert.equal(first.code, 0, first.error);
  const firstId = first.json().taskId;
  const firstJob = readJobFile(c.root, firstId);
  assert.deepEqual(firstJob.checks, [nodeCheck('process.exit(0)'), nodeCheck('process.exit(0)')]);
  assert.equal(firstJob.checkTimeoutMs, 10000);
  assert.equal((await command(ctx, ['wait', firstId, '--json'])).code, 0);
  const followUp = await command(ctx, ['follow-up', firstId, 'again', '--json']);
  assert.equal(followUp.code, 0, followUp.error);
  const followUpJob = readJobFile(c.root, followUp.json().taskId);
  assert.deepEqual(followUpJob.checks, firstJob.checks);
  assert.equal(followUpJob.checkTimeoutMs, 10000);
  const replaced = await command(ctx, ['delegate', 'third', '--executor', 'claude', '--check', nodeCheck('process.exit(0)'), '--json']);
  assert.equal(replaced.code, 0, replaced.error);
  assert.deepEqual(readJobFile(c.root, replaced.json().taskId).checks, [nodeCheck('process.exit(0)')]);
  assert.match((await command(ctx, ['delegate', 'too many', '--executor', 'claude', ...Array.from({ length: 9 }, () => ['--check', 'x']).flat(), '--json'])).error, /At most 8/);
  assert.match((await command(ctx, ['delegate', 'bad timeout', '--executor', 'claude', '--check-timeout-ms', '0', '--json'])).error, /positive integer/);
});

test('follow-ups keep the previous task\'s write permission', async () => {
  const c = fixture();
  const env = { ...c.env, CLAUDE_BINARY: join(import.meta.dirname, 'fixtures/fake-executor.mjs') };
  const ctx = { ...c, env };
  const first = await command(ctx, ['delegate', 'write it', '--executor', 'claude', '--approve-all', '--json']);
  assert.equal(first.code, 0, first.error);
  const firstId = first.json().taskId;
  assert.equal(readJobFile(c.root, firstId).write, true);
  assert.equal((await command(ctx, ['wait', firstId, '--json'])).code, 0);
  const followUp = await command(ctx, ['follow-up', firstId, 'fix it', '--json']);
  assert.equal(followUp.code, 0, followUp.error);
  assert.equal(readJobFile(c.root, followUp.json().taskId).write, true);

  const readOnly = await command(ctx, ['delegate', 'look', '--executor', 'claude', '--json']);
  const readOnlyId = readOnly.json().taskId;
  assert.equal((await command(ctx, ['wait', readOnlyId, '--json'])).code, 0);
  const readOnlyFollowUp = await command(ctx, ['follow-up', readOnlyId, 'look again', '--json']);
  assert.equal(readJobFile(c.root, readOnlyFollowUp.json().taskId).write, false);
});

test('cancel stops a running acceptance command and skips remaining checks', async () => {
  const c = fixture();
  c.env.CLAUDE_BINARY = join(import.meta.dirname, 'fixtures/fake-executor.mjs');
  const started = join(c.cwd, 'check-started');
  const finished = join(c.cwd, 'check-finished');
  const second = join(c.cwd, 'second-check');
  writeFileSync(join(c.cwd, 'check.cjs'), `const fs = require('node:fs');
fs.writeFileSync('check-started', '');
setTimeout(() => fs.writeFileSync('check-finished', ''), 2000);`);
  const launched = await command(c, ['delegate', 'work', '--executor', 'claude', '--json',
    '--check', `"${process.execPath}" check.cjs`, '--check', nodeCheck("require('node:fs').writeFileSync('second-check','')")]);
  assert.equal(launched.code, 0, launched.error);
  const { taskId } = launched.json();
  const deadline = Date.now() + 10000;
  while (!existsSync(started) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(existsSync(started), 'check did not start');
  const cancelled = await command(c, ['cancel', taskId]);
  assert.equal(cancelled.code, 0, cancelled.error);
  // Wait past the marker deadline so this also catches a surviving descendant.
  await new Promise(resolve => setTimeout(resolve, 2200));
  const job = readJobFile(c.root, taskId);
  assert.equal(job.status, 'cancelled');
  assert.equal(job.checkPid, null);
  assert.ok(!existsSync(finished) && !existsSync(second));
});

test('retries reuse the same checks and reject changed checks or timeouts', async () => {
  const c = fixture();
  c.env.CLAUDE_BINARY = join(import.meta.dirname, 'fixtures/fake-executor.mjs');
  const args = ['delegate', 'work', '--executor', 'claude', '--request-id', 'check-retry', '--json', '--wait'];
  const first = await command(c, [...args, '--check', nodeCheck('process.exit(0)'), '--check-timeout-ms', '10000']);
  assert.equal(first.code, 0, first.error);
  const same = await command(c, [...args, '--check', nodeCheck('process.exit(0)'), '--check-timeout-ms', '10000']);
  assert.equal(same.json().taskId, first.json().taskId);
  assert.equal(same.json().created, false);
  for (const [check, timeout] of [['process.exit(1)', '10000'], ['process.exit(0)', '20000']]) {
    const rejected = await command(c, [...args, '--check', nodeCheck(check), '--check-timeout-ms', timeout]);
    assert.equal(rejected.code, 1);
    assert.match(rejected.error, /different acceptance checks or check timeout/);
  }
});
