import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';

// A lock is a file created exclusively. The holder records its pid so a
// waiter can tell a live holder apart from one that died inside the
// critical section.
const MAX_ATTEMPTS = 60;
const BASE_DELAY_MS = 5;
const MAX_DELAY_MS = 250;
const STALE_AFTER_MS = 60_000;

// On Windows, another process creating or deleting the lock file can surface as
// EPERM, EACCES or EBUSY instead of EEXIST. They all mean the lock is being
// contended, so they share the back-off-and-retry treatment.
const ACQUIRE_CONTENTION = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
const RELEASE_CONTENTION = new Set(['EPERM', 'EACCES', 'EBUSY']);

const defaultFs = { openSync, closeSync, writeSync, unlinkSync };

function backoff(attempt) {
  const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(attempt, 6));
  // Jitter the backoff so concurrent waiters do not retry in lockstep and
  // collide again on every wake-up.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay * (0.5 + Math.random()));
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function holderPid(path) {
  try {
    const pid = Number(readFileSync(path, 'utf8').trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function lockIdentity(path) {
  try {
    const stat = statSync(path);
    return { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

// A lock left behind by a killed process wedges every later caller, so a
// lock whose holder is gone is removed instead of waited on forever.
//
// The file may have been released and re-acquired since it was inspected, so
// the file identity is compared again immediately before removal. A lock
// whose holder cannot be identified is only broken once it is older than the
// stale window.
export function breakAbandonedLock(path) {
  const identity = lockIdentity(path);
  if (!identity) return false;
  const pid = holderPid(path);
  const abandoned = pid !== null ? alive(pid) === false : Date.now() - identity.mtimeMs >= STALE_AFTER_MS;
  if (!abandoned) return false;
  const current = lockIdentity(path);
  if (!current || current.dev !== identity.dev || current.ino !== identity.ino) return false;
  try { unlinkSync(path); return true; } catch { return false; }
}

// A failed unlink leaves the lock file behind carrying this process's pid, so
// every later waiter times out against a lock that looks live. Retry the same
// Windows contention errors here; release problems still never mask the action.
function releaseLock(path, fs) {
  for (let attempt = 0; ; attempt++) {
    try { fs.unlinkSync(path); return; }
    catch (error) {
      if (!RELEASE_CONTENTION.has(error.code) || attempt >= MAX_ATTEMPTS) return;
      backoff(attempt);
    }
  }
}

export function withLock(path, action, fs) {
  const io = fs ?? defaultFs;
  for (let attempt = 0; ; attempt++) {
    let fd;
    try {
      fd = io.openSync(path, 'wx');
    } catch (error) {
      if (!ACQUIRE_CONTENTION.has(error.code)) throw error;
      if (attempt >= MAX_ATTEMPTS) throw new Error(`timed out waiting for the lock ${path}`);
      // Jitter the backoff so concurrent waiters do not retry in lockstep and
      // collide again on every wake-up.
      if (!breakAbandonedLock(path)) backoff(attempt);
      continue;
    }
    try {
      io.writeSync(fd, String(process.pid));
      return action();
    } finally {
      try { io.closeSync(fd); } catch {}
      releaseLock(path, io);
    }
  }
}
