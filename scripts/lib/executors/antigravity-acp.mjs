import { runAcpProvider } from './acp.mjs';

export async function runAntigravityAcp(input, context = {}) {
  const binary = input.options?.binary ?? context.env?.AGY_ACP_BINARY ?? (context.env ? undefined : process.env.AGY_ACP_BINARY);
  if (!binary) throw new Error('ACP integration requires AGY_ACP_BINARY pointing to the separately installed Google Antigravity ACP server');
  return runAcpProvider('agy', { ...input, options: { ...input.options, binary } }, context);
}
