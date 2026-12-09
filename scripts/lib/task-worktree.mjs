import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs, rejectUnsupported } from './args.mjs';
import { runCommand } from './process.mjs';
import { isoNow, mutateJob } from './state.mjs';
import { artifactId } from './artifact-store.mjs';
import { appendTaskEvent } from './task-events.mjs';
import { taskRoot, taskSession } from './task-api.mjs';
import { fastSelectTask, TERMINAL_TASKS } from './task-view.mjs';
import {
  applyPatch,
  captureWorkerPatch,
  cleanupWorkerWorktree,
  createWorkerWorktree,
  patchAlreadyApplied,
} from './supervisor-git.mjs';
import { evictPoolCwd } from './executors/rpc-pool.mjs';

const MAX_INLINE_DIFF = 64 * 1024;

function patchFileFor(root, taskId) {
  const dir = join(root, 'patches');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${artifactId(taskId)}.patch`);
}

function gitStat(worktreePath, baseCommit, env) {
  const res = runCommand('git', ['diff', '--cached', '--stat', baseCommit, '--'], {
    cwd: worktreePath,
    env: { ...env, GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: 30_000,
  });
  return res.code === 0 ? res.stdout.trim() : '';
}

export function createTaskWorktree(cwd, { env = process.env } = {}) {
  // Detached worktree at HEAD never modifies the parent working tree, so
  // delegating from a dirty parent checkout is safe and frictionless.
  const wt = createWorkerWorktree(cwd, { allowDirty: true, env });
  return { ...wt, status: 'active', createdAt: isoNow() };
}

export function listWorktreeChangedFiles(worktree, { env = process.env } = {}) {
  if (!worktree?.worktreePath || !existsSync(worktree.worktreePath)) return [];
  const res = runCommand('git', ['status', '--porcelain', '-uall'], {
    cwd: worktree.worktreePath,
    env: { ...env, GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: 30_000,
  });
  if (res.code !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => line.slice(3).trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

export function inspectTaskWorktree(root, job, { env = process.env, statOnly = false } = {}) {
  const wt = job?.worktree;
  if (!wt?.worktreePath) throw new Error(`Task ${job?.id ?? ''} was not started with --worktree`);
  if (!existsSync(wt.worktreePath)) {
    if (wt.patchFile && existsSync(wt.patchFile)) {
      const raw = readFileSync(wt.patchFile, 'utf8');
      return {
        taskId: job.id,
        worktreeStatus: wt.status ?? 'cleaned',
        baseCommit: wt.baseCommit,
        changedFiles: wt.changedFiles ?? [],
        empty: raw.length === 0,
        patchFile: wt.patchFile,
        stat: '',
        ...(statOnly ? {} : { diff: raw.slice(0, MAX_INLINE_DIFF), truncated: raw.length > MAX_INLINE_DIFF }),
      };
    }
    throw new Error(`Worktree for ${job.id} no longer exists (status: ${wt.status ?? 'removed'})`);
  }
  const patchFile = patchFileFor(root, job.id);
  const captured = captureWorkerPatch(wt.worktreePath, { baseCommit: wt.baseCommit, patchFile, env });
  const stat = gitStat(wt.worktreePath, wt.baseCommit, env);
  const raw = captured.empty ? '' : readFileSync(patchFile, 'utf8');
  return {
    taskId: job.id,
    worktreePath: wt.worktreePath,
    worktreeStatus: wt.status ?? 'active',
    baseCommit: wt.baseCommit,
    changedFiles: captured.changedFiles,
    bytes: captured.bytes,
    empty: captured.empty,
    patchFile,
    stat,
    ...(statOnly ? {} : { diff: raw.slice(0, MAX_INLINE_DIFF), truncated: raw.length > MAX_INLINE_DIFF }),
  };
}

export async function applyTaskWorktree(root, job, { env = process.env, keep = false } = {}) {
  const wt = job?.worktree;
  if (!wt?.worktreePath) throw new Error(`Task ${job?.id ?? ''} was not started with --worktree`);
  if (!TERMINAL_TASKS.has(job.status)) throw new Error(`Task ${job.id} is still ${job.status}; wait for it to finish before applying`);
  if (wt.status === 'discarded') throw new Error(`Worktree for ${job.id} was already discarded`);
  if (wt.status === 'applied') {
    return { taskId: job.id, applied: true, alreadyApplied: true, changedFiles: wt.changedFiles ?? [], patchFile: wt.patchFile ?? null, cleaned: !existsSync(wt.worktreePath) };
  }
  const patchFile = patchFileFor(root, job.id);
  const captured = captureWorkerPatch(wt.worktreePath, { baseCommit: wt.baseCommit, patchFile, env });
  let alreadyApplied = false;
  if (!captured.empty) {
    if (patchAlreadyApplied(wt.root, patchFile, { env })) {
      alreadyApplied = true;
    } else {
      applyPatch(wt.root, patchFile, { env });
    }
  }
  if (!keep) { try { await evictPoolCwd(wt.worktreePath, env); } catch {} }
  const cleanup = keep ? { removed: false } : cleanupWorkerWorktree(wt, { env });
  const updatedWorktree = {
    ...wt,
    status: 'applied',
    appliedAt: isoNow(),
    patchFile,
    changedFiles: captured.changedFiles,
  };
  mutateJob(root, job.id, current => ({ ...current, worktree: updatedWorktree }));
  appendTaskEvent(root, job.id, 'worktree.applied', { changedFiles: captured.changedFiles, empty: captured.empty, cleaned: cleanup.removed });
  return {
    taskId: job.id,
    applied: true,
    alreadyApplied,
    empty: captured.empty,
    changedFiles: captured.changedFiles,
    patchFile,
    cleaned: cleanup.removed,
  };
}

export async function discardTaskWorktree(root, job, { env = process.env } = {}) {
  const wt = job?.worktree;
  if (!wt?.worktreePath) throw new Error(`Task ${job?.id ?? ''} was not started with --worktree`);
  if (!TERMINAL_TASKS.has(job.status)) throw new Error(`Task ${job.id} is still ${job.status}; cancel or wait before discarding`);
  if (wt.status === 'discarded') {
    return { taskId: job.id, discarded: true, alreadyDiscarded: true, cleaned: !existsSync(wt.worktreePath) };
  }
  try { await evictPoolCwd(wt.worktreePath, env); } catch {}
  const cleanup = existsSync(wt.worktreePath) ? cleanupWorkerWorktree(wt, { env }) : { removed: true };
  mutateJob(root, job.id, current => ({ ...current, worktree: { ...wt, status: 'discarded', discardedAt: isoNow() } }));
  appendTaskEvent(root, job.id, 'worktree.discarded', { cleaned: cleanup.removed });
  return { taskId: job.id, discarded: true, cleaned: cleanup.removed };
}

export async function runWorktreeCommand(command, argv, context = {}) {
  const out = context.out ?? process.stdout;
  const err = context.err ?? process.stderr;
  const env = context.env ?? process.env;
  try {
    if (env.AGENT_DELEGATION_WORKER === '1') throw new Error(`A delegated worker cannot run ${command}`);
    const extraBool = command === 'diff' ? ['stat'] : command === 'apply' ? ['keep'] : [];
    const { opts, positionals } = parseArgs(argv, { extraBool });
    rejectUnsupported(opts, ['cwd', 'session-id', 'json', ...extraBool], command);
    if (positionals.length !== 1) throw new Error(`${command} requires one task ID`);
    const cwd = resolve(context.cwd ?? process.cwd(), opts.cwd ?? '.');
    const root = taskRoot(cwd, env);
    const sessionId = opts['session-id'] ?? taskSession(env);
    const snapshot = fastSelectTask(root, sessionId, positionals[0]);
    let result;
    if (command === 'diff') result = inspectTaskWorktree(root, snapshot.task, { env, statOnly: opts.stat === true });
    else if (command === 'apply') result = await applyTaskWorktree(root, snapshot.task, { env, keep: opts.keep === true });
    else result = await discardTaskWorktree(root, snapshot.task, { env });
    if (opts.json) {
      out.write(JSON.stringify(result) + '\n');
    } else if (command === 'diff') {
      if (result.empty) out.write(`No changes in worktree for ${result.taskId}.\n`);
      else {
        if (result.stat) out.write(result.stat + '\n');
        if (!opts.stat && result.diff) out.write((result.stat ? '\n' : '') + result.diff + (result.truncated ? '\n[truncated]\n' : '\n'));
      }
    } else if (command === 'apply') {
      out.write(result.empty
        ? `No changes to apply from ${result.taskId}.${result.cleaned ? ' Worktree cleaned up.' : ''}\n`
        : `Applied ${result.changedFiles.length} file(s) from ${result.taskId}${result.alreadyApplied ? ' (already applied)' : ''}.${result.cleaned ? ' Worktree cleaned up.' : ''}\n`);
    } else {
      out.write(`Discarded worktree for ${result.taskId}.\n`);
    }
    return 0;
  } catch (error) {
    err.write(`error: ${error.message}\n`);
    return 1;
  }
}
