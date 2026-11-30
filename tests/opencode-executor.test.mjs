import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildOpencodeArgs, runTask } from '../scripts/lib/executors/opencode.mjs';
import { executorCapabilities } from '../scripts/lib/executors/capabilities.mjs';

// Replays a recorded `opencode run --format json` event stream and captures argv and stdin.
function fakeOpencode(events, { exitCode = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-opencode-'));
  const binary = join(dir, 'opencode.mjs');
  writeFileSync(binary, `import { writeFileSync } from 'node:fs';
let input = ''; for await (const chunk of process.stdin) input += chunk;
writeFileSync(${JSON.stringify(join(dir, 'capture.json'))}, JSON.stringify({ args: process.argv.slice(2), input, pwd: process.env.PWD }));
for (const event of ${JSON.stringify(events)}) process.stdout.write(JSON.stringify(event) + '\\n');
process.exit(${exitCode});`);
  return { binary, capture: () => JSON.parse(readFileSync(join(dir, 'capture.json'), 'utf8')) };
}
const session = 'ses_fixture';
const step = { type: 'step_start', sessionID: session, part: { type: 'step-start' } };

test('opencode arguments keep readers on the plan agent and pass model variants and sessions', () => {
  assert.deepEqual(buildOpencodeArgs({ options: {} }), ['run', '--format', 'json', '--agent', 'plan']);
  assert.deepEqual(buildOpencodeArgs({ options: { approveAll: true, model: 'opencode/glm-5.3-flash-free', effort: 'high' } }),
    ['run', '--format', 'json', '--auto', '--model', 'opencode/glm-5.3-flash-free#high']);
  // A resumed session keeps its last agent: a writable turn after a read-only one must switch back explicitly.
  assert.deepEqual(buildOpencodeArgs({ options: { approveAll: true, conversation: session } }),
    ['run', '--format', 'json', '--auto', '--agent', 'build', '--session', session]);
  assert.deepEqual(buildOpencodeArgs({ options: { approveAll: true, agent: 'custom', conversation: session } }),
    ['run', '--format', 'json', '--auto', '--agent', 'custom', '--session', session]);
  assert.deepEqual(buildOpencodeArgs({ job: { jobClass: 'review' }, options: { approveAll: true } }), ['run', '--format', 'json', '--agent', 'plan']);
  assert.deepEqual(buildOpencodeArgs({ options: { readOnly: true, approveAll: true } }), ['run', '--format', 'json', '--agent', 'plan']);
  assert.throws(() => buildOpencodeArgs({ options: { jsonSchema: '{}' } }), /schema-constrained/);
  assert.equal(executorCapabilities('opencode').structuredOutput, false);
});

test('an opencode run reports text, session, edited files and step usage, with the prompt on stdin', async () => {
  const fake = fakeOpencode([
    step,
    // Shape recorded from opencode v2.1.2: the edit input uses `path` and metadata lists project-relative files.
    { type: 'tool_use', sessionID: session, part: { type: 'tool', tool: 'edit', state: { status: 'completed', input: { path: 'C:\p\src\a.js' }, metadata: { metadata: { files: [{ file: 'src/a.js', status: 'modified' }] } } } } },
    { type: 'tool_use', sessionID: session, part: { type: 'tool', tool: 'write', state: { status: 'completed', input: { path: 'src/c.js' } } } },
    { type: 'tool_use', sessionID: session, part: { type: 'tool', tool: 'read', state: { status: 'completed', input: { filePath: 'src/b.js' } } } },
    { type: 'step_finish', sessionID: session, part: { type: 'step-finish', cost: 0, tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 5, write: 0 } } } },
    step,
    { type: 'text', sessionID: session, part: { type: 'text', text: 'DONE' } },
  ]);
  const tools = [];
  // OpenCode resolves its project from PWD, so a stale inherited value must not leak through.
  const result = await runTask({ prompt: 'x'.repeat(40_000), options: { binary: fake.binary, approveAll: true }, onProgress: event => event.type === 'tool' && tools.push(event.name) }, { cwd: tmpdir(), env: { ...process.env, PWD: '/somewhere/else' } });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.response, 'DONE');
  assert.equal(result.conversationId, session);
  assert.deepEqual(result.changedFiles, ['src/a.js', 'src/c.js']);
  assert.deepEqual(result.usage, { input: 10, output: 2, reasoning: 1, cacheRead: 5, cacheWrite: 0, cost: 0 });
  assert.deepEqual(tools, ['edit', 'write', 'read']);
  assert.equal(fake.capture().input.length, 40_000);
  assert.equal(fake.capture().pwd, tmpdir());
});

test('a server startup race before any step is retried; other early failures are not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-opencode-race-'));
  const binary = join(dir, 'opencode.mjs');
  const counter = join(dir, 'runs.txt');
  // Fails like OpenCode's racing server startup on the first run, then succeeds.
  writeFileSync(binary, `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
for await (const _ of process.stdin) {}
const runs = existsSync(${JSON.stringify(counter)}) ? Number(readFileSync(${JSON.stringify(counter)}, 'utf8')) + 1 : 1;
writeFileSync(${JSON.stringify(counter)}, String(runs));
if (runs === 1) { process.stderr.write('Error: Standalone server exited before reporting readiness\\n'); process.exit(1); }
for (const event of ${JSON.stringify([step, { type: 'text', sessionID: session, part: { type: 'text', text: 'DONE' } }])}) process.stdout.write(JSON.stringify(event) + '\\n');`);
  const result = await runTask({ prompt: 'hi', options: { binary, startupRetryDelayMs: 1 } }, { cwd: tmpdir() });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.response, 'DONE');
  assert.equal(readFileSync(counter, 'utf8'), '2');
  const crashed = fakeOpencode([], { exitCode: 2 });
  const failed = await runTask({ prompt: 'hi', options: { binary: crashed.binary, startupRetryDelayMs: 1 } }, { cwd: tmpdir() });
  assert.equal(failed.status, 'failed');
});

test('opencode error events, nonzero exits and empty runs fail the task', async () => {
  const errored = await runTask({ prompt: 'hi', options: { binary: fakeOpencode([{ type: 'error', sessionID: session, error: { type: 'provider.no-route', message: 'Model unavailable: opencode/missing' } }], { exitCode: 1 }).binary } }, { cwd: tmpdir() });
  assert.equal(errored.status, 'failed');
  assert.match(errored.error, /Model unavailable/);
  const crashed = await runTask({ prompt: 'hi', options: { binary: fakeOpencode([step], { exitCode: 2 }).binary } }, { cwd: tmpdir() });
  assert.equal(crashed.status, 'failed');
  const empty = await runTask({ prompt: 'hi', options: { binary: fakeOpencode([]).binary } }, { cwd: tmpdir() });
  assert.equal(empty.status, 'failed');
  assert.match(empty.error, /without running a step/);
});

// Behaves per model (read from --model) and records every run, so a chain is observable.
function fakeOpencodeByModel(behaviours) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-opencode-models-'));
  const binary = join(dir, 'opencode.mjs');
  const log = join(dir, 'runs.jsonl');
  writeFileSync(binary, `import { appendFileSync } from 'node:fs';
let input = ''; for await (const chunk of process.stdin) input += chunk;
const args = process.argv.slice(2);
const at = args.indexOf('--model');
const model = at >= 0 ? args[at + 1] : null;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, model, input }) + '\\n');
const behaviour = ${JSON.stringify(behaviours)}[model] ?? {};
if (behaviour.stderr) process.stderr.write(behaviour.stderr);
for (const event of behaviour.events ?? []) process.stdout.write(JSON.stringify(event) + '\\n');
process.exit(behaviour.exitCode ?? 0);`);
  return { binary, runs: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

test('a model that cannot run falls back to the next model in a fresh session', async () => {
  const fake = fakeOpencodeByModel({
    'opencode/one': { events: [{ type: 'error', sessionID: 'ses_one', error: { message: '429 Too Many Requests' } }], exitCode: 1 },
    'opencode/two': { events: [step, { type: 'text', sessionID: session, part: { type: 'text', text: 'DONE' } }] },
  });
  const events = [];
  const result = await runTask({
    prompt: 'hi',
    options: { binary: fake.binary, model: 'opencode/one', fallbackModels: ['opencode/two'], startupRetryDelayMs: 1 },
    onTaskEvent: event => events.push(event),
  }, { cwd: tmpdir() });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.response, 'DONE');
  assert.equal(result.model, 'opencode/two', 'the result names the model that actually ran');
  const switches = events.filter(event => event.type === 'task.model_fallback');
  assert.equal(switches.length, 1);
  assert.deepEqual(switches[0].data, { from: 'opencode/one', to: 'opencode/two', reason: '429 Too Many Requests' });
  const runs = fake.runs();
  assert.equal(runs.length, 2);
  assert.equal(runs[0].model, 'opencode/one');
  assert.equal(runs[1].model, 'opencode/two');
  assert.ok(!runs[1].args.includes('--session'), 'a fallback starts a fresh session');
});

test('a model that edited a file is never switched away from', async () => {
  const fake = fakeOpencodeByModel({
    'opencode/one': {
      events: [
        step,
        { type: 'tool_use', sessionID: session, part: { type: 'tool', tool: 'edit', state: { status: 'completed', input: { path: 'src/a.js' }, metadata: { metadata: { files: [{ file: 'src/a.js' }] } } } } },
        { type: 'error', sessionID: session, error: { message: '503 Service Unavailable' } },
      ],
      exitCode: 1,
    },
    'opencode/two': { events: [step, { type: 'text', sessionID: session, part: { type: 'text', text: 'DONE' } }] },
  });
  const events = [];
  const result = await runTask({
    prompt: 'hi',
    options: { binary: fake.binary, model: 'opencode/one', fallbackModels: ['opencode/two'], startupRetryDelayMs: 1 },
    onTaskEvent: event => events.push(event),
  }, { cwd: tmpdir() });
  assert.equal(result.status, 'failed');
  assert.equal(result.model, 'opencode/one');
  assert.deepEqual(result.changedFiles, ['src/a.js']);
  assert.equal(fake.runs().length, 1);
  assert.equal(events.filter(event => event.type === 'task.model_fallback').length, 0);
});

test('a completed model is never switched away from', async () => {
  const fake = fakeOpencodeByModel({
    'opencode/one': { events: [step, { type: 'text', sessionID: session, part: { type: 'text', text: 'DONE' } }] },
    'opencode/two': { events: [] },
  });
  const events = [];
  const result = await runTask({
    prompt: 'hi',
    options: { binary: fake.binary, model: 'opencode/one', fallbackModels: ['opencode/two'] },
    onTaskEvent: event => events.push(event),
  }, { cwd: tmpdir() });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.model, 'opencode/one');
  assert.equal(fake.runs().length, 1);
  assert.equal(events.filter(event => event.type === 'task.model_fallback').length, 0);
});

test('when every model in the chain fails the error names each model and its error', async () => {
  const fake = fakeOpencodeByModel({
    'opencode/one': { events: [{ type: 'error', error: { message: '429 rate limit' } }], exitCode: 1 },
    'opencode/two': { events: [{ type: 'error', error: { message: '503 overloaded' } }], exitCode: 1 },
  });
  const result = await runTask({
    prompt: 'hi',
    options: { binary: fake.binary, model: 'opencode/one', fallbackModels: ['opencode/two'], startupRetryDelayMs: 1 },
  }, { cwd: tmpdir() });
  assert.equal(result.status, 'failed');
  assert.equal(result.model, 'opencode/two');
  const lines = result.error.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^opencode\/one: 429 rate limit/);
  assert.match(lines[1], /^opencode\/two: 503 overloaded/);
  assert.equal(fake.runs().length, 2);
});
