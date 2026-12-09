import { agyExecutor } from './agy.mjs';
import { codexExecutor } from './codex.mjs';
import { claudeExecutor } from './claude.mjs';
import { opencodeExecutor } from './opencode.mjs';
import { executorCapabilities, requireCapabilities } from './capabilities.mjs';
import { acpAvailability } from '../provider-readiness.mjs';

const REGISTRY = { agy: agyExecutor, codex: codexExecutor, claude: claudeExecutor, opencode: opencodeExecutor };
// Lazy-load rich transport adapters on demand so fast CLI commands never parse
// unused RPC / SDK modules at startup.
const RICH_LOADERS = {
  'app-server': () => import('./codex-app-server.mjs').then(m => m.runCodexAppServer),
  'agent-sdk': () => import('./claude-agent-sdk.mjs').then(m => m.runClaudeAgentSdk),
  acp: () => import('./acp.mjs').then(m => m.runAcpProvider),
};

function acpPreflight(id, options) {
  const report = acpAvailability(id, options);
  return {
    ready: report.available,
    binary: report.available,
    auth: null,
    runtime: report.runtime,
    hint: report.hint,
  };
}

export function get(id, integration = 'cli') {
  const executor = Object.hasOwn(REGISTRY, id) ? REGISTRY[id] : null;
  if (!executor) {
    throw new Error(`unknown executor "${id}" (known: ${Object.keys(REGISTRY).join(', ')})`);
  }
  // Return a per-call view instead of mutating the registered singleton: the same
  // process can route different integrations, and a shared object leaks state.
  const capabilities = executorCapabilities(id, integration);
  if (!executor.integrations.includes(integration)) {
    throw new Error(`${id} does not support integration ${integration} (supported: ${executor.integrations.join(', ')})`);
  }
  if (integration === 'cli') return { ...executor, capabilities };
  return {
    ...executor,
    capabilities,
    preflight: integration === 'acp' ? options => acpPreflight(id, options) : executor.preflight,
    runTask: async (input, context) => {
      requireCapabilities(id, { ...input.options, integration });
      const runner = await RICH_LOADERS[integration]();
      return integration === 'acp' ? runner(id, input, context) : runner(input, context);
    },
  };
}

export function list() {
  return Object.values(REGISTRY).map(executor => ({ id: executor.id, binary: executor.binary, integrations: [...executor.integrations] }));
}
