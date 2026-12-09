#!/usr/bin/env node
// Lightweight warm provider pool daemon for JSON-RPC providers (Codex App Server
// and ACP runtimes like Antigravity ACP). Keeps initialized provider processes
// warm across turns with exclusive per-turn leases and automatic idle eviction.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { terminateProcess } from './lib/executors/cli-process.mjs';
import { writeJsonAtomic } from './lib/fs.mjs';
import { parseBrokerEndpoint } from './lib/broker-endpoint.mjs';
import { isoNow } from './lib/state.mjs';

const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const DEFAULT_INIT_TIMEOUT_MS = 60 * 1000;
const MAX_PER_KEY = 4;
const INIT_ID = '__pool_init__';

function positiveMs(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 100 ? n : fallback;
}

function sendLine(socket, payload) {
  if (!socket || socket.destroyed || !socket.writable) return;
  try { socket.write(JSON.stringify(payload) + '\n'); } catch {}
}

export function startPoolDaemon({ endpoint, stateFile, idleMs = DEFAULT_IDLE_MS } = {}) {
  const target = parseBrokerEndpoint(endpoint);
  if (target.kind === 'unix') {
    mkdirSync(dirname(target.path), { recursive: true });
    try { if (existsSync(target.path)) rmSync(target.path, { force: true }); } catch {}
  }

  const startedAt = Date.now();
  const entries = new Set();
  const clients = new Set();
  let nextEntryId = 0;
  let daemonIdleTimer = null;
  let shuttingDown = false;

  function scheduleDaemonIdle() {
    clearTimeout(daemonIdleTimer);
    if (shuttingDown || clients.size > 0 || entries.size > 0) return;
    daemonIdleTimer = setTimeout(() => shutdown(), idleMs);
    daemonIdleTimer.unref();
  }

  function destroyEntry(entry, reason = 'Provider process closed') {
    if (entry.destroyed) return;
    entry.destroyed = true;
    clearTimeout(entry.idleTimer);
    clearTimeout(entry.initTimer);
    entries.delete(entry);
    if (entry.initReject) {
      const reject = entry.initReject;
      entry.initResolve = null;
      entry.initReject = null;
      reject(new Error(reason));
    }
    if (entry.client) {
      const client = entry.client;
      entry.client = null;
      sendLine(client, { op: 'closed', message: reason });
    }
    try { entry.child.stdin.destroy(); } catch {}
    try { if (entry.child.pid) terminateProcess(entry.child.pid); } catch {}
    scheduleDaemonIdle();
  }

  function armEntryIdle(entry) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (!entry.busy) destroyEntry(entry, 'Provider idle timeout');
    }, idleMs);
    entry.idleTimer.unref();
  }

  function releaseEntry(entry) {
    if (entry.destroyed) return;
    entry.client = null;
    entry.busy = false;
    entry.lastUsedAt = Date.now();
    // Enforce cap per key so excess warm instances do not accumulate.
    const sameKey = [...entries].filter(item => item.key === entry.key && !item.destroyed);
    if (sameKey.length > MAX_PER_KEY) {
      destroyEntry(entry, 'Pool capacity reached');
      return;
    }
    armEntryIdle(entry);
    scheduleDaemonIdle();
  }

  function spawnEntry(key, spec) {
    const { kind, binary, args = [], cwd, env, initMethod, initParams, postInitNotify, initTimeoutMs } = spec;
    const script = /\.(mjs|cjs|js)$/i.test(binary);
    const child = spawn(script ? process.execPath : binary, script ? [binary, ...args] : args, {
      cwd,
      env: { ...process.env, ...env, AGENT_DELEGATION_WORKER: '1' },
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const entry = {
      id: ++nextEntryId,
      key,
      kind,
      binary,
      cwd,
      child,
      pid: child.pid ?? null,
      initResult: null,
      busy: true,
      destroyed: false,
      client: null,
      stderr: '',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      idleTimer: null,
      initTimer: null,
      initResolve: null,
      initReject: null,
    };
    entries.add(entry);
    clearTimeout(daemonIdleTimer);

    const decoder = new StringDecoder('utf8');
    let buffer = '';

    const handleFrame = line => {
      if (!line.trim() || entry.destroyed) return;
      let value;
      try { value = JSON.parse(line); }
      catch {
        destroyEntry(entry, 'Provider sent invalid JSON-RPC (authenticate its server interactively first)');
        return;
      }
      if (entry.initResolve && value.id === INIT_ID) {
        clearTimeout(entry.initTimer);
        const resolve = entry.initResolve;
        const reject = entry.initReject;
        entry.initResolve = null;
        entry.initReject = null;
        if (value.error) {
          const msg = `${initMethod}: ${value.error.message}`;
          destroyEntry(entry, msg);
          reject(new Error(msg));
        } else {
          entry.initResult = value.result;
          if (postInitNotify) {
            try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: postInitNotify, params: {} }) + '\n'); } catch {}
          }
          resolve(entry);
        }
        return;
      }
      if (entry.client) sendLine(entry.client, { op: 'message', message: value });
    };

    child.once('spawn', () => { entry.pid = child.pid; });
    child.stdout.on('data', chunk => {
      buffer += decoder.write(chunk);
      if (Buffer.byteLength(buffer) > 16 * 1024 * 1024) {
        destroyEntry(entry, 'Provider protocol frame exceeded 16 MiB');
        return;
      }
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) handleFrame(line);
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      entry.stderr = (entry.stderr + text).slice(-65536);
      if (entry.client) sendLine(entry.client, { op: 'stderr', text });
    });
    child.stdin.on('error', error => destroyEntry(entry, error.message));
    child.once('error', error => destroyEntry(entry, error.message));
    child.once('close', code => {
      if (!entry.destroyed) destroyEntry(entry, `Provider exited before completion (exit ${code}): ${entry.stderr.slice(-2000)}`);
    });

    return new Promise((resolve, reject) => {
      entry.initResolve = resolve;
      entry.initReject = reject;
      const limit = positiveMs(initTimeoutMs, DEFAULT_INIT_TIMEOUT_MS);
      entry.initTimer = setTimeout(() => {
        destroyEntry(entry, `Provider initialization timed out after ${limit}ms`);
      }, limit);
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: INIT_ID, method: initMethod, params: initParams ?? {} }) + '\n');
      } catch (error) {
        destroyEntry(entry, error.message);
      }
    });
  }

  function findIdle(key) {
    for (const entry of entries) {
      if (entry.key === key && !entry.busy && !entry.destroyed && entry.child.exitCode === null && !entry.child.killed) {
        clearTimeout(entry.idleTimer);
        entry.busy = true;
        entry.lastUsedAt = Date.now();
        return entry;
      }
    }
    return null;
  }

  function statusPayload() {
    const now = Date.now();
    return {
      pid: process.pid,
      endpoint,
      uptimeMs: now - startedAt,
      clients: clients.size,
      entries: [...entries].map(entry => ({
        id: entry.id,
        kind: entry.kind,
        binary: entry.binary,
        cwd: entry.cwd,
        pid: entry.pid,
        busy: entry.busy,
        idleMs: entry.busy ? 0 : now - entry.lastUsedAt,
      })),
    };
  }

  let server;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(daemonIdleTimer);
    for (const entry of [...entries]) destroyEntry(entry, 'Pool daemon shutting down');
    for (const client of [...clients]) { try { client.end(); } catch {} }
    try { server.close(); } catch {}
    if (stateFile) { try { rmSync(stateFile, { force: true }); } catch {} }
    if (target.kind === 'unix') { try { rmSync(target.path, { force: true }); } catch {} }
  }

  server = net.createServer(socket => {
    clients.add(socket);
    clearTimeout(daemonIdleTimer);
    socket.setEncoding('utf8');
    let leased = null;
    let buf = '';

    const handleMessage = async msg => {
      if (msg.op === 'status') {
        sendLine(socket, { op: 'status', data: statusPayload() });
        return;
      }
      if (msg.op === 'shutdown') {
        sendLine(socket, { op: 'shutdown', ok: true });
        setImmediate(shutdown);
        return;
      }
      if (msg.op === 'evictCwd') {
        const targetCwd = String(msg.cwd ?? '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
        let evicted = 0;
        for (const entry of [...entries]) {
          const entryCwd = String(entry.cwd ?? '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
          if (!entry.busy && targetCwd && (entryCwd === targetCwd || entryCwd.startsWith(targetCwd + '/'))) {
            destroyEntry(entry, 'Evicted for worktree cleanup');
            evicted += 1;
          }
        }
        sendLine(socket, { op: 'evictCwd', evicted });
        return;
      }
      if (msg.op === 'acquire') {
        if (leased) { sendLine(socket, { op: 'error', message: 'Client already holds a leased provider' }); return; }
        const warm = findIdle(msg.key);
        if (warm) {
          leased = warm;
          warm.client = socket;
          sendLine(socket, { op: 'acquired', pid: warm.pid, initResult: warm.initResult, reused: true });
          return;
        }
        try {
          const fresh = await spawnEntry(msg.key, msg.spec);
          if (socket.destroyed) { releaseEntry(fresh); return; }
          leased = fresh;
          fresh.client = socket;
          sendLine(socket, { op: 'acquired', pid: fresh.pid, initResult: fresh.initResult, reused: false });
        } catch (error) {
          sendLine(socket, { op: 'error', message: error.message });
        }
        return;
      }
      if (msg.op === 'write') {
        if (!leased || leased.destroyed) { sendLine(socket, { op: 'closed', message: 'No active provider lease' }); return; }
        try { leased.child.stdin.write(JSON.stringify(msg.message) + '\n'); }
        catch (error) { destroyEntry(leased, error.message); }
        return;
      }
      if (msg.op === 'release') {
        if (leased) {
          const entry = leased;
          leased = null;
          releaseEntry(entry);
        }
        sendLine(socket, { op: 'released' });
        return;
      }
      if (msg.op === 'discard') {
        if (leased) {
          const entry = leased;
          leased = null;
          entry.client = null;
          destroyEntry(entry, 'Discarded by client');
        }
        sendLine(socket, { op: 'discarded' });
      }
    };

    socket.on('data', chunk => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try { void handleMessage(JSON.parse(line)); }
        catch (error) { sendLine(socket, { op: 'error', message: error.message }); }
      }
    });

    const cleanup = () => {
      clients.delete(socket);
      if (leased) {
        const entry = leased;
        leased = null;
        entry.client = null;
        // Client disconnected without explicit release: treat provider turn state as dirty.
        destroyEntry(entry, 'Client disconnected before releasing provider');
      }
      scheduleDaemonIdle();
    };
    socket.once('close', cleanup);
    socket.once('error', cleanup);
  });

  server.listen(target.path, () => {
    if (stateFile) {
      mkdirSync(dirname(stateFile), { recursive: true });
      writeJsonAtomic(stateFile, { pid: process.pid, endpoint, startedAt: isoNow() });
    }
    scheduleDaemonIdle();
  });

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return { server, shutdown };
}

if (import.meta.main) {
  const flag = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const endpoint = flag('--endpoint');
  const stateFile = flag('--state-file');
  const idleMs = positiveMs(flag('--idle-ms') ?? process.env.AGENT_DELEGATION_POOL_IDLE_MS, DEFAULT_IDLE_MS);
  if (!endpoint) { process.stderr.write('provider-pool-daemon requires --endpoint\n'); process.exit(2); }
  startPoolDaemon({ endpoint, stateFile, idleMs });
}
