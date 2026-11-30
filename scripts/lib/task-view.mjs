import { listJobs } from './state.mjs';
import { listSupervisors } from './supervisor-state.mjs';
import { readTaskEvents } from './task-events.mjs';
import { resolveResultJob } from './job-control.mjs';

export const TERMINAL_TASKS = new Set(['completed', 'failed', 'cancelled']);

export function visibleTasks(root, sessionId, all = false) {
  if (!sessionId && !all) throw new Error('Use --session-id ID or --all to select terminal tasks');
  const records = [...listJobs(root), ...listSupervisors(root)];
  const parents = new Set(records.filter(task => task.kind === 'run' && task.sessionId === sessionId).map(task => task.id));
  return records.filter(task => all || task.sessionId === sessionId || parents.has(task.supervisorId))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.id.localeCompare(b.id));
}

export function taskSnapshot(root, task, records) {
  const children = records.filter(child => child.supervisorId === task.id);
  const activeChildren = children.filter(child => !TERMINAL_TASKS.has(child.status));
  const events = readTaskEvents(root, task.id);
  const terminal = TERMINAL_TASKS.has(task.status);
  return {
    taskId: task.id,
    status: task.status,
    workState: activeChildren.length ? 'waiting_for_children' : terminal ? 'result_available' : 'working',
    ready: terminal && activeChildren.length === 0,
    attentionRequired: task.status === 'failed' || (!terminal && events.some(event => ['task.input_required', 'permission.denied'].includes(event.type))),
    eventCursor: events.at(-1)?.sequence ?? 0,
    terminalEventSequence: events.findLast(event => event.type === `task.${task.status}`)?.sequence ?? null,
    childTaskIds: children.map(child => child.id),
    activeChildTaskIds: activeChildren.map(child => child.id),
    task,
  };
}

export function selectTask(root, records, id) {
  return taskSnapshot(root, resolveResultJob(records, id), records);
}

export async function waitForTask(root, sessionId, id, { timeoutMs = 60000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const records = visibleTasks(root, sessionId);
    const snapshot = selectTask(root, records, id);
    if (snapshot.ready || Date.now() >= deadline) return { ...snapshot, waitTimedOut: !snapshot.ready };
    await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))));
  }
}

function workerExited(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return false; } catch (error) { return error.code !== 'EPERM'; }
}

// Unbounded on purpose: a host runs this as a background command whose exit re-invokes the parent,
// so it must return only when the parent has something to act on, never on a polling budget.
export async function waitForWake(root, sessionId, id) {
  while (true) {
    const snapshot = wakeState(root, sessionId, id);
    if (snapshot) return snapshot;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

// The task's snapshot once the parent has something to act on (result, needs input, lost worker), else null.
function wakeState(root, sessionId, id) {
  const snapshot = selectTask(root, visibleTasks(root, sessionId), id);
  if (snapshot.ready || snapshot.attentionRequired) return { ...snapshot, waitTimedOut: false };
  if (!workerExited(snapshot.task.workerPid)) return null;
  // Re-read so a worker that recorded its result just before exiting is not reported as lost.
  const latest = selectTask(root, visibleTasks(root, sessionId), id);
  return { ...latest, waitTimedOut: false, workerExited: !latest.ready };
}

// One wake for a batch of tasks: returns when every task has a result, or as soon as any task failed, needs
// input or lost its worker (it cannot finish without the parent). With `any`, the first task to wake ends the
// wait. Entries are compact on purpose; read a full result with `tasks ID`.
export async function waitForWakeAll(root, sessionId, ids, { any = false } = {}) {
  for (const id of ids) selectTask(root, visibleTasks(root, sessionId), id);
  while (true) {
    const states = ids.map(id => [id, wakeState(root, sessionId, id)]);
    const woken = states.filter(([, state]) => state);
    const urgent = woken.some(([, state]) => state.attentionRequired || state.workerExited);
    if (urgent || (any ? woken.length > 0 : woken.length === ids.length)) {
      const tasks = states.map(([id, state]) => state
        ? { taskId: state.taskId, status: state.status, workState: state.workState, attentionRequired: state.attentionRequired, ...(state.workerExited ? { workerExited: true } : {}), ...(checkFailed(state.task) ? { checkFailed: true } : {}), ...(state.task.errorMessage ? { error: short(state.task.errorMessage, 300) } : {}) }
        : { taskId: id, status: 'running', workState: 'working', pending: true });
      return { tasks, waitTimedOut: false, allReady: !urgent && woken.length === ids.length };
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

const line = value => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
const short = (value, size = 72) => { const text = line(value); return text.length > size ? text.slice(0, size - 3) + '...' : text; };
const checkFailed = task => (task.checkResults ?? []).some(check => check.timedOut || (check.exitCode ?? 1) !== 0);

export function renderTaskList(root, records) {
  if (!records.length) return 'No tasks in this session.';
  const sorted = [...records.filter(task => !task.supervisorId), ...records.filter(task => task.supervisorId && !records.some(parent => parent.id === task.supervisorId))];
  const output = ['TASK / ROLE / PROVIDER                 STATE'];
  const render = (task, indent = '') => {
    const snapshot = taskSnapshot(root, task, records);
    const provider = task.kind === 'run' ? 'supervisor' : `${task.executor}/${task.integration ?? 'cli'}`;
    output.push(`${indent}${task.id}  ${task.role ?? task.kind}  ${provider}  ${snapshot.workState} (${task.status}, ${line(task.phase)})${snapshot.attentionRequired ? ' [attention]' : ''}`);
    output.push(`${indent}  ${short(task.title ?? task.request)}${task.context ? `  [context r${task.context.revision}]` : ''}`);
    for (const child of records.filter(child => child.supervisorId === task.id)) render(child, indent + '  ');
  };
  for (const task of sorted) render(task);
  return output.join('\n');
}

export function renderTaskSnapshot(snapshot) {
  const { task } = snapshot;
  const provider = task.kind === 'run' ? 'supervisor' : `${task.executor}/${task.integration ?? 'cli'}`;
  const lines = [`${task.id}: ${snapshot.workState} (${task.status})`, `Role: ${task.role ?? task.kind} | Provider: ${provider}`, `Phase: ${line(task.phase)} | Events: ${snapshot.eventCursor}`, `Workspace: ${line(task.workspaceRoot)}`];
  if (task.conversationId) lines.push(`Native session: ${line(task.conversationId)}`);
  if (task.context) lines.push(`Context: ${task.context.id}, revision ${task.context.revision}`);
  if (snapshot.childTaskIds.length) lines.push(`Children: ${snapshot.childTaskIds.join(', ')}`);
  if (task.result?.response || task.summary) lines.push('', line(task.result?.response ?? task.summary));
  if (task.checkResults?.length) {
    lines.push('');
    for (const check of task.checkResults) {
      lines.push(`check ${check.timedOut || check.exitCode !== 0 ? 'FAIL' : 'PASS'} ${line(check.command)}`);
      for (const failure of check.failures ?? []) lines.push(`  ${line(failure)}`);
    }
  }
  if (task.errorMessage) lines.push('', `Error: ${line(task.errorMessage)}`);
  if (task.evidence) lines.push(`Acceptance: ${task.evidence.accepted ? 'passed' : 'rejected'}${task.integrated ? '; integrated' : ''}`);
  if (task.logFile) lines.push(`Log: ${line(task.logFile)}`);
  if (snapshot.waitTimedOut) lines.push('Wait timed out; the task remains active.');
  return lines.join('\n');
}

// Only the worker's closing report is useful to the parent; the narration before it is not.
export function finalReport(response, maxChars = 2500) {
  const text = String(response ?? '');
  if (!text) return '';
  const lines = text.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i]) || /^Changed files/.test(lines[i]) || /^\*\*Changed/.test(lines[i])) start = i;
  }
  const report = start >= 0 ? lines.slice(start).join('\n') : text.slice(-1500);
  return report.length > maxChars ? report.slice(0, maxChars) : report;
}

export function relativeChangedFiles(files, project) {
  const base = String(project ?? '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  return [...new Set((files ?? []).map(file => {
    const normal = String(file).replaceAll('\\', '/');
    return base && normal.toLowerCase().startsWith(base + '/') ? normal.slice(base.length + 1) : normal;
  }))];
}

// One compact read of a finished task for the parent: identity, check results with failure markers,
// changed files and the closing report, without the worker's narration.
export function briefTask(snapshot, project) {
  const { task } = snapshot;
  const checks = (task.checkResults ?? []).map(check => ({
    status: check.timedOut || (check.exitCode ?? 1) !== 0 ? 'FAIL' : 'PASS',
    command: String(check.command),
    durationMs: Number(check.durationMs) || 0,
    ...(check.failures ? { failures: check.failures } : {}),
  }));
  return {
    id: task.id,
    role: task.role ?? task.kind ?? null,
    executor: task.executor ?? null,
    model: task.model ?? null,
    status: task.status,
    ...(task.errorMessage ? { errorMessage: String(task.errorMessage) } : {}),
    ...(task.unavailable ? { unavailable: true } : {}),
    checks,
    changedFiles: relativeChangedFiles(task.result?.changedFiles, project ?? task.workspaceRoot),
    finalReport: finalReport(task.result?.response ?? task.summary),
  };
}

// Model ids may already carry the provider prefix (e.g. `opencode/hy4-flash-free`);
// don't print `opencode/opencode/hy4-flash-free` when the executor is the same provider.
export function formatExecutorModel(executor, model) {
  if (!model) return executor ?? '-';
  const label = executor ?? '-';
  return model.startsWith(`${label}/`) ? model : `${label}/${model}`;
}

export function renderBrief(brief) {
  const lines = [
    `${brief.id}  ${brief.status}`,
    `Role: ${brief.role ?? '-'} | Executor/model: ${formatExecutorModel(brief.executor, brief.model)}`,
  ];
  if (brief.errorMessage) lines.push(`Error: ${line(brief.errorMessage)}`);
  if (brief.unavailable) lines.push('Provider could not run. Redispatch to the fallback role or another configured role; if none can run, do the work in the parent session.');
  if (brief.checks?.length) {
    lines.push('', 'Checks:');
    for (const check of brief.checks) {
      lines.push(`${check.status} ${line(check.command)} (${(check.durationMs / 1000).toFixed(1)}s)`);
      for (const failure of check.failures ?? []) lines.push(`  ${line(failure)}`);
    }
  }
  if (brief.changedFiles?.length) lines.push('', 'Changed files:', ...brief.changedFiles.map(file => `  ${line(file)}`));
  if (brief.finalReport) lines.push('', brief.finalReport);
  return lines.join('\n');
}
