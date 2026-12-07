import { appendTaskEvent } from './task-events.mjs';
import { abortOpencodeSession, OPENCODE_ABORT_METHOD } from './executors/opencode.mjs';

// Best effort: stop the provider-side session before the local client is killed,
// and always make the outcome visible on the task's event stream.
export function abortTaskProviderSession(root, job, env = process.env) {
  if (job?.executor !== 'opencode' || (job.integration ?? 'cli') !== 'cli') return null;
  const sessionId = job.providerSessionId ?? job.conversationId ?? null;
  const outcome = sessionId
    ? abortOpencodeSession(sessionId, { binary: env.OPENCODE_BINARY ?? 'opencode', cwd: job.workspaceRoot, env })
    : { ok: false, method: OPENCODE_ABORT_METHOD, error: 'no session id yet' };
  try { appendTaskEvent(root, job.id, 'task.provider_abort', outcome); } catch {}
  return outcome;
}
