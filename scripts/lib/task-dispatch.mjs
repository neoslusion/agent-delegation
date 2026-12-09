import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseArgs, rejectUnsupported } from './args.mjs';
import { loadDelegationConfig, resolveRoute } from './delegation-config.mjs';
import { createJobRecord, createJobLogFile, DEFAULT_CHECK_TIMEOUT_MS } from './tracked-jobs.mjs';
import { get } from './executors/registry.mjs';
import { requireCapabilities } from './executors/capabilities.mjs';
import { generateJobId, isoNow, readJobFile, upsertJob, mutateJob } from './state.mjs';
import { withArtifactLock } from './artifact-store.mjs';
import { taskRoot, taskSession } from './task-api.mjs';
import { createTaskContext, contextReference, readTaskContext } from './task-context.mjs';
import { appendTaskEvent } from './task-events.mjs';
import { visibleTasks, selectTask, waitForTask, renderTaskSnapshot, TERMINAL_TASKS } from './task-view.mjs';
import { waitBudget } from './terminal-tasks.mjs';
import { advisorExecution } from './advisor.mjs';
import { createTaskWorktree } from './task-worktree.mjs';

const WORKER = resolve(import.meta.dirname, '../task-worker.mjs');
const ROUTE_FIELDS = ['role', 'executor', 'integration', 'model', 'fallbackModels', 'effort', 'agent', 'advisor', 'startup', 'timeout-ms', 'instructions', 'readOnly', 'purpose'];
const TURN_FIELDS = ['role', 'executor', 'integration', 'model', 'effort', 'agent', 'advisor', 'startup', 'timeout-ms'];
// `fallbackModels` is deliberately not a TURN_FIELD: a follow-up resumes the model that ran, with no chain.
export const READ_ONLY_NOTICE = 'Read-only run: the worker can inspect but not edit files. For implementation work pass --approve-all (MCP: approveAll: true).';
const EMPTY_PAYLOAD = { acceptanceCriteria: [], decisions: [], ownership: {}, evidence: [], blockers: [] };

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bounded = (value, max = 8192) => String(value ?? '').slice(0, max);
const pick = (source, keys) => Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, source[key]]));

function dispatchRoute(config, opts, previous) {
  const sameProvider = previous && (!opts.executor || opts.executor === previous.executor) && (!opts.integration || opts.integration === (previous.integration ?? 'cli')) && (!opts.role || opts.role === previous.role);
  const inherited = previous ? { executor: previous.executor, integration: previous.integration ?? 'cli', model: previous.model ?? undefined, ...previous.execution } : {};
  return resolveRoute(config, {
    ...(sameProvider ? pick(inherited, TURN_FIELDS) : {}),
    ...(previous && !opts.role && previous.role ? { role: previous.role } : {}),
    ...(previous && (!opts.role || opts.role === previous.role) ? { executor: opts.executor ?? previous.executor } : {}),
    ...opts,
  });
}

function executionFor(config, route, { approveAll, conversation, jsonSchema }) {
  return {
    ...pick(route, ROUTE_FIELDS),
    json: true,
    'approve-all': approveAll === true && !route.readOnly,
    conversation,
    'json-schema': jsonSchema,
    ...advisorExecution(config, route),
  };
}

function handoffEvidence(previous) {
  return [
    `Handoff from ${previous.id} (${previous.executor}/${previous.integration ?? 'cli'}), status ${previous.status}: ${bounded(previous.result?.response)}`,
    `Changed files: ${bounded(JSON.stringify(previous.result?.changedFiles ?? []))}`,
    `Checks: ${bounded(JSON.stringify(previous.result?.structuredOutput?.checks ?? []))}`,
  ].join('\n');
}

function handoffBlockers(previous) {
  return [
    ...(previous.result?.structuredOutput?.blockers ?? []).filter(item => typeof item === 'string').slice(0, 16).map(item => bounded(item)),
    ...(previous.errorMessage ? [bounded(previous.errorMessage)] : []),
  ];
}

// A follow-up keeps the previous payload and appends its outcome; a provider switch
// builds the portable handoff from the same snapshot instead of a native session.
function buildContext(root, previous, prompt, snapshot) {
  const payload = snapshot?.payload ?? { objective: previous?.assignment ?? prompt, ...EMPTY_PAYLOAD };
  return createTaskContext(root, {
    ...payload,
    objective: bounded(payload.objective, 16384),
    ...(previous ? {
      evidence: [...(payload.evidence ?? []).slice(-16), handoffEvidence(previous), `New assignment: ${bounded(prompt)}`],
      blockers: [...(payload.blockers ?? []).slice(-16), ...handoffBlockers(previous)],
    } : {}),
  });
}

function startWorker({ root, record, cwd, env, sessionId }) {
  const log = openSync(record.logFile, 'a');
  let child;
  try {
    child = spawn(process.execPath, [WORKER, root, record.id], {
      cwd,
      env: { ...env, AGENT_SESSION_ID: sessionId, AGENT_DELEGATION_WORKER: '1' },
      stdio: ['ignore', log, log],
      detached: true,
      windowsHide: true,
      shell: false,
    });
    const spawned = new Promise((resolveSpawn, reject) => {
      child.once('spawn', resolveSpawn);
      child.once('error', reject);
    });
    spawned.catch(() => {});
    record.pid = child.pid;
    record.workerPid = child.pid;
    record.processIdentity = { pid: child.pid, binary: process.execPath, startedAt: isoNow() };
    // Publish the queued event before the record allows the worker to start.
    appendTaskEvent(root, record.id, 'task.queued', {
      executor: record.executor,
      integration: record.integration,
      role: record.role,
      context: record.context,
      previousTaskId: record.previousTaskId,
    });
    upsertJob(root, record);
    return { child, spawned };
  } catch (error) {
    try { child?.kill(); } catch {}
    throw error;
  } finally {
    closeSync(log);
  }
}

function publishTask({ root, id, identity, sessionId, route, prompt, cwd, env, execution, previous, sameSession, opts, adapter, takeContext, checks, checkTimeoutMs, useWorktree }) {
  return withArtifactLock(join(root, 'dispatch', id), () => {
    const existing = readJobFile(root, id);
    if (existing) {
      if (existing.dispatchFingerprint !== identity) throw new Error('Request ID was already used for a different assignment or route');
      // Compare stored verification settings separately so existing retry keys remain valid.
      if (JSON.stringify(existing.checks ?? []) !== JSON.stringify(checks)
        || (checks.length && (existing.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS) !== checkTimeoutMs)) {
        throw new Error('Request ID was already used for different acceptance checks or check timeout');
      }
      return { record: existing, created: false, child: null, spawned: null };
    }
    const activeTurn = sameSession && visibleTasks(root, sessionId).some(task => !TERMINAL_TASKS.has(task.status)
      && task.executor === route.executor
      && (task.integration ?? 'cli') === route.integration
      && (task.conversationId === previous.conversationId || task.execution?.conversation === previous.conversationId));
    if (activeTurn) throw new Error('Native session already has an active turn; wait before following up');

    let worktree = null;
    if (previous?.worktree?.status === 'active' && existsSync(previous.worktree.worktreePath)) {
      worktree = previous.worktree;
    } else if (useWorktree) {
      worktree = createTaskWorktree(cwd, { env });
    }
    const workerCwd = worktree ? worktree.worktreePath : cwd;

    const snapshot = takeContext();
    Object.assign(execution, { 'context-id': snapshot.id, 'context-revision': String(snapshot.revision) });
    const record = createJobRecord({
      executor: route.executor,
      kind: 'task',
      request: prompt,
      sessionId,
      workspaceRoot: workerCwd,
      overrides: {
        id,
        role: route.role ?? null,
        model: route.model ?? null,
        // Shown on failure so the orchestrator can choose to redispatch; never applied automatically.
        fallback: route.fallback ?? null,
        integration: route.integration,
        capabilities: adapter.capabilities,
        jobClass: route.readOnly ? 'review' : 'task',
        // Without explicit approval the executor runs read-only (e.g. OpenCode's plan agent).
        write: !route.readOnly && execution['approve-all'] === true,
        context: contextReference(snapshot),
        previousTaskId: previous?.id ?? null,
        requestId: opts['request-id'] ?? null,
        dispatchFingerprint: identity,
        checks,
        checkTimeoutMs,
        ...(worktree ? { worktree, parentWorkspaceRoot: cwd } : {}),
        execution,
      },
    });
    createJobLogFile(root, record);
    return { record, created: true, ...startWorker({ root, record, cwd: workerCwd, env, sessionId }) };
  });
}

export async function runDispatch(command, argv, context = {}) {
  const out = context.out ?? process.stdout, err = context.err ?? process.stderr, env = context.env ?? process.env;
  try {
    if (env.AGENT_DELEGATION_WORKER === '1') throw new Error('A delegated worker cannot launch another task');
    const { opts, positionals } = parseArgs(argv, { extraBool: ['worktree'], extraValue: ['check', 'check-timeout-ms'], repeatable: ['check'] });
    const allowed = ['cwd', 'config', 'session-id', 'role', 'executor', 'integration', 'model', 'effort', 'agent', 'timeout-ms', 'prompt-file', 'context-id', 'context-revision', 'approve-all', 'json-schema', 'request-id', 'json', 'wait', 'wait-timeout-ms', 'fresh', 'check', 'check-timeout-ms', 'worktree'];
    rejectUnsupported(opts, allowed, command);
    const cwd = resolve(context.cwd ?? process.cwd(), opts.cwd ?? '.');
    const root = taskRoot(cwd, env), sessionId = opts['session-id'] ?? taskSession(env);
    if (!sessionId) throw new Error('Delegation requires a parent session ID (AGENT_SESSION_ID or --session-id)');
    let previous;
    if (command === 'follow-up') {
      if (!positionals.length) throw new Error('follow-up requires a task ID');
      previous = selectTask(root, visibleTasks(root, sessionId), positionals.shift()).task;
      if (previous.kind === 'run' || previous.supervisorId) throw new Error('Use run --resume for supervisors; their child tasks belong to the supervisor');
      if (!TERMINAL_TASKS.has(previous.status)) throw new Error('Task is active; use steer or wait before a follow-up');
    }
    if (opts['prompt-file'] && positionals.length) throw new Error('Use --prompt-file or an inline assignment, not both');
    const prompt = opts['prompt-file'] ? readFileSync(resolve(cwd, opts['prompt-file']), 'utf8') : positionals.join(' ');
    if (!prompt?.trim() || Buffer.byteLength(prompt) > 128 * 1024) throw new Error('An assignment of at most 128 KiB is required');
    if (opts['request-id'] !== undefined && (opts['request-id'].length < 1 || opts['request-id'].length > 128)) throw new Error('--request-id requires 1–128 characters');
    if (opts['context-revision'] && !opts['context-id']) throw new Error('--context-revision requires --context-id');
    if (opts['wait-timeout-ms'] !== undefined && !opts.wait) throw new Error('--wait-timeout-ms requires --wait');
    // A follow-up inherits the previous task's checks unless this round supplies new ones.
    const checks = opts.check === undefined ? (previous?.checks ?? []) : opts.check.map(String);
    if (checks.length > 8) throw new Error('At most 8 --check commands are allowed');
    if (checks.some(check => !check.trim() || check.length > 500)) throw new Error('--check requires 1–500 characters');
    const checkTimeoutMs = opts['check-timeout-ms'] === undefined
      ? (previous?.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS)
      : Number(opts['check-timeout-ms']);
    if (!Number.isSafeInteger(checkTimeoutMs) || checkTimeoutMs <= 0 || checkTimeoutMs > 2147000000) throw new Error('--check-timeout-ms requires a positive integer below 2147000001');
    const config = loadDelegationConfig(cwd, opts.config, env);
    const route = dispatchRoute(config, opts, previous);
    if (route.transport === 'native') throw new Error(`Role ${route.role} uses native ${route.executor} agent ${route.nativeAgent}; dispatch through the host or explicitly pass --executor ${route.executor}`);
    const adapter = get(route.executor, route.integration);
    requireCapabilities(route.executor, { integration: route.integration, agent: route.agent, advisor: route.advisor, jsonSchema: opts['json-schema'] });
    if (route.integration === 'acp' && route.fallbackModels?.length) throw new Error('ACP does not support automatic model chains; select a single model or use the CLI integration');
    if (route['timeout-ms'] !== undefined && (!Number.isSafeInteger(Number(route['timeout-ms'])) || Number(route['timeout-ms']) <= 0 || Number(route['timeout-ms']) > 2147000000)) throw new Error('Executor timeout must be a positive integer below 2147000001');
    const timeoutMs = waitBudget(opts['wait-timeout-ms']);
    const sameSession = previous && !opts.fresh && previous.executor === route.executor && (previous.integration ?? 'cli') === route.integration;
    if (sameSession && !previous.conversationId) throw new Error('Previous task has no native session; use --fresh for an explicit handoff');
    let snapshot = opts['context-id'] ? readTaskContext(root, opts['context-id'], opts['context-revision'] === undefined ? null : Number(opts['context-revision'])) : previous?.context ? readTaskContext(root, previous.context.id, previous.context.revision) : null;
    // A follow-up continues the same job, so it keeps the previous task's write
    // permission unless this round says otherwise; otherwise a fix-up round on a
    // writer silently runs read-only and cannot edit anything.
    const approveAll = opts['approve-all'] ?? previous?.execution?.['approve-all'];
    const execution = executionFor(config, route, { approveAll, conversation: sameSession ? previous.conversationId : null, jsonSchema: opts['json-schema'] });
    const useWorktree = opts.worktree === true;
    const identity = fingerprint({ prompt, execution, previousTaskId: previous?.id ?? null, context: snapshot ? contextReference(snapshot) : null, ...(useWorktree ? { worktree: true } : {}) });
    const id = opts['request-id'] ? `task-${fingerprint([sessionId, opts['request-id']]).slice(0, 24)}` : generateJobId('task');
    const takeContext = () => {
      if (!snapshot || (previous && !sameSession && !opts['context-id'])) snapshot = buildContext(root, previous, prompt, snapshot);
      return snapshot;
    };
    const publish = () => publishTask({ root, id, identity, sessionId, route, prompt, cwd, env, execution, previous, sameSession, opts, adapter, takeContext, checks, checkTimeoutMs, useWorktree });
    const published = sameSession
      ? withArtifactLock(join(root, 'conversations', fingerprint([route.executor, route.integration, previous.conversationId])), publish)
      : publish();
    const { record: job, child, spawned, created } = published;
    if (child) {
      try {
        await spawned;
        child.unref();
      } catch (error) {
        mutateJob(root, id, current => ({ ...current, status: 'failed', phase: 'failed', completedAt: isoNow(), errorMessage: error.message, pid: null }));
        appendTaskEvent(root, id, 'task.failed', { error: error.message });
        throw error;
      }
    }
    if (opts.wait) {
      const result = await waitForTask(root, sessionId, id, { timeoutMs });
      out.write((opts.json ? JSON.stringify({ ...result, created }) : renderTaskSnapshot(result)) + '\n');
      return result.waitTimedOut || result.status === 'completed' ? 0 : 1;
    }
    // A writable role without approval silently runs read-only and still "completes"; say so up front.
    const notice = job.jobClass === 'task' && !job.write ? READ_ONLY_NOTICE : undefined;
    const worktreeSummary = job.worktree ? { path: job.worktree.worktreePath, baseCommit: job.worktree.baseCommit, status: job.worktree.status } : undefined;
    const receipt = { taskId: id, status: job.status, created, executor: job.executor, integration: job.integration, role: job.role, write: job.write === true, ...(worktreeSummary ? { worktree: worktreeSummary } : {}), ...(notice ? { notice } : {}), context: job.context, previousTaskId: job.previousTaskId };
    out.write(opts.json ? JSON.stringify(receipt) + '\n' : `${created ? 'Delegated' : 'Existing task'} ${id} to ${job.role ?? job.executor} (${job.executor}/${job.integration}).\n${notice ? `${notice}\n` : ''}Use tasks ${id}, wait ${id}, or watch ${id} with this parent session.\n`);
    return 0;
  } catch (error) {
    err.write(`error: ${error.message}\n`);
    return 1;
  }
}
