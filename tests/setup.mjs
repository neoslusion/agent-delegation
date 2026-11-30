import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Fixtures commit to throwaway repositories. A developer's global commit.gpgsign would make every such
// commit wait on a passphrase prompt, so disable it for this process and the test files it spawns.
process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = 'commit.gpgsign';
process.env.GIT_CONFIG_VALUE_0 = 'false';

// Task state and the per-user role configuration live under the data root. Drop data roots inherited
// from the shell (the plugin's SessionStart hook exports the real one) and default to a throwaway
// directory through the lowest-precedence variable, so tests that choose their own root still win and
// no test reads or writes the developer's state or configuration.
for (const name of ['AGENT_DELEGATION_DATA', 'CLAUDE_PLUGIN_DATA']) delete process.env[name];
process.env.PLUGIN_DATA = mkdtempSync(join(tmpdir(), 'agent-delegation-test-data-'));

// Inside a host session the plugin's hook exports the parent session ID (and a worker flag inside
// workers). Tests choose their own session, so drop everything taskSession() would inherit.
for (const name of ['AGENT_SESSION_ID', 'CODEX_THREAD_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'AGY_SESSION_ID', 'SESSION_ID', 'AGENT_DELEGATION_WORKER']) delete process.env[name];
