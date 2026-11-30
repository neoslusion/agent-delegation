import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runMain } from '../scripts/agent-runner.mjs';
import { loadDelegationConfig, userConfigPath } from '../scripts/lib/delegation-config.mjs';

const CATALOGS = {
  opencode: [{ id: 'opencode/hy4-flash-free', name: 'hy4', efforts: [] }, { id: 'opencode/glm-5.3-flash-free', name: 'glm', efforts: [] }],
  codex: [{ id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', efforts: ['low', 'medium', 'high'] }],
  claude: [{ id: 'sonnet', name: 'Sonnet', efforts: ['low', 'high'] }],
};

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'models-project-'));
  const data = mkdtempSync(join(tmpdir(), 'models-data-'));
  // Every provider "exists" (Node itself) so the fake catalog probes run regardless of what is installed.
  const env = { ...process.env, AGENT_DELEGATION_DATA: data, OPENCODE_BINARY: process.execPath, CODEX_BINARY: process.execPath, CLAUDE_BINARY: process.execPath, AGY_BINARY: process.execPath };
  const probed = [];
  const providerProbes = Object.fromEntries(['opencode', 'codex', 'claude', 'agy'].map(executor => [executor, async () => {
    probed.push(executor);
    return CATALOGS[executor] ? { protocolVerified: true, models: CATALOGS[executor] } : { protocolVerified: false, models: null, hint: 'no catalog' };
  }]));
  return { cwd, env, providerProbes, probed };
}

async function models(c, args) {
  let output = '', error = '';
  const code = await runMain(['models', ...args], { cwd: c.cwd, env: c.env, providerProbes: c.providerProbes, out: { write: text => { output += text; } }, err: { write: text => { error += text; } } });
  return { code, output, error, json: () => JSON.parse(output) };
}

test('models refreshes every provider catalog and lists configured roles', async () => {
  const c = fixture();
  const list = await models(c, ['--json']);
  assert.equal(list.code, 0, list.error);
  assert.deepEqual(c.probed.sort(), ['agy', 'claude', 'codex', 'opencode']);
  const catalogs = Object.fromEntries(list.json().catalogs.map(item => [item.executor, item.models?.length ?? null]));
  assert.deepEqual(catalogs, { opencode: 2, codex: 1, claude: 1, agy: null });
  assert.deepEqual(list.json().roles, {});
  assert.match((await models(c, [])).output, /opencode\/glm-5\.3-flash-free/);
});

test('models set writes the per-user configuration that projects without their own file use', async () => {
  const c = fixture();
  assert.equal((await models(c, ['set', 'writer', '--executor', 'opencode', '--model', 'opencode/hy4-flash-free', '--json'])).code, 0);
  assert.equal((await models(c, ['set', 'writer-alt', '--executor', 'opencode', '--model', 'opencode/glm-5.3-flash-free', '--json'])).code, 0);
  const reviewer = await models(c, ['set', 'reviewer', '--executor', 'codex', '--model', 'gpt-5.6-luna', '--effort', 'medium', '--purpose', 'reviewer', '--json']);
  assert.equal(reviewer.code, 0, reviewer.error);
  assert.equal(reviewer.json().checks.reviewer.modelListed, true);
  const fallback = await models(c, ['set', 'writer', '--fallback', 'writer-alt', '--no-probe', '--json']);
  assert.equal(fallback.code, 0, fallback.error);
  assert.equal(fallback.json().roles.writer.model, 'opencode/hy4-flash-free', 'a partial set keeps the other fields');
  const full = await models(c, ['set', 'reviewer', '--startup', 'full', '--no-probe', '--json']);
  assert.equal(full.json().roles.reviewer.startup, 'full');
  assert.equal((await models(c, ['set', 'reviewer', '--startup', 'huge', '--no-probe'])).code, 1);
  assert.equal((await models(c, ['set', 'reviewer', '--startup', 'lean', '--no-probe'])).code, 0);

  const loaded = loadDelegationConfig(c.cwd, undefined, c.env);
  assert.equal(loaded.configPath, userConfigPath(c.env));
  assert.equal(loaded.roles.writer.fallback, 'writer-alt');
  assert.equal(loaded.roles.reviewer.effort, 'medium');
  writeFileSync(join(c.cwd, '.agent-delegation.json'), JSON.stringify({ roles: { solo: { executor: 'claude' } } }));
  assert.deepEqual(Object.keys(loadDelegationConfig(c.cwd, undefined, c.env).roles), ['solo'], 'a project file wins');
  assert.match((await models(c, ['--no-probe'])).output, /Project override in effect/);
});

test('any model can be assigned: an unlisted ID is saved and flagged, not refused', async () => {
  const c = fixture();
  const set = await models(c, ['set', 'planner', '--executor', 'codex', '--model', 'gpt-7-preview', '--effort', 'ultra', '--json']);
  assert.equal(set.code, 0, set.error);
  assert.equal(set.json().roles.planner.model, 'gpt-7-preview');
  assert.equal(set.json().checks.planner.modelListed, false);
  assert.match(set.json().warning, /not in the codex catalog; saved anyway/);
  assert.match((await models(c, [])).output, /planner: codex gpt-7-preview #ultra \[not in catalog\]/);
});

test('changing a role executor drops the old provider model; invalid changes leave the file untouched', async () => {
  const c = fixture();
  await models(c, ['set', 'writer', '--executor', 'opencode', '--model', 'opencode/hy4-flash-free', '--no-probe']);
  const moved = await models(c, ['set', 'writer', '--executor', 'claude', '--no-probe', '--json']);
  assert.deepEqual(moved.json().roles.writer, { executor: 'claude' });
  const before = readFileSync(userConfigPath(c.env), 'utf8');
  const bad = await models(c, ['set', 'writer', '--fallback', 'nobody', '--no-probe']);
  assert.equal(bad.code, 1); assert.match(bad.error, /fallback must name another configured role/);
  assert.equal(readFileSync(userConfigPath(c.env), 'utf8'), before);
  assert.equal((await models(c, ['set', 'native', '--executor', 'opencode', '--transport', 'native', '--no-probe'])).code, 1);
  assert.equal(readFileSync(userConfigPath(c.env), 'utf8'), before);
});

test('models unset refuses roles that others reference, and --no-probe skips provider probes', async () => {
  const c = fixture();
  await models(c, ['set', 'alt', '--executor', 'opencode', '--no-probe']);
  await models(c, ['set', 'writer', '--executor', 'opencode', '--fallback', 'alt', '--no-probe']);
  assert.deepEqual(c.probed, []);
  const refused = await models(c, ['unset', 'alt']);
  assert.equal(refused.code, 1); assert.match(refused.error, /referenced by writer/);
  assert.equal((await models(c, ['unset', 'writer'])).code, 0);
  assert.equal((await models(c, ['unset', 'alt'])).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(userConfigPath(c.env), 'utf8')).roles, {});
  assert.equal((await models({ ...c, env: { ...c.env, AGENT_DELEGATION_WORKER: '1' } }, ['set', 'x', '--executor', 'opencode'])).code, 1);
  assert.ok(existsSync(userConfigPath(c.env)));
});

test('models set --clear-fallback drops only the fallback and keeps the other fields', async () => {
  const c = fixture();
  await models(c, ['set', 'alt', '--executor', 'opencode', '--no-probe']);
  await models(c, ['set', 'writer', '--executor', 'opencode', '--model', 'opencode/hy4-flash-free', '--effort', 'low', '--fallback', 'alt', '--no-probe']);
  const cleared = await models(c, ['set', 'writer', '--clear-fallback', '--no-probe', '--json']);
  assert.equal(cleared.code, 0, cleared.error);
  assert.equal(cleared.json().roles.writer.fallback, undefined);
  assert.equal(cleared.json().roles.writer.model, 'opencode/hy4-flash-free');
  assert.equal(cleared.json().roles.writer.effort, 'low');
  assert.equal(loadDelegationConfig(c.cwd, undefined, c.env).roles.writer.fallback, undefined);
  // A false bool leaves the fallback untouched; the flag is a real bool, not just a presence marker.
  await models(c, ['set', 'writer', '--fallback', 'alt', '--no-probe']);
  const kept = await models(c, ['set', 'writer', '--clear-fallback=false', '--no-probe', '--json']);
  assert.equal(kept.code, 0, kept.error);
  assert.equal(kept.json().roles.writer.fallback, 'alt');
});

test('models set --models saves an ordered chain, shows it, and --model clears it', async () => {
  const c = fixture();
  const first = await models(c, ['set', 'writer', '--executor', 'opencode', '--model', 'opencode/glm-5.3-flash-free', '--no-probe', '--json']);
  assert.equal(first.code, 0, first.error);
  const chain = await models(c, ['set', 'writer', '--models', 'opencode/hy4-flash-free,opencode/glm-5.3-flash-free', '--no-probe', '--json']);
  assert.equal(chain.code, 0, chain.error);
  assert.deepEqual(chain.json().roles.writer.models, ['opencode/hy4-flash-free', 'opencode/glm-5.3-flash-free']);
  assert.equal(chain.json().roles.writer.model, undefined, '--models clears the single model');
  const list = await models(c, ['--no-probe']);
  assert.match(list.output, /writer: opencode opencode\/hy4-flash-free -> opencode\/glm-5\.3-flash-free/);
  const single = await models(c, ['set', 'writer', '--model', 'opencode/hy4-flash-free', '--no-probe', '--json']);
  assert.equal(single.code, 0, single.error);
  assert.equal(single.json().roles.writer.models, undefined, '--model clears the chain');
  assert.equal(single.json().roles.writer.model, 'opencode/hy4-flash-free');
  const both = await models(c, ['set', 'writer', '--model', 'opencode/hy4-flash-free', '--models', 'opencode/glm-5.3-flash-free', '--no-probe']);
  assert.equal(both.code, 1);
  assert.match(both.error, /use model or models, not both/);
  const codex = await models(c, ['set', 'reviewer', '--executor', 'codex', '--models', 'gpt-5.6-luna', '--no-probe']);
  assert.equal(codex.code, 1);
  assert.match(codex.error, /opencode executor/);
});
