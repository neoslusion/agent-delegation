import { acquireRpcSession } from './rpc-pool.mjs';
import { watchTaskControls } from '../task-controls.mjs';
import { acpLaunch } from './acp-launch.mjs';

export const ACP_INITIALIZE = { protocolVersion: 1, clientInfo: { name: 'agent-delegation', version: '0.5.0' }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } };

export async function runAcpProvider(executor, input, context = {}) {
  const launch = acpLaunch(executor, { ...context, binary: input.options?.binary });
  if (!launch.binary || (launch.runtime && launch.runtime.status !== 'ready')) throw new Error(launch.hint);
  return runAcp(input, { ...context, ...launch, executor });
}

const choices = option => Array.isArray(option?.options) ? option.options.flatMap(entry => entry.options ?? [entry]) : [];
const configOption = (options, category, ids) => options.find(option => option.category === category) ?? options.find(option => ids.includes(option.id));

async function selectOption(rpc, sessionId, option, value, label) {
  if (!choices(option).some(choice => choice.value === value)) throw new Error(`ACP ${label} is unavailable: ${value}`);
  const updated = await rpc.request('session/set_config_option', { sessionId, configId: option.id, value });
  return updated?.configOptions;
}

async function runAcp({ job = {}, prompt, options = {}, onProgress = () => {}, onTaskEvent = () => {}, onStderrLine },
  { cwd = process.cwd(), env = process.env, binary, args, modes: permissionModes, executor = 'acp' } = {}) {
  if (options.jsonSchema) throw new Error('ACP has no schema-constrained output; select a structured integration for supervisor roles');
  const result = { status: 'failed', response: '', error: null, conversationId: null, structuredOutput: null, usage: null, changedFiles: [] };
  const writable = job.jobClass !== 'review' && !options.readOnly && options.approveAll === true;
  const writes = new Set();
  let interrupted = false, stopControls = () => {}, rpc = null;
  try {
    rpc = await acquireRpcSession({
      kind: `acp:${executor}`,
      binary,
      args,
      cwd,
      env,
      initMethod: 'initialize',
      initParams: ACP_INITIALIZE,
      timeoutMs: options.timeoutMs,
      onProgress,
      onStderrLine,
      onNotification(method, params) {
        if (method !== 'session/update' || params.sessionId !== result.conversationId) return;
        const update = params.update;
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') result.response += update.content.text;
        if (update?.sessionUpdate === 'tool_call') {
          onProgress({ type: 'tool', name: update.title ?? update.kind ?? 'working' });
          if (['edit', 'delete', 'move'].includes(update.kind)) {
            writes.add(update.toolCallId);
            for (const location of update.locations ?? []) if (location.path) result.changedFiles.push(location.path);
          }
        }
        if (update?.sessionUpdate === 'tool_call_update') {
          if (writes.has(update.toolCallId)) for (const location of update.locations ?? []) if (location.path) result.changedFiles.push(location.path);
          if (update.status === 'failed') onTaskEvent({ type: 'tool.failed', data: { toolCallId: update.toolCallId } });
        }
      },
      onRequest(method, params, id) {
        if (method !== 'session/request_permission') return undefined;
        const allowed = writable && Boolean(result.conversationId) && params.sessionId === result.conversationId && !interrupted;
        const kind = allowed ? 'allow_once' : 'reject_once';
        const option = params.options?.find(option => option.kind === kind);
        onTaskEvent({ type: allowed && option ? 'permission.granted' : 'permission.denied', data: { requestId: String(id), toolCallId: params.toolCall?.toolCallId } });
        return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
      },
    });
    const initialized = rpc.initResult;
    if (initialized.protocolVersion !== 1) throw new Error('ACP runtime did not negotiate protocol version 1');
    const capabilities = initialized.agentCapabilities;
    const resume = capabilities?.sessionCapabilities?.resume ?? initialized.sessionCapabilities?.resume;
    if (options.conversation && !resume && !capabilities?.loadSession) throw new Error('This ACP server does not advertise session resume');
    const method = options.conversation ? (resume ? 'session/resume' : 'session/load') : 'session/new';
    result.conversationId = options.conversation ?? null;
    const session = await rpc.request(method, { cwd, mcpServers: [], ...(options.conversation ? { sessionId: options.conversation } : {}) });
    result.response = '';
    result.changedFiles = [];
    writes.clear();
    result.conversationId = options.conversation ?? session.sessionId;
    if (!result.conversationId) throw new Error('ACP server did not return a session ID');
    let configOptions = session.configOptions ?? [];
    if (options.model) {
      const config = configOption(configOptions, 'model', ['model']);
      if (config) configOptions = await selectOption(rpc, result.conversationId, config, options.model, 'model') ?? configOptions;
      else if (session.models?.availableModels?.some(model => model.modelId === options.model)) {
        await rpc.request('session/set_model', { sessionId: result.conversationId, modelId: options.model });
      } else throw new Error(`ACP model is unavailable: ${options.model}`);
    }
    if (options.effort) {
      const effort = configOption(configOptions, 'thought_level', ['reasoning_effort', 'effort', 'variant']);
      configOptions = await selectOption(rpc, result.conversationId, effort, options.effort, 'effort') ?? configOptions;
    }
    const mode = permissionModes[writable ? 'write' : 'read'];
    const config = configOption(configOptions, 'mode', ['mode']);
    if (choices(config).some(entry => entry.value === mode)) {
      await selectOption(rpc, result.conversationId, config, mode, 'permission mode');
    } else {
      if (!session.modes?.availableModes?.some(entry => entry.id === mode)) throw new Error(`ACP server does not advertise required ${mode} permission mode`);
      await rpc.request('session/set_mode', { sessionId: result.conversationId, modeId: mode });
    }
    onTaskEvent({ type: 'session.started', data: { conversationId: result.conversationId, integration: 'acp', pooled: rpc.reused === true } });
    const promptRequest = rpc.request('session/prompt', { sessionId: result.conversationId, prompt: [{ type: 'text', text: prompt }] });
    stopControls = watchTaskControls(options.stateRoot, job.id, {
      interrupt: async () => { interrupted = true; rpc.notify('session/cancel', { sessionId: result.conversationId }); },
    }, onTaskEvent);
    const finished = await promptRequest;
    result.status = interrupted || finished.stopReason === 'cancelled' ? 'cancelled' : finished.stopReason === 'end_turn' ? 'completed' : 'failed';
    if (result.status === 'failed') result.error = `ACP prompt stopped: ${finished.stopReason}`;
  } catch (error) { result.error = error.message; }
  finally {
    stopControls();
    if (rpc) {
      if (result.status === 'completed' && !interrupted) await rpc.release();
      else rpc.close();
    }
  }
  return { ...result, changedFiles: [...new Set(result.changedFiles)], exitCode: result.status === 'completed' ? 0 : 1 };
}
