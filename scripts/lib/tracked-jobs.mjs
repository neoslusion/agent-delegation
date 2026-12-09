import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { isoNow, generateJobId, mutateJob, readJobFile, resolveJobLogFile, upsertJob } from './state.mjs';
import { appendTaskEvent } from './task-events.mjs';
import { MODEL_UNAVAILABLE } from './executors/opencode.mjs';
import { terminateProcess } from './executors/cli-process.mjs';
import { listWorktreeChangedFiles } from './task-worktree.mjs';

export const DEFAULT_CHECK_TIMEOUT_MS = 600000;
const CHECK_TAIL_LINES = 40;
const CHECK_TAIL_CHARS = 4000;
const CHECK_FAILURE_LINES = 20;
const CHECK_FAILURE_CHARS = 300;

// Failure markers from node:test (✖, TAP `not ok`, summary lines and the `test at` location that follows one),
// pytest (FAILED/ERROR) and generic thrown errors. Scanning the whole output keeps a failing test name visible
// even when the tail holds only a stack trace.
function extractCheckFailures(output) {
  const failures = [], seen = new Set();
  for (const raw of String(output).split(/\r?\n/)) {
    const text = raw.trim();
    const matched = text.startsWith('✖ ') || text.startsWith('not ok ')
      || text.includes('# fail') || text.includes('failing tests')
      || /^test at .+:\d+/.test(text)
      || text.startsWith('FAILED ') || text.startsWith('ERROR ')
      || text.startsWith('Error:') || text.startsWith('error:');
    if (!matched) continue;
    const line = text.slice(0, CHECK_FAILURE_CHARS);
    if (seen.has(line)) continue;
    seen.add(line);
    failures.push(line);
    if (failures.length >= CHECK_FAILURE_LINES) break;
  }
  return failures;
}

export const KIND_LABELS = {
  task: 'Task',
  plan: 'Plan',
  review: 'Code review',
  'adversarial-review': 'Adversarial review',
};

export const WRITE_KINDS = new Set(['task', 'plan']);

export function createJobRecord({ executor, kind, request, sessionId, workspaceRoot, overrides = {} }) {
  const now = isoNow();
  return {
    version: 1,
    id: overrides.id ?? generateJobId(kind),
    executor,
    kind,
    kindLabel: overrides.kindLabel ?? KIND_LABELS[kind] ?? kind,
    title: overrides.title ?? (typeof request === 'string' ? request.slice(0, 120) : ''),
    summary: overrides.summary ?? null,
    workspaceRoot,
    jobClass: WRITE_KINDS.has(kind) ? 'task' : 'review',
    write: WRITE_KINDS.has(kind),
    sessionId: sessionId ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    startedAt: overrides.startedAt ?? null,
    completedAt: null,
    cancelledAt: null,
    status: 'queued',
    phase: 'queued',
    pid: null,
    logFile: null,
    conversationId: null,
    exitCode: null,
    errorMessage: null,
    result: null,
    rendered: null,
    request,
    assignment: request,
    ...overrides,
  };
}

export function createJobLogFile(root, job) {
  const logFile = resolveJobLogFile(root, job.id);
  mkdirSync(dirname(logFile), { recursive: true });
  appendFileSync(logFile, `# ${job.kindLabel} ${job.id} @ ${job.createdAt}\n`);
  job.logFile = logFile;
  return logFile;
}

export function appendLogLine(root, job, line) {
  const logFile = job.logFile ?? createJobLogFile(root, job);
  appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`);
  return logFile;
}

export function appendLogBlock(root, job, text) {
  const logFile = job.logFile ?? createJobLogFile(root, job);
  appendFileSync(logFile, `${text}\n`);
  return logFile;
}

export function createProgressReporter(root, job) {
  const updater = createJobProgressUpdater(root, job);
  let running = false;
  // The first progress event means the worker is doing real work: leave `starting`.
  // Mark it once and fold the write into the event's own patch so the phase is never
  // written per event. An explicit setPhase (e.g. `acting`/`responding`) wins.
  const markRunning = () => {
    if (running) return false;
    running = true;
    return true;
  };
  return {
    update: (patch) => updater.patch(markRunning() ? { phase: 'running', ...patch } : patch),
    setPhase: (phase) => { running = true; return updater.setPhase(phase); },
    log: (line) => {
      if (markRunning()) updater.patch({ phase: 'running' });
      return appendLogLine(root, job, line);
    },
    event: (type, data) => {
      if (markRunning()) updater.patch({ phase: 'running' });
      return appendTaskEvent(root, job.id, type, data);
    },
  };
}

export function createJobProgressUpdater(root, job) {
  return {
    patch(patch) {
      const record = mutateJob(root, job.id, current => {
        if (!current) return { ...job, ...patch };
        if (current.status === 'cancelled') return current;
        return { ...current, ...patch };
      }) ?? upsertJob(root, { ...job, ...patch });
      if (record) Object.assign(job, record);
      return record;
    },
    setStatus(status) {
      this.patch({ status });
    },
    setPhase(phase) {
      this.patch({ phase });
    },
  };
}

// The runner, not the worker, verifies acceptance commands. It runs in the worker process with the
// worker's environment, minus the flags that would make a child think it is itself a worker or a test.
async function runAcceptanceChecks(root, job) {
  // Checks can take minutes; expose that state so parent views stop showing a live worker.
  createJobProgressUpdater(root, job).patch({ phase: 'checking', checkPid: null });
  appendTaskEvent(root, job.id, 'task.checking', { count: job.checks.length, commands: job.checks.slice(0, 8) });
  const configured = Number(job.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
  const timeoutMs = Number.isSafeInteger(configured) && configured > 0 && configured <= 2147000000 ? configured : DEFAULT_CHECK_TIMEOUT_MS;
  const env = { ...process.env };
  delete env.AGENT_DELEGATION_WORKER;
  delete env.NODE_TEST_CONTEXT;
  const results = [];
  for (const command of job.checks) {
    const startedAt = Date.now();
    let child;
    try {
      // Publish the PID under the same lock that cancel uses to claim the task.
      mutateJob(root, job.id, current => {
        if (current.status === 'cancelled') return current;
        child = spawn(command, {
          shell: true,
          cwd: job.workspaceRoot ?? process.cwd(),
          env,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { ...current, checkPid: child.pid ?? null };
      });
    } catch (error) {
      if (child?.pid) terminateProcess(child.pid, { requireTree: true });
      throw error;
    }
    if (!child) break;
    const { exitCode, timedOut, output } = await collectCheckOutput(child, timeoutMs);
    mutateJob(root, job.id, current => current.checkPid === child.pid ? { ...current, checkPid: null } : current);
    const failed = timedOut || (exitCode ?? 1) !== 0;
    const tail = output.split(/\r?\n/).slice(-CHECK_TAIL_LINES).join('\n').slice(-CHECK_TAIL_CHARS);
    const result = { command: String(command), exitCode, timedOut, durationMs: Date.now() - startedAt, tail };
    if (failed) result.failures = extractCheckFailures(output);
    results.push(result);
  }
  return results;
}

function collectCheckOutput(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let timedOut = false, output = '', error;
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid) terminateProcess(child.pid, { requireTree: true }); }
      catch (failure) { reject(failure); }
    }, timeoutMs);
    const capture = chunk => { output = (output + chunk).slice(-1024 * 1024); };
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', capture);
    }
    child.once('error', failure => { error = failure; });
    child.once('close', exitCode => {
      clearTimeout(timer);
      resolve({ exitCode, timedOut, output: output || error?.message || '' });
    });
  });
}

export async function runTrackedJob({ root, job, run }) {
  const updater = createJobProgressUpdater(root, job);
  // A queued dispatch already exists on disk; preserve its newly prepared prompt.
  const started = updater.patch({ status: 'running', phase: 'starting', startedAt: job.startedAt ?? isoNow(), pid: job.pid ?? process.pid, workerPid: job.workerPid ?? process.pid, ...(job.request !== undefined ? { request: job.request } : {}) });
  if (started.status === 'cancelled') return started;
  appendTaskEvent(root, job.id, 'task.started', { executor: job.executor, role: job.role ?? null, integration: job.integration ?? 'cli', context: job.context ?? null });
  try {
    const result = await run(createProgressReporter(root, job));
    const persisted = readJobFile(root, job.id);
    if (persisted?.status === 'cancelled') return persisted;
    if (job.worktree?.worktreePath && result && typeof result === 'object') {
      const wtFiles = listWorktreeChangedFiles(job.worktree);
      if (wtFiles.length) result.changedFiles = [...new Set([...(result.changedFiles ?? []), ...wtFiles])];
    }
    const workerStatus = result?.status ?? 'completed';
    if (!['completed', 'failed', 'cancelled'].includes(workerStatus)) throw new Error(`Invalid task terminal status: ${workerStatus}`);
    let status = workerStatus;
    let errorMessage = result?.error ?? null;
    let checkResults;
    if (workerStatus === 'completed' && job.checks?.length) {
      checkResults = await runAcceptanceChecks(root, job);
      // Checks can take minutes; a parent may cancel the task while they run. Never revive it.
      const during = readJobFile(root, job.id);
      if (during?.status === 'cancelled') {
        const kept = checkResults.length
          ? mutateJob(root, job.id, current => current?.status === 'cancelled' ? { ...current, checkResults, updatedAt: isoNow() } : current)
          : null;
        return kept ?? during;
      }
      const failed = checkResults.find(item => item.timedOut || (item.exitCode ?? 1) !== 0);
      if (failed) {
        status = 'failed';
        errorMessage = `check failed: ${failed.command} (exit ${failed.exitCode ?? 1})`;
      }
    }
    // A provider that could not run the model is not a quality failure: tell the parent so it can
    // redispatch. An imposed timeout and a worker that edited files do not qualify.
    const unavailable = status === 'failed'
      && MODEL_UNAVAILABLE.test(String(errorMessage ?? ''))
      && !/^Executor timed out/.test(String(errorMessage ?? ''))
      && !result?.changedFiles?.length;
    const exitCode = status === 'failed' && workerStatus === 'completed' ? 1 : (result?.exitCode ?? (status === 'completed' ? 0 : 1));
    const final = updater.patch({ status, phase: status === 'completed' ? 'done' : status, result, ...(checkResults ? { checkResults } : {}), completedAt: isoNow(), exitCode, errorMessage, ...(unavailable ? { unavailable: true } : {}) });
    if (final.status === 'cancelled' && status !== 'cancelled') return final;
    appendTaskEvent(root, job.id, `task.${status}`, { conversationId: job.conversationId ?? result?.conversationId ?? null, summary: String(result?.response ?? '').slice(0, 8192), error: String(errorMessage ?? '').slice(0, 8192) || null, changedFiles: result?.changedFiles?.slice(0, 256) ?? [], context: job.context ?? null, ...(unavailable ? { unavailable: true } : {}) });
  } catch (err) {
    const persisted = readJobFile(root, job.id);
    if (persisted?.status === 'cancelled') return persisted;
    updater.patch({ status: 'failed', phase: 'failed', errorMessage: err?.message ?? String(err), completedAt: isoNow(), exitCode: 1 });
    appendTaskEvent(root, job.id, 'task.failed', { error: String(err?.message ?? err).slice(0, 8192), context: job.context ?? null });
  }
  return readJobFile(root, job.id);
}
