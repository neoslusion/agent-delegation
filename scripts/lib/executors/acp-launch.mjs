import { findAntigravityRuntime } from '../antigravity-runtime.mjs';

const profiles = {
  agy: { envKey: 'AGY_ACP_BINARY', modes: { read: 'plan', write: 'yolo' } },
  opencode: { envKey: 'OPENCODE_BINARY', binary: 'opencode', modes: { read: 'plan', write: 'build' } },
  codex: { envKey: 'CODEX_ACP_BINARY', binary: 'codex-acp', modes: { read: 'read-only', write: 'workspace-write' } },
  claude: { envKey: 'CLAUDE_ACP_BINARY', binary: 'claude-agent-acp', modes: { read: 'plan', write: 'default' } },
};

export function acpLaunch(executor, { cwd, env = process.env, binary } = {}) {
  const profile = profiles[executor];
  const runtime = executor === 'agy' && !binary ? findAntigravityRuntime({ cwd, env }) : null;
  const args = executor === 'opencode' ? ['acp'] : executor === 'agy' && process.platform === 'linux' ? ['--uid='] : [];
  const hint = executor === 'agy'
    ? 'Install the dedicated Antigravity runtime with acp-setup --install or set AGY_ACP_BINARY.'
    : `Set ${profile.envKey} to a native executable or an absolute Node entry point (.js/.mjs/.cjs).`;
  return { binary: binary ?? (runtime ? runtime.binary : env[profile.envKey] ?? profile.binary), args, modes: profile.modes, runtime, hint };
}
