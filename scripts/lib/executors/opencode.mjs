import { runCommand } from '../process.mjs';
import { appendTaskEvent } from '../task-events.mjs';
import { watchTaskControls } from '../task-controls.mjs';
import { collectContext } from './agy.mjs';
import { cliPreflight, runCli, terminateProcess } from './cli-process.mjs';

// OpenCode's read-only built-in agent; writers use its default agent with --auto.
const READ_ONLY_AGENT = 'plan';
// OpenCode's built-in default agent with edit tools.
const WRITE_AGENT = 'build';
// Seen when several `opencode run` processes start their servers at the same moment.
const STARTUP_RACE = /exited before reporting readiness/i;
const STARTUP_RETRIES = 2;
// Provider-side "this model cannot run right now" failures worth retrying on the next model.
// A model that ran and produced poor work does not match, so the chain never abandons a
// model that actually worked; a cancel, an imposed timeout or any edited file also blocks a switch.
export const MODEL_UNAVAILABLE = /(?:rate[\s_-]?limit|\b429\b|quota|usage[\s_-]+limit|insufficient[\s_-]+(?:credit|credits|balance|funds)|overloaded|\b50[23]\b|model[\s_-]+(?:not[\s_-]+found|unavailable)|ProviderModelNotFound|ECONNRESET|ETIMEDOUT|socket[\s_-]+hang[\s_-]+up)/i;
const RUNNER_TIMEOUT = /^Executor timed out/;

// `opencode api` discovers the background service (URL, port and password) from
// OpenCode's service state file and issues POST /api/session/{sessionID}/interrupt.
// Killing the `opencode run` client alone leaves the session running in the
// long-lived service, so cancellation must abort the service session as well.
export const OPENCODE_ABORT_METHOD = 'opencode api session.interrupt';
// A cold `opencode api` call can take ~20 s under load, so allow enough headroom.
const ABORT_TIMEOUT_MS = 30000;

export function abortOpencodeSession(sessionId, { binary = 'opencode', cwd, env = process.env, timeoutMs = ABORT_TIMEOUT_MS } = {}) {
  const args = ['api', 'session.interrupt', '--param', `sessionID=${sessionId}`];
  const script = /\.(mjs|cjs|js)$/i.test(binary);
  const result = runCommand(script ? process.execPath : binary, script ? [binary, ...args] : args, { cwd, env, timeoutMs });
  if (result.code === 0 && !result.error) return { ok: true, method: OPENCODE_ABORT_METHOD };
  const detail = (result.error?.message ?? result.stderr ?? result.stdout ?? '').trim();
  return { ok: false, method: OPENCODE_ABORT_METHOD, error: detail || `exit ${result.code ?? 'unknown'}` };
}

export function buildOpencodeArgs({ job = {}, options = {} }) {
  if (options.jsonSchema) throw new Error('opencode executor does not support schema-constrained output; select codex or claude for structured tasks');
  const args = ['run', '--format', 'json'];
  // The background service never sees per-run configuration, so an injected advisor needs a private server.
  if (options.advisorServer) args.push('--standalone');
  const approve = job.jobClass !== 'review' && !options.readOnly && options.approveAll;
  if (approve) args.push('--auto');
  // A resumed session keeps its last agent, so a writable follow-up of a read-only
  // turn must name the default writing agent or it stays on `plan`.
  const agent = options.agent ?? (!approve ? READ_ONLY_AGENT : options.conversation ? WRITE_AGENT : null);
  if (agent) args.push('--agent', agent);
  // OpenCode selects reasoning effort as a model variant (provider/model#variant).
  if (options.model) args.push('--model', options.effort ? `${options.model}#${options.effort}` : options.model);
  if (options.conversation) args.push('--session', options.conversation);
  return args;
}

// Adds the advisor MCP server to any inline configuration the user already supplies.
function advisorConfig(env, server) {
  if (!server) return {};
  const config = env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT) : {};
  config.mcp = { ...config.mcp, [server.name]: { type: 'local', command: [server.command, ...server.args], enabled: true } };
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
}

function addUsage(total, tokens = {}, cost = 0) {
  const sum = total ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  sum.input += tokens.input ?? 0; sum.output += tokens.output ?? 0; sum.reasoning += tokens.reasoning ?? 0;
  sum.cacheRead += tokens.cache?.read ?? 0; sum.cacheWrite += tokens.cache?.write ?? 0; sum.cost += cost ?? 0;
  return sum;
}

export function createOpencodeStream() {
  return {
    result: { status: 'failed', response: '', error: null, conversationId: null, usage: null, structuredOutput: null, changedFiles: [] },
    text: [],
    failure: null,
    started: false,
  };
}

// Interpret one `opencode run --format json` event. OpenCode has no terminal event, so
// success is a clean exit after at least one started step.
export function applyOpencodeEvent(stream, event, onProgress = () => {}) {
  const result = stream.result;
  if (event.sessionID) result.conversationId = event.sessionID;
  if (event.type === 'step_start') stream.started = true;
  const part = event.part ?? {};
  if (event.type === 'text' && part.text) stream.text.push(part.text);
  if (event.type === 'tool_use') {
    onProgress({ type: 'tool', name: part.tool ?? 'tool' });
    if (part.state?.status === 'completed') {
      // Edit tools list their files in metadata; fall back to the input path for tools that do not.
      const reported = part.state.metadata?.metadata?.files?.map(entry => entry.file).filter(Boolean) ?? [];
      const input = part.state.input?.path ?? part.state.input?.filePath;
      const files = reported.length ? reported : ['edit', 'write', 'patch'].includes(part.tool) && input ? [input] : [];
      for (const file of files) if (!result.changedFiles.includes(file)) result.changedFiles.push(file);
    }
  }
  // Only intermediate (tool-call) steps report step_finish, so usage can undercount the final answer.
  if (event.type === 'step_finish') result.usage = addUsage(result.usage, part.tokens, part.cost);
  if (event.type === 'error') stream.failure = event.error?.message ?? event.error?.type ?? 'OpenCode reported an error';
  return stream;
}

export async function runTask({ job = {}, prompt, options = {}, onProgress = () => {}, ...handlers }, { cwd, env = process.env } = {}) {
  const binary = options.binary ?? env.OPENCODE_BINARY ?? 'opencode';
  // A role may list an ordered chain: the first model is primary and the rest are tried only
  // when it cannot run. `fallbackModels` comes from the job's execution record.
  const chain = options.model && options.fallbackModels?.length ? [options.model, ...options.fallbackModels] : [options.model ?? null];
  let stream = createOpencodeStream();
  let reportedSessionId = null;
  let interrupted = false;
  const abort = () => abortOpencodeSession(stream.result.conversationId, { binary, cwd, env });

  // A graceful interrupt (where the integration supports it) must stop the service
  // session too. Cancellation is handled in the runner's cancel path, which has the
  // persisted session id and records task.provider_abort there.
  let stopControls = () => {};
  try {
    if (options.stateRoot && job.id) {
      stopControls = watchTaskControls(options.stateRoot, job.id, {
        interrupt: async () => {
          interrupted = true;
          if (!stream.result.conversationId) return;
          const outcome = abort();
          try { appendTaskEvent(options.stateRoot, job.id, 'task.provider_abort', outcome); } catch {}
        },
      });
    }
  } catch { /* interrupt controls are best effort; the run itself must still start */ }
  try {
    const failures = [];
    let final;
    for (let index = 0; index < chain.length; index += 1) {
      const model = chain[index] ?? undefined;
      // A fallback always starts a fresh session; only the first attempt may resume one.
      const conversation = index === 0 ? options.conversation : null;
      stream = createOpencodeStream();
      reportedSessionId = null;
      let output;
      for (let attempt = 0; ; attempt += 1) {
        // The prompt goes over stdin: assignments can exceed the Windows command-line limit.
        output = await runCli({
          binary, args: buildOpencodeArgs({ job, options: { ...options, model, conversation } }),
          // OpenCode takes its project directory from PWD, which a spawned process inherits unchanged.
          prompt, cwd, env: { ...env, ...advisorConfig(env, options.advisorServer), PWD: cwd ?? process.cwd(), AGENT_DELEGATION_WORKER: '1' }, timeoutMs: options.timeoutMs, onProgress, ...handlers,
          onEvent(event) {
            applyOpencodeEvent(stream, event, onProgress);
            // Persist the session id as soon as OpenCode reports it so a later cancel
            // can abort the service session even while this turn is still running.
            const sessionId = stream.result.conversationId;
            if (sessionId && sessionId !== reportedSessionId) {
              reportedSessionId = sessionId;
              if (typeof handlers.onTaskEvent === 'function') handlers.onTaskEvent({ type: 'session.started', data: { conversationId: sessionId } });
            }
          },
        });
        // Several runs starting at once can race OpenCode's server startup. Nothing ran
        // yet, so retrying the same run is safe.
        const startupRace = !stream.started && STARTUP_RACE.test(`${output.stderr ?? ''}\n${stream.failure ?? ''}\n${output.error ?? ''}`);
        if (!startupRace || attempt >= STARTUP_RETRIES) break;
        await new Promise(done => setTimeout(done, (options.startupRetryDelayMs ?? 2000) * (1 + Math.random())));
        Object.assign(stream, createOpencodeStream());
      }
      // A timeout kills only the client; the service session outlives it, so interrupt that too.
      if (RUNNER_TIMEOUT.test(output.error ?? '') && stream.result.conversationId) {
        const outcome = abort();
        if (options.stateRoot && job.id) {
          try { appendTaskEvent(options.stateRoot, job.id, 'task.provider_abort', outcome); } catch {}
        }
      }
      const result = stream.result;
      result.response = stream.text.join('\n');
      // OpenCode emits no terminal event; a clean exit after at least one step without an error event is success.
      if (output.error || stream.failure || output.exitCode !== 0 || !stream.started) {
        result.error = output.error ?? stream.failure ?? (output.stderr.trim() || 'OpenCode exited without running a step');
      } else result.status = 'completed';
      result.model = model ?? null;
      final = { ...result, exitCode: output.exitCode, notice: output.stderr.trim() || null };

      const next = index + 1 < chain.length ? chain[index + 1] : null;
      // Switch only when the model could not run: no step started or a provider availability
      // error, nothing was edited, and the run was neither cancelled nor stopped by our timeout.
      const canFallBack = next !== null
        && result.status !== 'completed'
        && !interrupted
        && output.exitCode !== null
        && !RUNNER_TIMEOUT.test(output.error ?? '')
        && result.changedFiles.length === 0
        && (!stream.started || MODEL_UNAVAILABLE.test(String(result.error ?? '')));
      if (!canFallBack) break;
      failures.push({ model, error: result.error });
      if (typeof handlers.onTaskEvent === 'function') handlers.onTaskEvent({ type: 'task.model_fallback', data: { from: model, to: next, reason: result.error } });
    }
    // Every model in the chain failed: name each one and its error, one per line.
    if (final?.status === 'failed' && failures.length === chain.length - 1 && chain.length > 1) {
      final.error = [...failures, { model: final.model, error: final.error }].map(item => `${item.model}: ${item.error}`).join('\n');
    }
    return final;
  } finally {
    stopControls();
  }
}

export const opencodeExecutor = { id: 'opencode', binary: 'opencode', integrations: ['cli', 'acp'], preflight: opts => cliPreflight('opencode', opts), runTask, collectContext, cancel: terminateProcess };
