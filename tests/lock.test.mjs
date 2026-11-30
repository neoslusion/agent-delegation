import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, openSync, writeSync, closeSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { withLock, breakAbandonedLock } from '../scripts/lib/lock.mjs';
import { withArtifactLock } from '../scripts/lib/artifact-store.mjs';
import { appendTaskEvent, readTaskEvents } from '../scripts/lib/task-events.mjs';

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

// A filesystem seam that injects failures into the lock's open/create and
// unlink calls while delegating everything else to the real filesystem.
function injectedFs(openCodes = [], unlinkCodes = []) {
  const state = { opens: 0, unlinks: 0 };
  const fault = code => {
    const error = new Error(`${code}: injected lock fault`);
    error.code = code;
    throw error;
  };
  const fs = {
    openSync(path, flags) {
      const code = openCodes[state.opens++];
      if (code) fault(code);
      return openSync(path, flags);
    },
    writeSync: (...args) => writeSync(...args),
    closeSync: (...args) => closeSync(...args),
    unlinkSync(path) {
      const code = unlinkCodes[state.unlinks++];
      if (code) fault(code);
      return unlinkSync(path);
    },
  };
  return { fs, state };
}

test('a lock left by a dead holder is broken instead of wedging every later caller', () => {
  const dir = tempDir('lock-dead-');
  const path = join(dir, '.lock');
  // A pid that cannot be running: the highest pid Windows can hand out.
  writeFileSync(path, '4194303');
  assert.equal(breakAbandonedLock(path), true);
  assert.equal(existsSync(path), false);
  assert.equal(withLock(path, () => 'acquired'), 'acquired');
});

test('a lock held by a live process is never broken', () => {
  const dir = tempDir('lock-live-');
  const path = join(dir, '.lock');
  writeFileSync(path, String(process.pid));
  assert.equal(breakAbandonedLock(path), false);
  assert.equal(existsSync(path), true);
});

test('a lock with no identifiable holder is kept until it is stale', () => {
  const dir = tempDir('lock-unknown-');
  const path = join(dir, '.lock');
  writeFileSync(path, '');
  assert.equal(breakAbandonedLock(path), false);
  assert.equal(existsSync(path), true);
});

test('the lock is released when the action throws', () => {
  const dir = tempDir('lock-throw-');
  const path = join(dir, '.lock');
  assert.throws(() => withLock(path, () => { throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(path), false);
  assert.equal(withLock(path, () => 'recovered'), 'recovered');
});

test('concurrent event writers keep an ordered log', async () => {
  const root = tempDir('lock-events-');
  const url = pathToFileURL(join(import.meta.dirname, '../scripts/lib/task-events.mjs')).href;
  const run = index => new Promise((resolve, reject) => {
    const source = `import {appendTaskEvent} from ${JSON.stringify(url)}; for(let n=0;n<12;n++)appendTaskEvent(process.argv[1],'shared-task','tool.started',{writer:${index},n});`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, root], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let error = '';
    child.stderr.on('data', chunk => error += chunk);
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(error)));
  });
  await Promise.all([0, 1, 2, 3].map(run));
  const events = readTaskEvents(root, 'shared-task');
  assert.equal(events.length, 48);
  assert.deepEqual(events.map(event => event.sequence), Array.from({ length: 48 }, (_, n) => n + 1));
  const sequences = new Set(events.map(event => event.sequence));
  assert.equal(sequences.size, 48);
});

test('a live holder is never locked out by a waiter that suspects a stale lock', async () => {
  const dir = tempDir('lock-holder-');
  const path = join(dir, '.lock');
  const release = join(dir, 'release');
  const url = pathToFileURL(join(import.meta.dirname, '../scripts/lib/lock.mjs')).href;
  // The child holds the lock until the parent releases it, so the check does
  // not depend on how long the machine takes to start a process.
  const source = `import {existsSync} from 'node:fs';
    import {withLock} from ${JSON.stringify(url)};
    withLock(process.env.LOCK_PATH, () => {
      process.stdout.write('held\\n');
      while (!existsSync(process.env.LOCK_RELEASE)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, LOCK_PATH: path, LOCK_RELEASE: release },
  });
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('error', reject);
  });
  assert.equal(existsSync(path), true, 'the holder did not take the lock');
  // Repeatedly suspecting the lock as abandoned must not remove it, or a
  // second writer would enter the critical section at the same time.
  for (let n = 0; n < 200; n++) {
    breakAbandonedLock(path);
    assert.equal(existsSync(path), true, 'the live holder lost its lock');
  }
  writeFileSync(release, 'go');
  const exited = await new Promise(resolve => child.once('exit', resolve));
  assert.equal(exited, 0);
  assert.equal(existsSync(path), false, 'the lock was not released on exit');
});

test('the artifact lock serializes concurrent writers in one process', () => {
  const dir = tempDir('lock-serial-');
  const order = [];
  for (let n = 0; n < 5; n++) withArtifactLock(dir, () => { order.push(n); });
  assert.deepEqual(order, [0, 1, 2, 3, 4]);
});

test('Windows lock contention is retried while other open errors still throw', () => {
  const root = tempDir('lock-fault-');
  const id = 'faulted-task';
  const { fs, state } = injectedFs(['EPERM', 'EACCES', 'EBUSY']);
  appendTaskEvent(root, id, 'task.started', { n: 0 }, fs);
  for (let n = 1; n < 6; n++) appendTaskEvent(root, id, 'task.progress', { n });
  assert.equal(state.opens, 4, 'the injected lock filesystem was not used for the event lock');
  const events = readTaskEvents(root, id);
  assert.deepEqual(events.map(event => event.sequence), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(events.map(event => event.data.n), [0, 1, 2, 3, 4, 5]);
  const unrelated = injectedFs(['ENOSPC']);
  assert.throws(() => appendTaskEvent(root, id, 'task.failed', {}, unrelated.fs), /ENOSPC/);
});

test('a contended lock release is retried so the lock file is actually removed', () => {
  const path = join(tempDir('lock-release-'), '.lock');
  const { fs, state } = injectedFs([], ['EPERM']);
  assert.equal(withLock(path, () => 'done', fs), 'done');
  assert.equal(existsSync(path), false);
  assert.equal(state.unlinks, 2, 'the injected lock filesystem was not used for the release');
});
