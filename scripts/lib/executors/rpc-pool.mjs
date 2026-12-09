import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveDataRoot } from '../data-root.mjs';
import { parseBrokerEndpoint } from '../broker-endpoint.mjs';
import { RpcProcess, deferred } from './rpc-process.mjs';

const DAEMON_SCRIPT = resolve(import.meta.dirname, '../../provider-pool-daemon.mjs');
const CONNECT_TIMEOUT_MS = 3000;

export function poolEndpoint(dataRoot, platform = process.platform) {
  const hash = createHash('sha256').update(resolve(dataRoot)).digest('hex').slice(0, 16);
  if (platform === 'win32') return `pipe:\\\\.\\pipe\\agent-delegation-pool-${hash}`;
  return `unix:${join(dataRoot, 'pool', `daemon-${hash}.sock`)}`;
}

export function poolStateFile(dataRoot) {
  return join(dataRoot, 'pool', 'daemon.json');
}

function poolEnabled(env) {
  if (env.AGENT_DELEGATION_POOL === '0') return false;
  if (env.AGENT_DELEGATION_POOL === '1') return true;
  // Keep unit/fixture tests isolated from background daemons unless explicitly enabled.
  if (env.NODE_TEST_CONTEXT || env.RPC_FIXTURE_SCENARIO) return false;
  return true;
}

function connectSocket(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return new Promise((resolveConn, rejectConn) => {
    const socket = net.createConnection({ path: target.path });
    const onError = err => { socket.destroy(); rejectConn(err); };
    socket.once('error', onError);
    socket.once('connect', () => {
      socket.removeListener('error', onError);
      socket.setEncoding('utf8');
      resolveConn(socket);
    });
  });
}

async function ensurePoolDaemon(dataRoot, env) {
  const endpoint = poolEndpoint(dataRoot);
  try {
    return await connectSocket(endpoint);
  } catch {}
  const poolDir = join(dataRoot, 'pool');
  mkdirSync(poolDir, { recursive: true });
  const logFile = join(poolDir, 'daemon.log');
  const logFd = openSync(logFile, 'a');
  try {
    const args = [DAEMON_SCRIPT, '--endpoint', endpoint, '--state-file', poolStateFile(dataRoot)];
    if (env.AGENT_DELEGATION_POOL_IDLE_MS) args.push('--idle-ms', String(env.AGENT_DELEGATION_POOL_IDLE_MS));
    const child = spawn(process.execPath, args, {
      cwd: tmpdir(),
      env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try { return await connectSocket(endpoint); } catch {}
    await new Promise(done => setTimeout(done, 40));
  }
  throw new Error('Timed out connecting to provider pool daemon');
}

function envFingerprint(env = {}) {
  const keys = Object.keys(env)
    .filter(k => /^(PATH|CODEX_|CLAUDE_|AGY_|GEMINI_|GOOGLE_|OPENAI_|ANTHROPIC_|OPENCODE_|RPC_FIXTURE_|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_)/i.test(k))
    .sort();
  return createHash('sha256').update(JSON.stringify(keys.map(k => [k, env[k]]))).digest('hex').slice(0, 16);
}

function poolKey({ kind, binary, args = [], cwd, env }) {
  return createHash('sha256')
    .update(JSON.stringify([kind, binary, args, resolve(cwd ?? process.cwd()), envFingerprint(env)]))
    .digest('hex');
}

function createPooledClient(socket, { pid, initResult, reused, binary, timeoutMs, onNotification = () => {}, onRequest, onProgress = () => {}, onStderrLine, onFailure = () => {} }) {
  let nextId = 0;
  const pending = new Map();
  let closed = false;
  let released = false;
  let failure = null;
  let releaseAck = null;
  let buf = '';

  const send = payload => {
    if (!closed && !socket.destroyed && socket.writable) socket.write(JSON.stringify(payload) + '\n');
  };

  const fail = error => {
    if (closed) return;
    closed = true;
    failure = error;
    clearTimeout(timer);
    process.removeListener('SIGTERM', signal);
    process.removeListener('SIGINT', signal);
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    onFailure(error);
    try { socket.destroy(); } catch {}
  };

  const handleJsonRpc = value => {
    if (value.method) {
      if (value.id !== undefined) {
        Promise.resolve().then(() => onRequest?.(value.method, value.params, value.id)).then(result => {
          if (result === undefined) send({ op: 'write', message: { jsonrpc: '2.0', id: value.id, error: { code: -32601, message: 'Unsupported client request' } } });
          else send({ op: 'write', message: { jsonrpc: '2.0', id: value.id, result } });
        }).catch(error => {
          send({ op: 'write', message: { jsonrpc: '2.0', id: value.id, error: { code: -32603, message: error.message } } });
        });
      } else {
        try { onNotification(value.method, value.params); } catch (error) { fail(error); }
      }
    } else if (value.id !== undefined) {
      const entry = pending.get(value.id);
      if (!entry) return;
      pending.delete(value.id);
      if (value.error) entry.reject(new Error(`${entry.method}: ${value.error.message}`));
      else entry.resolve(value.result);
    }
  };

  socket.on('data', chunk => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.op === 'message') handleJsonRpc(msg.message);
      else if (msg.op === 'stderr') onStderrLine?.(msg.text);
      else if (msg.op === 'closed') fail(new Error(msg.message ?? 'Pooled provider closed'));
      else if (msg.op === 'released' || msg.op === 'discarded') {
        releaseAck?.();
        releaseAck = null;
      }
    }
  });
  socket.once('close', () => { if (!closed && !released) fail(new Error('Provider pool connection closed unexpectedly')); });
  socket.once('error', error => { if (!closed && !released) fail(error); });

  const timer = setTimeout(() => fail(new Error(`Executor timed out after ${timeoutMs}ms`)), timeoutMs);
  const signal = () => fail(new Error('Executor interrupted by parent'));
  process.once('SIGTERM', signal);
  process.once('SIGINT', signal);
  if (pid) onProgress({ type: 'spawn', pid, binary });

  return {
    initResult,
    reused,
    pid,
    write(value) { send({ op: 'write', message: value }); },
    notify(method, params = {}) { send({ op: 'write', message: { jsonrpc: '2.0', method, params } }); },
    request(method, params = {}) {
      if (closed) return Promise.reject(failure ?? new Error('Provider session is closed'));
      const id = ++nextId;
      const entry = deferred();
      pending.set(id, { ...entry, method });
      send({ op: 'write', message: { jsonrpc: '2.0', id, method, params } });
      return entry.promise;
    },
    release() {
      if (closed || released) return Promise.resolve();
      released = true;
      closed = true;
      clearTimeout(timer);
      process.removeListener('SIGTERM', signal);
      process.removeListener('SIGINT', signal);
      return new Promise(done => {
        const fallback = setTimeout(() => { try { socket.end(); } catch {} done(); }, 500);
        releaseAck = () => { clearTimeout(fallback); try { socket.end(); } catch {} done(); };
        try { socket.write(JSON.stringify({ op: 'release' }) + '\n'); }
        catch { clearTimeout(fallback); try { socket.destroy(); } catch {} done(); }
      });
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      process.removeListener('SIGTERM', signal);
      process.removeListener('SIGINT', signal);
      for (const entry of pending.values()) entry.reject(failure ?? new Error('Provider session closed'));
      pending.clear();
      try { socket.write(JSON.stringify({ op: 'discard' }) + '\n'); } catch {}
      try { socket.end(); } catch {}
    },
  };
}

// Acquire a pooled initialized RPC session when pooling is active, falling back
// transparently to a direct RpcProcess if pooling is disabled or unreachable.
export async function acquireRpcSession({
  kind,
  binary,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  initMethod,
  initParams,
  postInitNotify,
  timeoutMs = 30 * 60 * 1000,
  initTimeoutMs,
  onNotification,
  onRequest,
  onProgress,
  onStderrLine,
  onFailure,
}) {
  if (poolEnabled(env)) {
    const dataRoot = resolveDataRoot(env);
    let socket;
    try {
      socket = await ensurePoolDaemon(dataRoot, env);
      const acquired = await new Promise((resolveAcq, rejectAcq) => {
        let buf = '';
        const onData = chunk => {
          buf += chunk;
          const idx = buf.indexOf('\n');
          if (idx === -1) return;
          const line = buf.slice(0, idx);
          const rest = buf.slice(idx + 1);
          socket.removeListener('data', onData);
          socket.removeListener('error', onErr);
          socket.removeListener('close', onClose);
          let msg;
          try { msg = JSON.parse(line); } catch (err) { rejectAcq(err); return; }
          if (msg.op === 'acquired') {
            if (rest) socket.unshift(rest);
            resolveAcq(msg);
          } else {
            rejectAcq(new Error(msg.message ?? 'Pool acquire failed'));
          }
        };
        const onErr = err => { cleanup(); rejectAcq(err); };
        const onClose = () => { cleanup(); rejectAcq(new Error('Pool daemon closed during acquire')); };
        const cleanup = () => {
          socket.removeListener('data', onData);
          socket.removeListener('error', onErr);
          socket.removeListener('close', onClose);
        };
        socket.on('data', onData);
        socket.once('error', onErr);
        socket.once('close', onClose);
        socket.write(JSON.stringify({
          op: 'acquire',
          key: poolKey({ kind, binary, args, cwd, env }),
          spec: { kind, binary, args, cwd, env, initMethod, initParams, postInitNotify, initTimeoutMs: initTimeoutMs ?? Math.min(timeoutMs, 60000) },
        }) + '\n');
      });
      return createPooledClient(socket, {
        pid: acquired.pid,
        initResult: acquired.initResult,
        reused: acquired.reused,
        binary,
        timeoutMs,
        onNotification,
        onRequest,
        onProgress,
        onStderrLine,
        onFailure,
      });
    } catch (error) {
      try { socket?.destroy(); } catch {}
      // If the provider itself rejected initialization (e.g. bad binary or init error),
      // surface it only if direct fallback is not appropriate; otherwise fall back cleanly.
      if (env.AGENT_DELEGATION_POOL_STRICT === '1') throw error;
    }
  }

  // Direct unpooled path (default during unit tests or when AGENT_DELEGATION_POOL=0).
  const rpc = new RpcProcess({ binary, args, cwd, env: { ...env, AGENT_DELEGATION_WORKER: '1' }, timeoutMs, onNotification, onRequest, onProgress, onStderrLine, onFailure });
  try {
    const initResult = await rpc.request(initMethod, initParams);
    if (postInitNotify) rpc.notify(postInitNotify);
    return {
      initResult,
      reused: false,
      pid: rpc.child.pid,
      write: value => rpc.write(value),
      notify: (method, params) => rpc.notify(method, params),
      request: (method, params) => rpc.request(method, params),
      release: () => { rpc.close(); return Promise.resolve(); },
      close: () => rpc.close(),
    };
  } catch (error) {
    rpc.close();
    throw error;
  }
}

async function poolControl(op, env = process.env, extra = {}) {
  const dataRoot = resolveDataRoot(env);
  const endpoint = poolEndpoint(dataRoot);
  let socket;
  try {
    socket = await connectSocket(endpoint);
  } catch {
    return { running: false, endpoint, entries: [] };
  }
  return new Promise(resolveCtrl => {
    let buf = '';
    const timer = setTimeout(() => { try { socket.destroy(); } catch {} resolveCtrl({ running: false, endpoint, entries: [] }); }, 2000);
    socket.on('data', chunk => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx === -1) return;
      clearTimeout(timer);
      let msg = {};
      try { msg = JSON.parse(buf.slice(0, idx)); } catch {}
      try { socket.end(); } catch {}
      if (op === 'status') resolveCtrl({ running: true, ...(msg.data ?? {}) });
      else if (op === 'evictCwd') resolveCtrl({ evicted: msg.evicted ?? 0 });
      else resolveCtrl({ stopped: true, endpoint });
    });
    socket.once('error', () => { clearTimeout(timer); resolveCtrl({ running: false, endpoint, entries: [] }); });
    socket.write(JSON.stringify({ op, ...extra }) + '\n');
  });
}

export function evictPoolCwd(cwd, env = process.env) {
  return poolControl('evictCwd', env, { cwd });
}

export async function runPoolCommand(argv, context = {}) {
  const out = context.out ?? process.stdout;
  const err = context.err ?? process.stderr;
  const env = context.env ?? process.env;
  const { parseArgs, rejectUnsupported } = await import('../args.mjs');
  try {
    const { opts, positionals } = parseArgs(argv);
    rejectUnsupported(opts, ['json'], 'pool');
    const sub = positionals[0] ?? 'status';
    if (!['status', 'stop'].includes(sub) || positionals.length > 1) {
      throw new Error('pool supports: pool [status | stop] [--json]');
    }
    const result = await poolControl(sub === 'stop' ? 'shutdown' : 'status', env);
    if (opts.json) {
      out.write(JSON.stringify(result) + '\n');
    } else if (sub === 'stop') {
      out.write(result.stopped ? 'Stopped warm provider pool daemon.\n' : 'Warm provider pool daemon is not running.\n');
    } else if (!result.running) {
      out.write('Warm provider pool daemon is not running.\n');
    } else {
      const lines = [`Warm provider pool (pid ${result.pid}, uptime ${Math.round((result.uptimeMs ?? 0) / 1000)}s):`];
      if (!result.entries?.length) lines.push('  (no warm providers currently pooled)');
      for (const e of result.entries ?? []) {
        lines.push(`  #${e.id} ${e.kind} pid=${e.pid} ${e.busy ? 'busy' : `idle ${Math.round(e.idleMs / 1000)}s`} (${e.cwd})`);
      }
      out.write(lines.join('\n') + '\n');
    }
    return 0;
  } catch (error) {
    err.write(`error: ${error.message}\n`);
    return 1;
  }
}
