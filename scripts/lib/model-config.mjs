import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs, rejectUnsupported } from './args.mjs';
import { loadDelegationConfig, userConfigPath } from './delegation-config.mjs';
import { providerReadiness } from './provider-readiness.mjs';

const EXECUTORS = ['opencode', 'codex', 'claude', 'agy'];
export const ROLE_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

// `--models a,b,c` (or an MCP array) is one ordered availability chain.
function modelsList(value) {
  return Array.isArray(value) ? value : String(value).split(',').map(model => model.trim());
}

// Pure role edit: the same checks and field drops used by `models set/unset`.
// Returns a new config; validation errors are thrown for the caller to show.
// `change.unset` (or `change.action === 'unset'`) deletes a role; other keys mirror the CLI flags,
// with clearModel/clearEffort/clearFallback removing a field.
export function applyRoleChange(config, roleName, change = {}) {
  const unset = change.unset === true || change.action === 'unset';
  const action = unset ? 'unset' : 'set';
  if (!roleName || !ROLE_NAME.test(roleName)) throw new Error(`models ${action} requires a role name (lowercase letters, digits, - or _)`);
  if (!unset && change.model !== undefined && change.models !== undefined) throw new Error('use model or models, not both');
  const roles = { ...config.roles };
  if (unset) {
    if (!roles[roleName]) throw new Error(`Role ${roleName} is not configured`);
    const dependents = Object.entries(roles).filter(([name, role]) => name !== roleName && (role.fallback === roleName || role.advisorRole === roleName)).map(([name]) => name);
    if (dependents.length) throw new Error(`Role ${roleName} is referenced by ${dependents.join(', ')}; change those first`);
    delete roles[roleName];
  } else {
    const previous = roles[roleName] ?? {};
    const executor = change.executor ?? previous.executor;
    if (!executor) throw new Error('models set requires --executor for a new role');
    // A model belongs to its provider: switching executor drops the old model unless a new one is given.
    const next = { ...previous, executor };
    if (change.executor && change.executor !== previous.executor) { delete next.model; delete next.models; delete next.effort; }
    for (const key of ['model', 'effort', 'transport', 'purpose', 'fallback', 'startup']) if (change[key] !== undefined) next[key] = change[key];
    if (change.clearModel) { delete next.model; delete next.models; }
    // Setting one form clears the other: `--models` drops `model`, `--model` drops the chain.
    if (change.models !== undefined) { next.models = modelsList(change.models); delete next.model; }
    if (change.model !== undefined) delete next.models;
    if (change.clearEffort) delete next.effort;
    if (change.clearFallback) delete next.fallback;
    roles[roleName] = next;
  }
  return { ...config, roles };
}

// Catalog probes for every installed executor, run in parallel: this is the refresh step of
// /agent-delegation:models. A missing or failing provider is reported, never fatal.
export async function refreshCatalogs({ cwd, env, timeoutMs, probes } = {}) {
  const reports = await Promise.all(EXECUTORS.map(executor => providerReadiness(executor, 'cli', { cwd, env, probe: true, timeoutMs, probes })));
  return reports.map(report => ({
    executor: report.executor, available: report.available, protocolVerified: report.protocolVerified,
    authMode: report.authMode ?? null, version: report.version ?? null, error: report.error ?? null, hint: report.hint ?? null,
    policy: report.policy ?? null, models: report.models ?? null,
  }));
}

function readUserConfig(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

// Validate by loading the candidate through the normal loader, then replace atomically, so a
// rejected change leaves the previous configuration untouched.
function writeUserConfig(path, config, cwd, env) {
  mkdirSync(dirname(path), { recursive: true });
  const candidate = `${path}.${process.pid}.tmp`;
  writeFileSync(candidate, JSON.stringify(config, null, 2) + '\n');
  try { loadDelegationConfig(cwd, candidate, env); }
  catch (error) { rmSync(candidate, { force: true }); throw error; }
  renameSync(candidate, path);
}

function listed(catalogs, role) {
  const catalog = catalogs?.find(item => item.executor === (role.executor ?? 'opencode'));
  const primary = role.model ?? role.models?.[0];
  if (!primary || !catalog?.models) return null;
  const model = catalog.models.find(item => item.id === primary);
  return { modelListed: Boolean(model), effortListed: role.effort && model?.efforts?.length ? model.efforts.includes(role.effort) : null };
}

function modelLabel(role) {
  if (role.models?.length) return role.models.join(' -> ');
  return role.model ?? null;
}

function render(result) {
  const lines = [`Configuration: ${result.userConfigPath}${result.projectConfig ? `\nProject override in effect: ${result.projectConfig} (it wins over the user configuration here)` : ''}`];
  if (result.catalogs) {
    lines.push('', 'Providers:');
    for (const c of result.catalogs) {
      lines.push(`  ${c.executor}: ${c.available ? 'installed' : 'missing'}${c.authMode ? `, auth ${c.authMode}` : ''}${c.models ? `, ${c.models.length} models` : ''}${c.error ? ` — ${c.error}` : ''}${c.policy ? ' [policy warning]' : ''}`);
      for (const m of c.models ?? []) lines.push(`    ${m.id}${m.efforts?.length ? `  (effort: ${m.efforts.join(', ')})` : ''}`);
    }
  }
  lines.push('', 'Roles:');
  const roles = Object.entries(result.roles);
  if (!roles.length) lines.push('  (none configured; the default executor is used)');
  for (const [name, role] of roles) {
    const check = result.checks?.[name];
    const label = modelLabel(role);
    lines.push(`  ${name}: ${role.executor ?? 'opencode'}${label ? ` ${label}` : ' (provider default model)'}${role.effort ? ` #${role.effort}` : ''}`
      + `${role.transport ? ` transport=${role.transport}` : ''}${role.startup ? ` startup=${role.startup}` : ''}${role.purpose ? ` purpose=${role.purpose}` : ''}${role.fallback ? ` fallback=${role.fallback}` : ''}`
      + `${check?.modelListed === false ? ' [not in catalog]' : ''}${check?.effortListed === false ? ' [effort not in catalog]' : ''}`);
  }
  if (result.warning) lines.push('', `Warning: ${result.warning}`);
  return lines.join('\n') + '\n';
}

export async function runModels(argv, context = {}) {
  const out = context.out ?? process.stdout, err = context.err ?? process.stderr, env = context.env ?? process.env;
  try {
    if (env.AGENT_DELEGATION_WORKER === '1') throw new Error('A delegated worker cannot change model configuration');
    const { opts, positionals } = parseArgs(argv, { extraBool: ['probe', 'clear-model', 'clear-effort', 'clear-fallback'], extraValue: ['transport', 'purpose', 'fallback', 'startup', 'models'] });
    const [action = 'list', roleName, ...extra] = positionals;
    if (!['list', 'set', 'unset'].includes(action)) throw new Error('usage: models [list] | models set ROLE --executor E [--model M | --models M1,M2,...] [--effort E] [--transport auto|native|cli] [--purpose P] [--fallback ROLE | --clear-fallback] [--startup lean|full] | models unset ROLE');
    if (extra.length) throw new Error(`Unexpected arguments: ${extra.join(' ')}`);
    const allowed = { list: ['cwd', 'json', 'probe', 'timeout-ms'],
      set: ['cwd', 'json', 'probe', 'timeout-ms', 'executor', 'model', 'models', 'effort', 'transport', 'purpose', 'fallback', 'startup', 'clear-model', 'clear-effort', 'clear-fallback'],
      unset: ['cwd', 'json'] }[action];
    rejectUnsupported(opts, allowed, `models ${action}`);
    const cwd = resolve(context.cwd ?? process.cwd(), opts.cwd ?? '.');
    const path = userConfigPath(env);
    const timeoutMs = opts['timeout-ms'] === undefined ? 60000 : Number(opts['timeout-ms']);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error('--timeout-ms must be an integer from 1 to 120000');
    let config = readUserConfig(path);
    let warning = null;

    if (action !== 'list') {
      config = applyRoleChange(config, roleName, { ...opts, action, clearModel: opts['clear-model'], clearEffort: opts['clear-effort'], clearFallback: opts['clear-fallback'] });
      writeUserConfig(path, config, cwd, env);
    }

    const probe = action !== 'unset' && opts.probe !== false;
    const catalogs = probe ? await refreshCatalogs({ cwd, env, timeoutMs, probes: context.providerProbes }) : null;
    const roles = config.roles ?? {};
    const checks = Object.fromEntries(Object.entries(roles).map(([name, role]) => [name, listed(catalogs, role)]));
    // Any model may be assigned: catalogs lag new releases. An unlisted choice is saved and flagged, not refused.
    if (action === 'set' && checks[roleName]?.modelListed === false) warning = `${modelLabel(roles[roleName])} is not in the ${roles[roleName].executor} catalog; saved anyway. Confirm the ID before relying on it.`;
    const projectFile = resolve(cwd, '.agent-delegation.json');
    const result = { action, role: action === 'list' ? null : roleName, userConfigPath: path, projectConfig: existsSync(projectFile) ? projectFile : null, roles, checks, catalogs, warning };
    out.write(opts.json ? JSON.stringify(result) + '\n' : render(result));
    return 0;
  } catch (error) { err.write(`error: ${error.message}\n`); return 1; }
}
