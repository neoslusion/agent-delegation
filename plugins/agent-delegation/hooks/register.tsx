import { atom, read, update } from 'claude-code';
import type { EngineInterface, On, RenderInput } from 'claude-code';
import type {
  DelegationCatalog,
  DelegationModelsResult,
  DelegationRole,
  ModelDraft,
  ModelsFormState,
} from '../types';

const PROVIDERS = ['opencode', 'codex', 'claude', 'agy'] as const;
const ROLE_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

const blankForm = (): ModelsFormState => ({
  editing: false,
  dataRoot: '',
  dataError: '',
  catalogs: [],
  catalogError: '',
  catalogsLoading: false,
  configPath: '',
  projectConfig: null,
  warning: '',
  roles: {},
  draft: {},
  openRole: '',
  scope: 'all',
  filter: '',
  customMode: false,
  customId: '',
  newRoleMode: false,
  newRoleName: '',
  status: '',
});

const modelsForm = atom({ plugin: 'agent-delegation', key: 'modelsForm' } as const, blankForm());

// The band's requestId is on the ui.render input `e`. A render hook may not write
// state, so keep it in this module for command.run's $.ui.focus calls.
let bandRequestId = '';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const joinPath = (base: string, name: string): string => `${base.replace(/\/+$/, '')}/${name}`;

// Keep every drawn line short enough for the band's bodyColumns.
const short = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;

// Hooks modules do not get CLAUDE_PLUGIN_DATA in their own process, so resolve the
// data root here and hand it to every child explicitly. The runner prefers
// AGENT_DELEGATION_DATA, which is exactly the root the plugin's MCP server uses.
async function resolveDataRoot($: EngineInterface): Promise<{ root: string; error: string }> {
  const injected = await $.env.get('CLAUDE_PLUGIN_DATA');
  if (injected) return { root: injected, error: '' };

  const configured = await $.env.get('CLAUDE_CONFIG_DIR');
  const profile = await $.env.get('USERPROFILE');
  const home = profile || await $.env.get('HOME');
  if (!configured && !home) {
    return { root: '', error: 'CLAUDE_CONFIG_DIR, USERPROFILE and HOME are all unset; cannot locate the plugin data directory' };
  }
  const base = joinPath(configured || joinPath(home ?? '', '.claude'), 'plugins/data');
  const prefix = `${$.plugin.name}-`;
  let names: readonly string[] = [];
  try {
    names = (await $.fs.list(base)).map(entry => entry.name);
  } catch {
    names = [];
  }
  const matches = names.filter(name => name.startsWith(prefix));
  if (matches.length === 1) return { root: joinPath(base, matches[0] ?? ''), error: '' };
  const found = matches.length ? matches.join(', ') : 'none';
  return {
    root: '',
    error: `Cannot pick a delegation data directory in ${base}: found ${found}. Set CLAUDE_PLUGIN_DATA or keep exactly one ${prefix}* directory.`,
  };
}

async function runner($: EngineInterface, dataRoot: string, args: readonly string[], timeoutMs = 90000) {
  const script = `${$.plugin.root.replace(/\\/g, '/')}/scripts/agent-runner.mjs`;
  return $.process.run(['node', script, ...args], {
    timeoutMs,
    env: { AGENT_DELEGATION_DATA: dataRoot },
  });
}

function parse(stdout: string): DelegationModelsResult {
  const text = stdout.trim();
  if (!text) throw new Error('the runner returned no JSON');
  return JSON.parse(text) as DelegationModelsResult;
}

const copyRoles = (roles: Record<string, DelegationRole> = {}): Record<string, DelegationRole> =>
  Object.fromEntries(Object.entries(roles).map(([name, role]) => [name, { ...role }]));

// Only the fields the form can change count as a draft edit.
const sameRole = (a: DelegationRole | undefined, b: DelegationRole | undefined): boolean => {
  const left = a ?? {};
  const right = b ?? {};
  return (left.executor ?? '') === (right.executor ?? '')
    && (left.model ?? '') === (right.model ?? '')
    && (left.effort ?? '') === (right.effort ?? '')
    && (left.fallback ?? '') === (right.fallback ?? '');
};

// A draft edit is anything Save would act on: a changed role or a deleted one.
const hasChanges = (state: ModelsFormState): boolean =>
  Object.entries(state.draft).some(([name, role]) => !sameRole(state.roles[name], role))
  || Object.keys(state.roles).some(name => !(name in state.draft));

const pad = (text: string, width: number): string => text + ' '.repeat(Math.max(0, width - text.length));

// The table's Thinking column uses short forms so it never crowds the model id.
const shortEffort = (effort: string): string => effort === 'medium' ? 'med' : effort;
const effortText = (efforts: readonly string[]): string =>
  efforts.length ? efforts.map(shortEffort).join('/') : 'no effort';

type ModelEntry = { executor: string; id: string; efforts: string[] };

type View = { names: string[]; upMore: number; downMore: number };

// Keep the selected role in a short window, with ↑/↓ lines for the hidden ones.
function windowNames(all: readonly string[], selected: string, limit: number): View {
  if (all.length <= limit) return { names: [...all], upMore: 0, downMore: 0 };
  const center = Math.max(0, all.indexOf(selected));
  const from = Math.max(0, Math.min(center - Math.floor((limit - 1) / 2), all.length - limit));
  const to = from + limit;
  return { names: all.slice(from, to), upMore: from, downMore: all.length - to };
}

type Budget = View & { blanks: number; tabs: boolean; listRows: number };

/**
 * Fit the sidebar/body inside maxRows. Spare rows are dropped in the required
 * order: blank separators, the provider tabs, list rows (never below 3), then
 * sidebar roles. The summary and the footer are never candidates.
 */
function planLayout(input: {
  maxRows: number;
  allNames: readonly string[];
  selected: string;
  listTotal: number;
  sidebarTail: number;
}): Budget {
  // border top/bottom, title, footer, footer separator.
  const outer = 5;
  // summary, tabs, search, list, thinking, fallback.
  let blanks = 5;
  let tabs = true;
  let listRows = Math.min(12, Math.max(3, input.listTotal));
  let roleLimit = input.allNames.length;
  let view = windowNames(input.allNames, input.selected, roleLimit);
  const bodyRows = () => (tabs ? 6 : 5) + listRows + blanks;
  // The sidebar's own single border adds its top and bottom rows.
  const sideRows = () =>
    view.names.length + (view.upMore ? 1 : 0) + (view.downMore ? 1 : 0) + input.sidebarTail + 2;
  while (outer + Math.max(sideRows(), bodyRows()) > input.maxRows) {
    if (blanks > 0) { blanks -= 1; continue; }
    if (tabs) { tabs = false; continue; }
    if (listRows > 3) { listRows -= 1; continue; }
    if (roleLimit > 1) {
      roleLimit -= 1;
      view = windowNames(input.allNames, input.selected, roleLimit);
      continue;
    }
    break;
  }
  return { blanks, tabs, listRows, ...view };
}

// Every available provider's catalog contributes one flat list. A provider that
// is missing, or that has no models, contributes nothing.
function mergeCatalogs(catalogs: readonly DelegationCatalog[]): ModelEntry[] {
  const out: ModelEntry[] = [];
  const seen = new Set<string>();
  for (const cat of catalogs) {
    if (!cat.available || !cat.models) continue;
    for (const model of cat.models) {
      const key = `${cat.executor}\u0000${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ executor: cat.executor, id: model.id, efforts: model.efforts ?? [] });
    }
  }
  return out;
}

// The current model first, the rest of its provider next, then the other
// providers in the order opencode, codex, claude, agy.
function orderEntries(entries: readonly ModelEntry[], role: DelegationRole | undefined): ModelEntry[] {
  const currentId = role?.model;
  const currentExec = role?.executor ?? 'opencode';
  const bucket = (entry: ModelEntry): number => {
    if (currentId && entry.id === currentId && entry.executor === currentExec) return 0;
    if (entry.executor === currentExec) return 1;
    const at = PROVIDERS.indexOf(entry.executor as (typeof PROVIDERS)[number]);
    return 2 + (at < 0 ? PROVIDERS.length : at);
  };
  return entries
    .map((entry, index) => ({ entry, index, bucket: bucket(entry) }))
    .sort((a, b) => a.bucket - b.bucket || a.index - b.index)
    .map(row => row.entry);
}

function isCurrentModel(entry: ModelEntry, role: DelegationRole | undefined): boolean {
  return !!role && entry.id === role.model && entry.executor === (role.executor ?? 'opencode');
}

// ---- draft-only edits: none of these touch a runner ------------------------

async function selectRole($: EngineInterface, name: string): Promise<void> {
  await update($, modelsForm, state => ({
    ...state,
    openRole: name,
    filter: '',
    customMode: false,
    customId: '',
    newRoleMode: false,
  }));
}

async function setScope($: EngineInterface, scope: string): Promise<void> {
  await update($, modelsForm, state => ({ ...state, scope }));
}

async function selectModel($: EngineInterface, entry: ModelEntry): Promise<void> {
  await update($, modelsForm, state => {
    if (!state.openRole) return state;
    const role: ModelDraft = { ...(state.draft[state.openRole] ?? {}), executor: entry.executor, model: entry.id };
    if (!entry.efforts.length || (role.effort && !entry.efforts.includes(role.effort))) delete role.effort;
    return { ...state, draft: { ...state.draft, [state.openRole]: role } };
  });
}

async function setEffort($: EngineInterface, effort: string | undefined): Promise<void> {
  await update($, modelsForm, state => {
    if (!state.openRole) return state;
    const role: ModelDraft = { ...(state.draft[state.openRole] ?? {}) };
    if (effort) role.effort = effort; else delete role.effort;
    return { ...state, draft: { ...state.draft, [state.openRole]: role } };
  });
}

async function setFallback($: EngineInterface, fallback: string | undefined): Promise<void> {
  await update($, modelsForm, state => {
    if (!state.openRole) return state;
    const role: ModelDraft = { ...(state.draft[state.openRole] ?? {}) };
    if (fallback) role.fallback = fallback; else delete role.fallback;
    return { ...state, draft: { ...state.draft, [state.openRole]: role } };
  });
}

async function chooseCustomProvider($: EngineInterface, executor: string): Promise<void> {
  await update($, modelsForm, state => {
    if (!state.openRole) return state;
    const role: ModelDraft = { ...(state.draft[state.openRole] ?? {}), executor, model: state.customId.trim() };
    delete role.effort;
    return { ...state, draft: { ...state.draft, [state.openRole]: role }, customMode: false };
  });
}

async function addNewRole($: EngineInterface, value: string): Promise<void> {
  const name = value.trim();
  await update($, modelsForm, state => {
    if (!ROLE_NAME.test(name)) return { ...state, status: `Invalid role name: ${name || '(empty)'} (needs [a-z][a-z0-9_-]{0,63})` };
    if (name in state.draft) return { ...state, status: `Role ${name} already exists.`, newRoleName: '' };
    return {
      ...state,
      draft: { ...state.draft, [name]: {} },
      openRole: name,
      newRoleMode: false,
      newRoleName: '',
      filter: '',
      status: `Added ${name} (Save to apply).`,
    };
  });
}

async function deleteEditingRole($: EngineInterface): Promise<void> {
  await update($, modelsForm, state => {
    if (!state.openRole) return { ...state, status: 'Open a role to delete it.' };
    const name = state.openRole;
    const draft = { ...state.draft };
    delete draft[name];
    return { ...state, draft, openRole: '', status: `Removed ${name} from the draft (Save to apply).` };
  });
}

async function cancel($: EngineInterface): Promise<void> {
  await update($, modelsForm, state => ({
    ...blankForm(),
    // Keep the session's cached catalogs and resolved root; discard only the form.
    dataRoot: state.dataRoot,
    dataError: state.dataError,
    catalogs: state.catalogs,
    catalogError: state.catalogError,
    catalogsLoading: state.catalogsLoading,
  }));
}

// Close is a plain dismissal: keep the session cache, drop the draft, and say
// so only when something was actually discarded.
async function close($: EngineInterface): Promise<void> {
  const dirty = hasChanges(await read($, modelsForm));
  await cancel($);
  if (dirty) $.ui.toast('Discarded unsaved model changes');
}

// Focus is a best-effort move: a surface whose band does not hold the keyboard
// (including the test harness, which has no bottom for this core call) declines.
async function focusBand($: EngineInterface, key: string): Promise<void> {
  if (!bandRequestId) return;
  try {
    await $.ui.focus({ requestId: bandRequestId, key });
  } catch {
    // The form stays fully usable by Tab/arrows; losing the initial ring is harmless.
  }
}

// ---- the only place runner calls happen on a form action: Save -------------

async function save($: EngineInterface): Promise<void> {
  const state = await read($, modelsForm);
  const changed = Object.entries(state.draft).filter(([name, role]) => !sameRole(state.roles[name], role));
  const deleted = Object.keys(state.roles).filter(name => !(name in state.draft));
  if (!changed.length && !deleted.length) {
    await update($, modelsForm, current => ({ ...current, status: 'No changes to save.' }));
    return;
  }

  const lines: string[] = [];
  let failed = false;
  for (const [roleName, role] of changed) {
    const executor = role.executor ?? 'opencode';
    const model = role.model ?? '';
    const flags = ['--executor', executor, '--model', model];
    flags.push(...(role.effort ? ['--effort', role.effort] : ['--clear-effort']));
    flags.push(...(role.fallback ? ['--fallback', role.fallback] : ['--clear-fallback']));
    flags.push('--json', '--no-probe');
    try {
      const result = await runner($, state.dataRoot, ['models', 'set', roleName, ...flags], 20000);
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `runner exited ${result.exitCode}`);
      const saved = parse(result.stdout);
      lines.push(`Saved ${roleName} → ${executor}/${model}${saved.warning ? ` (${saved.warning})` : ''}`);
    } catch (error) {
      failed = true;
      lines.push(`Failed ${roleName}: ${message(error)}`);
    }
  }
  for (const roleName of deleted) {
    try {
      const result = await runner($, state.dataRoot, ['models', 'unset', roleName, '--json'], 20000);
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `runner exited ${result.exitCode}`);
      lines.push(`Deleted ${roleName}`);
    } catch (error) {
      failed = true;
      lines.push(`Failed to delete ${roleName}: ${message(error)}`);
    }
  }

  if (failed) {
    // Keep the draft and the open editor: nothing is silently lost.
    await update($, modelsForm, current => ({ ...current, status: lines.join(' | ') }));
    return;
  }
  await update($, modelsForm, current => ({
    ...blankForm(),
    dataRoot: current.dataRoot,
    dataError: current.dataError,
    catalogs: current.catalogs,
    catalogError: current.catalogError,
    catalogsLoading: current.catalogsLoading,
  }));
  $.ui.toast(`Saved ${changed.length + deleted.length} role(s)`);
}

// ---- two-phase data loading ------------------------------------------------

async function loadCatalogs($: EngineInterface, root: string): Promise<void> {
  try {
    const result = await runner($, root, ['models', '--json']);
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `runner exited ${result.exitCode}`);
    const data = parse(result.stdout);
    await update($, modelsForm, state => ({
      ...state,
      catalogs: data.catalogs ?? [],
      catalogError: '',
      catalogsLoading: false,
      status: state.status.startsWith('Loading model catalogs') ? '' : state.status,
    }));
  } catch (error) {
    await update($, modelsForm, state => ({
      ...state,
      catalogError: message(error),
      catalogsLoading: false,
      status: `Catalogs unavailable: ${message(error)}`,
    }));
  }
}

async function runModels($: EngineInterface): Promise<{ text: string }> {
  const resolved = await resolveDataRoot($);
  await update($, modelsForm, state => ({ ...state, dataRoot: resolved.root, dataError: resolved.error }));
  if (!resolved.root) return { text: resolved.error };

  // Phase two is a slow probe: start it now, cache it in the atom, and let the
  // band redraw when it arrives. A second /models in this session reuses it.
  const cached = await read($, modelsForm);
  if (!cached.catalogs.length && !cached.catalogsLoading) {
    await update($, modelsForm, state => ({ ...state, catalogsLoading: true }));
    void loadCatalogs($, resolved.root);
  }

  let data: DelegationModelsResult;
  try {
    const result = await runner($, resolved.root, ['models', '--json', '--no-probe'], 20000);
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `runner exited ${result.exitCode}`);
    data = parse(result.stdout);
  } catch (error) {
    return { text: `Models load failed: ${message(error)}` };
  }

  const roles = data.roles ?? {};
  await update($, modelsForm, state => ({
    ...state,
    editing: true,
    configPath: data.userConfigPath ?? '',
    projectConfig: data.projectConfig ?? null,
    warning: data.warning ?? '',
    roles: copyRoles(roles),
    draft: copyRoles(roles),
    openRole: Object.keys(roles)[0] ?? '',
    scope: 'all',
    filter: '',
    customMode: false,
    customId: '',
    newRoleMode: false,
    newRoleName: '',
    status: state.catalogs.length ? '' : 'Loading model catalogs…',
  }));

  // Move the focus ring onto the first role row of the band.
  const first = Object.keys(roles)[0] ?? '';
  if (first) await focusBand($, `role:${first}`);

  return { text: 'Editing delegation models above the prompt: Enter edits a role, Save applies.' };
}

// ---- the module's plain exports --------------------------------------------

/** Register the two non-render hooks the /models command needs. */
export function modelsCommandHooks(on: On): void {
  // Submitting a prompt means the person is moving on: stop drawing the form
  // above it. A discarded draft is announced, and the submit always proceeds.
  on('prompt.submit', async ($, e, next) => {
    const state = await read($, modelsForm);
    if (state.editing) {
      await cancel($);
      if (hasChanges(state)) $.ui.toast('/models closed: unsaved changes discarded');
    }
    return next(e);
  });

  on('command.run', { command: 'models' }, async $ => runModels($));
}

/** Called once from the module's single session.start hook. */
export async function registerModelsCommand($: EngineInterface): Promise<void> {
  await $.command.register({
    name: 'models',
    description: 'Pick a model for each delegation role on the main screen',
  });
}

/**
 * Draw the /models form, or null when it is closed or the band belongs to a
 * survey. Returns a tree only: the one band hook in index.tsx owns next(e).
 */
export async function renderModelsForm(
  $: EngineInterface,
  e: RenderInput<'AbovePrompt'>,
): Promise<JSX.Element | null> {
  // The band's requestId is on this render input; remember it so a /models run
  // can focus one of the sidebar rows drawn here.
  bandRequestId = e.requestId;
  const state = await read($, modelsForm);
  if (!state.editing || e.props.hasSurvey) return null;

  const { Box, Button, Input, Text } = $.ui.resolve(e);
  const columns = e.props.bodyColumns > 0 ? e.props.bodyColumns : 90;
  const maxRows = e.props.maxRows > 0 ? e.props.maxRows : 30;
  const allNames = Object.keys(state.draft);
  const selected = state.openRole in state.draft ? state.openRole : (allNames[0] ?? '');
  const role = selected ? state.draft[selected] : undefined;

  // A fixed 22-cell sidebar with its own dim border is the vertical rule. The
  // body starts two cells later, so no body text can share a sidebar line.
  const sidebarW = Math.min(22, Math.max(12, Math.floor(columns / 3)));
  const bodyW = Math.max(20, columns - sidebarW - 6);

  const entries = orderEntries(mergeCatalogs(state.catalogs), role);
  const scoped = state.scope === 'all' ? entries : entries.filter(item => item.executor === state.scope);
  const needle = state.filter.trim().toLowerCase();
  const filtered = needle
    ? scoped.filter(item => item.id.toLowerCase().includes(needle) || item.executor.toLowerCase().includes(needle))
    : scoped;

  // Delete role and Custom id… live under + New role when a role is selected.
  const sidebarTail = 1 + (state.newRoleMode ? 1 : 0) + (role ? 2 : 0);
  const { blanks, tabs, listRows, names, upMore, downMore } = planLayout({
    maxRows, allNames, selected, listTotal: filtered.length, sidebarTail,
  });
  const shown = filtered.slice(0, listRows);

  // Column widths come from the content: model caps at 34, provider and
  // thinking keep their full widths, Notes takes the rest. The provider prefix
  // is dropped from the Model column because Provider says it already.
  const displayId = (id: string, executor: string): string =>
    id.startsWith(`${executor}/`) ? id.slice(executor.length + 1) : id;
  const provW = 9;
  const thinkW = 18;
  const modelW = Math.min(34, Math.max(6, ...shown.map(entry => displayId(entry.id, entry.executor).length)));
  const notesW = Math.max(10, bodyW - (modelW + provW + thinkW + 6));
  const summaryW = Math.max(12, Math.min(30, bodyW - 38));
  const more = Math.max(0, filtered.length - shown.length);

  const blank = (key: string): JSX.Element => <Text key={key} dimColor>{' '}</Text>;
  const separators = [
    'summary',
    ...(tabs ? ['tabs'] : []),
    'search',
    'list',
    'thinking',
  ].slice(0, blanks);
  const sepAfter = (name: string): JSX.Element[] =>
    separators.includes(name) ? [blank(`gap:${name}`)] : [];

  // ---- sidebar --------------------------------------------------------------
  const sidebar: JSX.Element[] = [];
  if (upMore > 0) {
    sidebar.push(<Text key="roles:up" dimColor>{`↑ ${upMore} more`}</Text>);
  }
  for (const name of names) {
    const current = state.draft[name] ?? {};
    const isSelected = name === selected;
    const changed = sameRole(state.roles[name], current) ? '' : ' *';
    sidebar.push(
      <Button key={`role:${name}`} plain onPress={() => { void selectRole($, name); }}>
        <Text bold={isSelected} inverse={isSelected} dimColor={!isSelected}>
          {`${isSelected ? '›' : ' '} ${short(name, 18)}${changed}`}
        </Text>
      </Button>,
    );
  }
  if (downMore > 0) {
    sidebar.push(<Text key="roles:down" dimColor>{`↓ ${downMore} more`}</Text>);
  }
  sidebar.push(
    <Button key="newRole" plain label="+ New role" onPress={() => {
      void update($, modelsForm, current => ({ ...current, newRoleMode: true }));
    }} />,
  );
  if (state.newRoleMode) {
    sidebar.push(
      <Input
        key="newRoleName"
        label="Name"
        value={state.newRoleName}
        placeholder="role-name"
        submitLabel="add"
        onInput={value => { void update($, modelsForm, current => ({ ...current, newRoleName: value })); }}
        onSubmit={value => { void addNewRole($, value); }}
      />,
    );
  }
  if (role) {
    sidebar.push(
      <Button key="deleteRole" plain label="- Delete role" onPress={() => { void deleteEditingRole($); }} />,
      <Button key="custom" plain label="Custom id…" onPress={() => {
        void update($, modelsForm, current => ({ ...current, customMode: true }));
      }} />,
    );
  }

  // ---- body -----------------------------------------------------------------
  const body: JSX.Element[] = [];

  body.push(
    <Box key="summary" flexDirection="row" columnGap={3}>
      <Box flexDirection="row" columnGap={1}>
        <Text dimColor>Model</Text>
        <Text>{pad(short(`${role?.model ?? ''} · ${role?.executor ?? ''}`, summaryW), summaryW)}</Text>
      </Box>
      <Box flexDirection="row" columnGap={1}>
        <Text dimColor>Thinking</Text>
        <Text>{pad(role?.effort ?? '—', 8)}</Text>
      </Box>
      <Box flexDirection="row" columnGap={1}>
        <Text dimColor>Fallback</Text>
        <Text>{pad(role?.fallback ?? '—', 12)}</Text>
      </Box>
    </Box>,
  );
  body.push(...sepAfter('summary'));

  if (tabs) {
    const tabsRow: JSX.Element[] = [
      <Button key="scope:all" plain onPress={() => { void setScope($, 'all'); }}>
        <Text inverse={state.scope === 'all'}>All</Text>
      </Button>,
    ];
    for (const provider of PROVIDERS) {
      const count = entries.filter(item => item.executor === provider).length;
      tabsRow.push(
        <Button key={`scope:${provider}`} plain onPress={() => { void setScope($, provider); }}>
          <Text inverse={state.scope === provider}>{`${provider} ${count ? count : '–'}`}</Text>
        </Button>,
      );
    }
    body.push(<Box key="tabs" flexDirection="row" columnGap={2}>{...tabsRow}</Box>);
    body.push(...sepAfter('tabs'));
  }

  body.push(
    <Input
      key="filter"
      label="Search"
      value={state.filter}
      placeholder="model or provider"
      submitLabel="apply"
      onInput={value => { void update($, modelsForm, current => ({ ...current, filter: value })); }}
      onSubmit={value => { void update($, modelsForm, current => ({ ...current, filter: value })); }}
    />,
  );
  body.push(...sepAfter('search'));

  body.push(
    <Box key="list:header" flexDirection="row" columnGap={2}>
      <Text dimColor>{pad('Model', modelW)}</Text>
      <Text dimColor>{pad('Provider', provW)}</Text>
      <Text dimColor>{pad('Thinking', thinkW)}</Text>
      <Text dimColor>Notes</Text>
    </Box>,
  );
  body.push(
    <Box key="list" flexDirection="column" columnGap={2}>
      {shown.map((entry, index) => {
        const notes = [
          entry.id.includes('free') ? 'free' : '',
          isCurrentModel(entry, role) ? '✓ current' : '',
        ].filter(Boolean).join(' ');
        const line = `${pad(short(displayId(entry.id, entry.executor), modelW), modelW)}  ${pad(entry.executor, provW)}`
          + `  ${pad(effortText(entry.efforts), thinkW)}  ${pad(notes, notesW)}`;
        return (
          <Button
            key={`model:${index}`}
            plain
            label={short(line, bodyW)}
            onPress={() => { void selectModel($, entry); }}
          />
        );
      })}
    </Box>,
  );
  const moreText = state.catalogsLoading && !filtered.length
    ? 'Loading model catalogs…'
    : more > 0
      ? `… ${more} more`
      : filtered.length ? '' : 'No models for this scope.';
  // An empty "more" line would be a second blank row in the middle of the body.
  if (moreText) body.push(<Text key="models:more" dimColor>{short(moreText, bodyW)}</Text>);
  body.push(...sepAfter('list'));

  const selectedModel = entries.find(entry =>
    entry.executor === (role?.executor ?? 'opencode') && entry.id === role?.model);
  const efforts: JSX.Element[] = [];
  if (selectedModel?.efforts.length) {
    for (const effort of selectedModel.efforts) {
      efforts.push(
        <Button key={`effort:${effort}`} plain onPress={() => { void setEffort($, effort); }}>
          <Text inverse={role?.effort === effort}>{`[ ${effort}${role?.effort === effort ? ' ✓' : ''} ]`}</Text>
        </Button>,
      );
    }
  }
  efforts.push(
    <Button key="effort:none" plain onPress={() => { void setEffort($, undefined); }}>
      <Text inverse={!role?.effort}>{`[ none${role?.effort ? '' : ' ✓'} ]`}</Text>
    </Button>,
  );
  body.push(
    <Box key="efforts" flexDirection="row" columnGap={2}>
      <Text dimColor>Thinking</Text>
      {...efforts}
    </Box>,
  );

  const fallbacks: JSX.Element[] = [
    <Button key="fallback:none" plain onPress={() => { void setFallback($, undefined); }}>
      <Text inverse={!role?.fallback}>{`[ none${role?.fallback ? '' : ' ✓'} ]`}</Text>
    </Button>,
  ];
  for (const other of allNames.filter(name => name !== selected)) {
    fallbacks.push(
      <Button key={`fallback:${other}`} plain onPress={() => { void setFallback($, other); }}>
        <Text inverse={role?.fallback === other}>{`[ ${other}${role?.fallback === other ? ' ✓' : ''} ]`}</Text>
      </Button>,
    );
  }
  body.push(
    <Box key="fallback" flexDirection="row" columnGap={2}>
      <Text dimColor>Fallback</Text>
      {...fallbacks}
    </Box>,
  );

  if (state.customMode) {
    body.push(
      <Input
        key="customId"
        label="Model id"
        value={state.customId}
        placeholder="provider/model-id"
        submitLabel="use"
        onInput={value => { void update($, modelsForm, current => ({ ...current, customId: value })); }}
        onSubmit={value => { void update($, modelsForm, current => ({ ...current, customId: value })); }}
      />,
    );
    const providers: JSX.Element[] = PROVIDERS.map(provider => (
      <Button key={`provider:${provider}`} plain label={provider} onPress={() => {
        void chooseCustomProvider($, provider);
      }} />
    ));
    body.push(<Box key="customProviders" flexDirection="row" columnGap={2}>{...providers}</Box>);
  }

  // ---- footer: always drawn, with the status on the right -------------------
  const status = [
    state.catalogError ? `Catalogs unavailable: ${state.catalogError}` : '',
    state.projectConfig
      ? `Project override in effect: ${short(state.projectConfig, 40)} (it wins over the user configuration here)`
      : '',
    state.warning ? `Warning: ${state.warning}` : '',
    state.status,
  ].filter(Boolean).join(' · ');
  const statusW = Math.max(8, columns - 44);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan">
      <Box key="title" flexDirection="row" columnGap={2}>
        <Text bold color="cyan">Delegation models</Text>
        <Text dimColor>{short(state.configPath, Math.max(10, columns - 24))}</Text>
      </Box>
      <Box key="columns" flexDirection="row">
        <Box
          key="sidebar"
          flexDirection="column"
          width={sidebarW}
          flexShrink={0}
          columnGap={2}
          borderStyle="single"
          borderDimColor
        >
          {...sidebar}
        </Box>
        <Box key="body" flexDirection="column" flexGrow={1} minWidth={0} paddingLeft={2}>
          {...body}
        </Box>
      </Box>
      {blank('gap:footer')}
      <Box key="footer" flexDirection="row" columnGap={3}>
        <Button key="save" hotkey="s" label="Save s" variant="primary" onPress={() => { void save($); }} />
        <Button key="cancel" hotkey="c" label="Cancel c" onPress={() => { void cancel($); }} />
        <Button key="close" hotkey="q" label="Close q" onPress={() => { void close($); }} />
        <Text dimColor>{short(status, statusW)}</Text>
      </Box>
    </Box>
  );
}
