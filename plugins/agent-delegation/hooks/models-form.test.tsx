import type { On } from 'claude-code';
import type { Engine } from 'claude-code/testing';
import { expect, mock, test } from 'claude-code/testing';

const BAND = 'agent-delegation-above-prompt';
const RUN = {
  command: 'models',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 120 },
} as const;
const BAND_PROPS = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 30,
  bodyColumns: 120,
  scroll: { offset: 0, bodyRows: 29 },
  view: {},
} as const;

const ROLES = {
  writer: {
    executor: 'opencode', model: 'opencode/deepseek-v4.1-flash-free',
    effort: 'high', fallback: 'planner',
  },
  planner: { executor: 'opencode', model: 'hy4-flash-free' },
  'writer-alt': { executor: 'codex', model: 'gpt-5.6-terra' },
};

const CATALOGS = [
  {
    executor: 'opencode', available: true, authMode: 'api-key', error: null,
    models: [{ id: 'hy4-flash-free' }, { id: 'opencode/deepseek-v4.1-flash-free' }],
  },
  {
    executor: 'codex', available: true, authMode: 'chatgpt', error: null,
    models: [
      { id: 'gpt-5.6-terra', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gpt-5.6-free' },
    ],
  },
  { executor: 'claude', available: false, authMode: null, error: 'not installed', models: null },
  { executor: 'agy', available: false, authMode: null, error: 'opt-in', models: null },
];

const NO_PROBE = {
  roles: ROLES,
  checks: { writer: null, planner: null, 'writer-alt': null },
  userConfigPath: '/data/config.json',
  projectConfig: null,
  catalogs: null,
  warning: null,
};
const CATALOG_RESULT = { ...NO_PROBE, catalogs: CATALOGS };
const SET = { ...NO_PROBE, catalogs: null };

const reply = (exitCode: number, stdout: string, stderr: string) => ({
  exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false,
});
type RunReply = ReturnType<typeof reply>;
type RunInit = { env?: Record<string, string>; timeoutMs?: number };
type RunResult = RunReply | Promise<RunReply>;
type RunCall = { argv: readonly string[]; init: RunInit | undefined };

const dir = (name: string) => ({ name, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false });
const json = (data: unknown) => `${JSON.stringify(data)}\n`;
const isCatalogProbe = (call: RunCall) =>
  call.argv.includes('--json') && !call.argv.includes('--no-probe') && !call.argv.includes('set');

const BASE_ENV: Record<string, string> = {
  CLAUDE_PLUGIN_DATA: '', CLAUDE_CONFIG_DIR: '', USERPROFILE: 'C:/Users/test', HOME: '/home',
};

function fakes(
  on: On,
  env: Record<string, string | undefined>,
  entries: readonly { name: string; kind: 'dir'; size: number; mtimeMs: number; isLink: boolean }[],
  listed: string[],
  calls: RunCall[],
  run: (argv: readonly string[], init: RunInit | undefined) => RunResult,
  toasts: string[] = [],
) {
  mock.clock(on, { now: Date.UTC(2026, 0, 1) });
  on('command.register', () => ({ value: { command: 'models' } }));
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  on('env.get', (_, e) => ({ value: env[e.name] ?? BASE_ENV[e.name] ?? '' }));
  on('fs.list', (_, e) => { listed.push(e.path); return { value: [...entries] }; });
  on('fs.exists', () => ({ value: false }));
  on('process.run', async (_, e) => {
    calls.push({ argv: e.argv, init: e.init });
    return { value: await run(e.argv, e.init) };
  });
  on('ui.toast', (_, e) => { toasts.push(e.text); return { value: undefined }; });
}

const standardRun = (argv: readonly string[]) => {
  if (argv.includes('set')) return reply(0, json(SET), '');
  if (argv.includes('--no-probe')) return reply(0, json(NO_PROBE), '');
  return reply(0, json(CATALOG_RESULT), '');
};

const isProbe = (argv: readonly string[]) =>
  !argv.includes('--no-probe') && !argv.includes('set');

const runner = (calls: RunCall[]) => calls[0]?.argv[1] as string;
const setCalls = (calls: RunCall[]) => calls.filter(call => call.argv.includes('set'));
const unsetCalls = (calls: RunCall[]) => calls.filter(call => call.argv.includes('unset'));

type Found = { key?: string; text: string; props: Record<string, unknown>; children: unknown[] };
type Node = {
  type?: string;
  props?: Record<string, unknown>;
  children?: unknown[];
  part?: unknown;
};

const buttons = async (ui: { findAll: (q: { type: string }) => Promise<Found[]> }) =>
  ui.findAll({ type: 'Button' });

const modelButtons = async (ui: { findAll: (q: { type: string }) => Promise<Found[]> }) =>
  (await buttons(ui)).filter(button => button.key?.startsWith('model:'));

async function mountBand($: Engine, props: Partial<typeof BAND_PROPS> = {}) {
  return $.ui.mount({
    plugin: 'agent-delegation',
    surface: 'terminal',
    component: 'AbovePrompt',
    requestId: BAND,
    props: { ...BAND_PROPS, ...props },
  });
}

async function start($: Engine) {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true });
}

/** Rows a Box occupies: a row Box is as tall as its tallest child, a column
 * Box as tall as their sum. A bordered Box adds its top and bottom lines. */
const rowCount = (node: unknown): number => {
  if (node == null || typeof node !== 'object') return 0;
  if (Array.isArray(node)) return node.reduce((sum: number, child: unknown) => sum + rowCount(child), 0);
  const tree = node as Node;
  if (!tree.type || tree.type === 'engine' || tree.type === 'Client') return 0;
  const border = tree.props?.borderStyle ? 2 : 0;
  if (tree.type === 'Text' || tree.type === 'Button' || tree.type === 'Input') return 1;
  const kids = (tree.children ?? []).map(rowCount);
  const inner = tree.props?.flexDirection === 'row'
    ? Math.max(1, ...kids)
    : kids.reduce((sum: number, n: number) => sum + n, 0);
  return border + Math.max(inner, border ? 1 : 0);
};

/** Every Box that directly holds Buttons needs at least two columns of gap. */
const buttonRowGaps = (node: unknown, out: number[] = []): number[] => {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const child of node) buttonRowGaps(child, out); return out; }
  const tree = node as Node;
  if (!tree.type || tree.type === 'engine') return out;
  const kids = tree.children ?? [];
  if (tree.type === 'Box' && kids.some(child =>
    child != null && typeof child === 'object' && (child as Node).type === 'Button')) {
    out.push(Number(tree.props?.columnGap ?? 0));
  }
  for (const child of kids) buttonRowGaps(child, out);
  return out;
};

const textOf = (node: unknown): string => {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  const tree = node as Node;
  if (tree.type === 'engine' || tree.type === 'Client') return '';
  const nested = (tree.children ?? []).map(textOf).join('');
  if (nested) return nested; // a Button's children carry its visible text
  if (tree.type === 'Input') {
    const label = typeof tree.props?.label === 'string' ? tree.props.label as string : '';
    const value = typeof tree.props?.value === 'string' ? tree.props.value as string : '';
    return `${label} ${value}`.trim();
  }
  if (typeof tree.props?.label === 'string') return tree.props.label as string;
  if (typeof tree.props?.value === 'string') {
    const label = typeof tree.props?.label === 'string' ? tree.props.label as string : '';
    return `${label} ${tree.props.value as string}`.trim();
  }
  return '';
};

type Laid = { lines: string[]; width: number };

/** A small terminal layout: respects width, padding, gaps and box borders. */
function layout(node: unknown, available: number): Laid {
  if (node == null || typeof node !== 'object') return { lines: [' '], width: 1 };
  if (Array.isArray(node)) {
    const parts = node.map(child => layout(child, available));
    return { lines: parts.flatMap(part => part.lines), width: Math.max(1, ...parts.map(part => part.width)) };
  }
  const tree = node as Node;
  if (!tree.type || tree.type === 'engine' || tree.type === 'Client') return { lines: [], width: 0 };
  if (tree.type === 'Text') {
    const text = textOf(tree);
    return { lines: [text], width: text.length };
  }
  if (tree.type === 'Input') {
    const label = typeof tree.props?.label === 'string' ? tree.props.label as string : '';
    const value = typeof tree.props?.value === 'string' && tree.props.value
      ? tree.props.value as string
      : typeof tree.props?.placeholder === 'string' ? tree.props.placeholder as string : '';
    const text = `${label}: ${value}`;
    return { lines: [text], width: text.length };
  }
  if (tree.type === 'Button') {
    const label = textOf(tree);
    const text = tree.props?.plain ? label : `[ ${label} ]`;
    return { lines: [text], width: text.length };
  }

  const ownW = typeof tree.props?.width === 'number'
    ? Math.min(Math.max(1, available), Math.max(1, Number(tree.props.width)))
    : Math.max(1, available);
  const padL = Number(tree.props?.paddingLeft ?? 0);
  const padR = Number(tree.props?.paddingRight ?? 0);
  const border = tree.props?.borderStyle === 'round'
    ? { top: '╭', bottom: '╰', side: '│', fill: '─' }
    : tree.props?.borderStyle
      ? { top: '┌', bottom: '└', side: '│', fill: '─' }
      : null;
  const innerW = Math.max(0, ownW - padL - padR - (border ? 2 : 0));
  const childGap = Number(tree.props?.columnGap ?? 0);
  const rowGap = Number(tree.props?.rowGap ?? 0);
  const kids = (tree.children ?? []).filter(child =>
    child != null && typeof child === 'object' && (child as Node).type !== 'engine');

  let lines: string[];
  if (tree.props?.flexDirection === 'row') {
    lines = [];
    let x = 0;
    for (const child of kids) {
      const kidNode = child as Node;
      const room = Math.max(1, innerW - x);
      const cw = typeof kidNode.props?.width === 'number'
        ? Math.min(room, Math.max(1, Number(kidNode.props.width))) : room;
      const part = layout(child, cw);
      part.lines.forEach((line, i) => {
        const base = lines[i] ?? ' '.repeat(innerW);
        const segment = line.slice(0, part.width);
        lines[i] = `${base.slice(0, x)}${segment}`.padEnd(innerW).slice(0, innerW);
      });
      x += part.width + childGap;
    }
  } else {
    lines = [];
    for (const child of kids) {
      if (lines.length && rowGap) lines.push(' '.repeat(innerW));
      lines.push(...layout(child, innerW).lines.map(line => line.slice(0, innerW).padEnd(innerW)));
    }
  }
  if (!lines.length) lines = [' '.repeat(innerW)];
  lines = lines.map(line => line.slice(0, innerW).padEnd(innerW));
  if (border) {
    lines = [
      `${border.top}${border.fill.repeat(innerW)}${border.top === '╭' ? '╮' : '┐'}`,
      ...lines.map(line => `${border.side}${line}${border.side}`),
      `${border.bottom}${border.fill.repeat(innerW)}${border.bottom === '╰' ? '╯' : '┘'}`,
    ];
  }
  if (padL || padR) lines = lines.map(line => `${' '.repeat(padL)}${line}${' '.repeat(padR)}`);
  return { lines, width: ownW };
}

const nodeWhere = (node: unknown, match: (tree: Node) => boolean): Node | undefined => {
  if (node == null || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = nodeWhere(child, match);
      if (found) return found;
    }
    return undefined;
  }
  const tree = node as Node;
  if (match(tree)) return tree;
  for (const child of tree.children ?? []) {
    const found = nodeWhere(child, match);
    if (found) return found;
  }
  return undefined;
};

const paint = (node: unknown, width: number): string[] => layout(node, width).lines;

/** First element with a given key in the drawn tree. */
const nodeByKey = (node: unknown, key: string): Node | undefined => {
  if (node == null || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = nodeByKey(child, key);
      if (found) return found;
    }
    return undefined;
  }
  const tree = node as Node;
  if (tree.props?.key === key) return tree;
  for (const child of tree.children ?? []) {
    const found = nodeByKey(child, key);
    if (found) return found;
  }
  return undefined;
};

// ---- rendering and two-phase loading ---------------------------------------

test('/models shows every role row from --no-probe before the catalogs arrive', async ($, on) => {
  const calls: RunCall[] = [];
  let release!: (value: RunReply) => void;
  const pending = new Promise<RunReply>(resolve => { release = resolve; });
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, argv =>
    isProbe(argv) ? pending : standardRun(argv));

  await start($);
  const ui = await mountBand($);
  const res = await $.command.run(RUN);
  expect(res.text).toBe('Editing delegation models above the prompt: Enter edits a role, Save applies.');

  const rows = (await buttons(ui)).filter(button => button.key?.startsWith('role:'));
  expect(rows.map(button => button.key)).toEqual(['role:writer', 'role:planner', 'role:writer-alt']);
  expect((await ui.find({ type: 'Text', text: /Loading model catalogs/ }))?.text).toContain('Loading model catalogs');

  release(reply(0, json(CATALOG_RESULT), ''));
  await ui.unmount();
});

test('the title shows the config path and a project override when one applies', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, argv => {
    if (argv.includes('--no-probe')) return reply(0, json({ ...NO_PROBE, projectConfig: '/proj/.agent-delegation.json' }), '');
    return standardRun(argv);
  });
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  expect((await ui.find({ type: 'Text', text: /Delegation models/ }))?.text).toContain('Delegation models');
  expect((await ui.find({ type: 'Text', text: /config\.json/ }))?.text).toContain('/data/config.json');
  expect((await ui.find({ type: 'Text', text: /Project override/ }))?.text).toContain('.agent-delegation.json');
  await ui.unmount();
});

test('the band yields when a survey holds it', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  expect((await buttons(ui)).some(button => button.key?.startsWith('role:'))).toBe(true);

  await ui.redraw({ ...BAND_PROPS, hasSurvey: true });
  expect((await buttons(ui)).some(button => button.key?.startsWith('role:'))).toBe(false);
  expect(await ui.keepsBeneath()).toBe(true);
  await ui.unmount();
});

test('the form shares the band with a hook beneath it', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e);
    return <Text>below-marker</Text>;
  });
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);

  expect((await buttons(ui)).some(button => button.key?.startsWith('role:'))).toBe(true);
  expect((await ui.find({ type: 'Text', text: /below-marker/ }))).toBeDefined();
  await ui.unmount();
});

// ---- the sidebar and the body -----------------------------------------------

test('the sidebar lists every role and selecting one changes the body summary', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);

  const roles = (await buttons(ui)).filter(button => button.key?.startsWith('role:'));
  expect(roles.map(button => button.key)).toEqual(['role:writer', 'role:planner', 'role:writer-alt']);

  await ui.press({ key: 'role:planner' });
  let summary = await ui.find({ key: 'summary' });
  expect(textOf(summary)).toContain('hy4-flash-free');
  expect(textOf(summary)).not.toContain('gpt-5.6-terra');

  await ui.press({ key: 'role:writer-alt' });
  summary = await ui.find({ key: 'summary' });
  expect(textOf(summary)).toContain('gpt-5.6-terra');
  expect(textOf(summary)).not.toContain('hy4-flash-free');
  await ui.unmount();
});

test('the selected role is marked and draft changes carry an asterisk', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);

  let rows = (await buttons(ui)).filter(button => button.key?.startsWith('role:'));
  expect(rows[0]?.text).toContain('›');
  expect(rows[0]?.text).not.toContain('*');

  const terra = (await modelButtons(ui)).find(button => button.text.includes('gpt-5.6-terra'));
  await ui.press({ key: terra!.key! });
  rows = (await buttons(ui)).filter(button => button.key?.startsWith('role:'));
  expect(rows[0]?.text).toContain('*');
  expect(rows[1]?.text).not.toContain('*');
  await ui.unmount();
});

test('provider tabs filter the list and All shows every provider', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);

  const tabs = (await buttons(ui)).filter(button => button.key?.startsWith('scope:'));
  expect(tabs.map(button => button.key)).toEqual([
    'scope:all', 'scope:opencode', 'scope:codex', 'scope:claude', 'scope:agy',
  ]);
  expect(tabs.some(button => button.text.includes('opencode 2'))).toBe(true);
  expect(tabs.some(button => button.text.includes('agy –'))).toBe(true);

  let rows = await modelButtons(ui);
  expect(rows.length).toBe(4);
  expect(rows.some(button => button.text.includes('opencode'))).toBe(true);
  expect(rows.some(button => button.text.includes('codex'))).toBe(true);

  await ui.press({ key: 'scope:codex' });
  rows = await modelButtons(ui);
  expect(rows.length).toBe(2);
  expect(rows.every(button => button.text.includes('codex'))).toBe(true);
  expect(rows.some(button => button.text.includes('opencode'))).toBe(false);

  await ui.press({ key: 'scope:all' });
  expect((await modelButtons(ui)).length).toBe(4);
  await ui.unmount();
});

test('the filter narrows the model list by id', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);

  await ui.input({ key: 'filter', text: 'hy4', kind: 'change' });
  const rows = await modelButtons(ui);
  expect(rows.length).toBe(1);
  expect(rows[0]?.text).toContain('hy4-flash-free');
  expect(rows.some(button => button.text.includes('gpt-5.6-terra'))).toBe(false);
  expect((await ui.find({ key: 'filter' }))?.props.value).toBe('hy4');
  await ui.unmount();
});

test('a chosen model offers only its efforts, and a model without efforts offers none', async ($, on) => {
  const calls: RunCall[] = [];
  const catalogs = [{
    executor: 'opencode', available: true,
    models: [{ id: 'alpha', efforts: ['low', 'high'] }, { id: 'beta' }],
  }];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, argv =>
    isProbe(argv) ? reply(0, json({ ...CATALOG_RESULT, catalogs }), '') : standardRun(argv));
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);

  const alpha = (await modelButtons(ui)).find(button => button.text.includes('alpha'));
  await ui.press({ key: alpha!.key! });
  let efforts = (await buttons(ui)).filter(button => button.key?.startsWith('effort:'));
  expect(efforts.map(button => button.key).sort()).toEqual(['effort:high', 'effort:low', 'effort:none']);

  const beta = (await modelButtons(ui)).find(button => button.text.includes('beta'));
  await ui.press({ key: beta!.key! });
  efforts = (await buttons(ui)).filter(button => button.key?.startsWith('effort:'));
  expect(efforts.map(button => button.key)).toEqual(['effort:none']);
  await ui.unmount();
});

// ---- spacing and fit --------------------------------------------------------

test('every Box holding Buttons has a columnGap of at least 2', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);

  const gaps = buttonRowGaps(await ui.drawn());
  expect(gaps.length).toBeGreaterThan(4);
  expect(gaps.every(gap => gap >= 2)).toBe(true);
  await ui.unmount();
});

test('with maxRows 14 the footer and summary stay visible and the tree fits', async ($, on) => {
  const calls: RunCall[] = [];
  const roles = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [
    `role${i}`, { executor: 'opencode', model: `model-${i}` },
  ]));
  const catalogs = [{
    executor: 'opencode', available: true, authMode: 'api-key', error: null,
    models: Array.from({ length: 30 }, (_, i) => ({ id: `model-${i}` })),
  }];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, argv => {
    if (argv.includes('--no-probe') || argv.includes('set')) return reply(0, json({ ...NO_PROBE, roles }), '');
    return reply(0, json({ ...NO_PROBE, roles, catalogs }), '');
  });
  await start($);
  const ui = await mountBand($, { maxRows: 14, bodyColumns: 80 });
  await $.command.run(RUN);
  await ui.press({ key: 'role:role2' });

  const tree = await ui.drawn();
  expect(rowCount(tree)).toBeLessThanOrEqual(14);
  expect(await ui.find({ type: 'Text', text: /Model/ })).toBeDefined();
  const keys = (await buttons(ui)).map(button => button.key);
  for (const key of ['save', 'cancel', 'close']) expect(keys).toContain(key);
  expect(keys).toContain('role:role2');
  expect(await ui.find({ type: 'Text', text: /↑ \d+ more/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /↓ \d+ more/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /… \d+ more/ })).toBeDefined();
  await ui.unmount();
});

test('with maxRows 30 the blank separator rows are present', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);

  const tree = await ui.drawn() as Node;
  const blanks: Node[] = [];
  const visit = (node: unknown) => {
    if (node == null || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const item = node as Node;
    if (item.type === 'Text' && textOf(item).trim() === '') blanks.push(item);
    (item.children ?? []).forEach(visit);
  };
  visit(tree);
  expect(blanks.length).toBeGreaterThanOrEqual(5);
  expect(rowCount(tree)).toBeGreaterThan(14);
  await ui.unmount();
});

test('the form at 120x20 has a fixed sidebar, one divider column and full Notes', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($, { bodyColumns: 120, maxRows: 20 });
  await $.command.run(RUN);

  const tree = await ui.drawn();
  const sidebar = nodeByKey(tree, 'sidebar');
  const body = nodeByKey(tree, 'body');
  expect(sidebar?.props.width).toBe(22);
  expect(sidebar?.props.flexShrink).toBe(0);
  expect(sidebar?.props.borderStyle).toBe('single');
  expect(sidebar?.props.borderDimColor).toBe(true);
  expect(body?.props.paddingLeft).toBe(2);
  const form = nodeWhere(tree, item => item.props?.borderStyle === 'round');
  expect(form?.props.borderColor).toBe('cyan');

  const lines = paint(tree, 120).slice(0, 20);
  console.log('\n=== SKETCH 120x20 ===');
  for (const line of lines) console.log(line);
  console.log('=== END SKETCH ===');
  // The sidebar's right border is the divider at column 22 on every line that
  // holds sidebar text; body text never starts on a sidebar line without it.
  const divider = 22;
  const sidebarLines = lines.filter(line => line[1] === '│' && line[divider] === '│');
  expect(sidebarLines.length).toBeGreaterThan(4);
  for (const line of sidebarLines) {
    expect(line[divider]).toBe('│');
    // Two padding cells, then body text: never body text on a sidebar line.
    expect(line.slice(divider + 1, divider + 3)).toBe('  ');
  }
  expect(lines.some(line => line.includes('free ✓ current'))).toBe(true);
  expect(lines.every(line => line.length === 120)).toBe(true);
  await ui.unmount();
});

test('the form at 100x14 stays inside the band', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($, { bodyColumns: 100, maxRows: 14 });
  await $.command.run(RUN);

  const lines = paint(await ui.drawn(), 100).slice(0, 14);
  expect(lines.every(line => line.length === 100)).toBe(true);
  expect(lines.some(line => line.includes('Save s'))).toBe(true);
  console.log('\n=== SKETCH 100x14 ===');
  for (const line of lines) console.log(line);
  console.log('=== END SKETCH ===');
  await ui.unmount();
});

// ---- Save / Cancel ----------------------------------------------------------

test('draft edits call no runner; Save sets each changed role once and unsets each deleted role', async ($, on) => {
  const calls: RunCall[] = [];
  const toasts: string[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun, toasts);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  expect(calls).toHaveLength(2); // catalog probe + --no-probe

  await ui.press({ key: 'role:writer' });
  const terra = (await modelButtons(ui)).find(button => button.text.includes('gpt-5.6-terra'));
  await ui.press({ key: terra!.key! });
  await ui.press({ key: 'effort:high' });
  await ui.press({ key: 'fallback:none' });
  await ui.press({ key: 'role:planner' });
  await ui.press({ key: 'deleteRole' });
  expect(calls).toHaveLength(2); // navigation and typing never call the runner
  expect((await ui.find({ key: 'role:writer' }))?.text).toContain('*');

  await ui.press({ key: 'save' });
  expect(setCalls(calls)).toHaveLength(1);
  expect(setCalls(calls)[0]?.argv).toEqual([
    'node', runner(calls), 'models', 'set', 'writer',
    '--executor', 'codex', '--model', 'gpt-5.6-terra',
    '--effort', 'high', '--clear-fallback', '--json', '--no-probe',
  ]);
  expect(unsetCalls(calls)).toHaveLength(1);
  expect(unsetCalls(calls)[0]?.argv).toEqual([
    'node', runner(calls), 'models', 'unset', 'planner', '--json',
  ]);
  expect(toasts).toEqual(['Saved 2 role(s)']);
  expect((await buttons(ui)).some(button => button.key?.startsWith('role:'))).toBe(false);
  await ui.unmount();
});

test('a model without efforts clears the role effort on Save', async ($, on) => {
  const calls: RunCall[] = [];
  const catalogs = [{
    executor: 'opencode', available: true,
    models: [{ id: 'plain-model' }, { id: 'opencode/deepseek-v4.1-flash-free' }],
  }];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, argv =>
    isProbe(argv) ? reply(0, json({ ...CATALOG_RESULT, catalogs }), '') : standardRun(argv));
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  const plain = (await modelButtons(ui)).find(button => button.text.includes('plain-model'));
  await ui.press({ key: plain!.key! });
  await ui.press({ key: 'save' });
  const set = setCalls(calls)[0];
  expect(set?.argv).toContain('--clear-effort');
  expect(set?.argv).not.toContain('--effort');
  expect(set?.argv).toContain('--fallback'); // writer keeps planner
  await ui.unmount();
});

test('a failed set keeps the form open and names the failing role', async ($, on) => {
  const calls: RunCall[] = [];
  const toasts: string[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, argv => {
    if (argv.includes('set')) return reply(1, '', 'error: writer is locked\n');
    return standardRun(argv);
  }, toasts);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  const terra = (await modelButtons(ui)).find(button => button.text.includes('gpt-5.6-terra'));
  await ui.press({ key: terra!.key! });
  await ui.press({ key: 'save' });

  const status = await ui.find({ type: 'Text', text: /Failed/ });
  expect(status?.text).toContain('Failed writer');
  expect(status?.text).toContain('writer is locked');
  expect(await ui.find({ key: 'role:writer' })).toBeDefined();
  expect(toasts).toEqual([]);
  await ui.unmount();
});

test('Cancel discards the draft and closes the form; the band then draws nothing', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  const terra = (await modelButtons(ui)).find(button => button.text.includes('gpt-5.6-terra'));
  await ui.press({ key: terra!.key! });
  expect((await ui.find({ key: 'role:writer' }))?.text).toContain('*');

  await ui.press({ key: 'cancel' });
  expect(await ui.find({ key: 'role:writer' })).toBeUndefined();
  expect(await ui.find({ key: 'save' })).toBeUndefined();
  expect(await ui.keepsBeneath()).toBe(true);
  expect(calls.filter(call => call.argv.includes('set'))).toEqual([]);
  await ui.unmount();
});

test('a second /models reuses the cached catalogs', async ($, on) => {
  const calls: RunCall[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  await $.command.run(RUN);
  expect(calls.filter(isCatalogProbe)).toHaveLength(1);
  await ui.unmount();
});

// ---- closing the form -------------------------------------------------------

test('Close with no draft changes closes the form at once', async ($, on) => {
  const calls: RunCall[] = [];
  const toasts: string[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun, toasts);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  expect(await ui.find({ key: 'close' })).toBeDefined();

  await ui.press({ key: 'close' });
  expect(await ui.find({ key: 'role:writer' })).toBeUndefined();
  expect(await ui.find({ key: 'save' })).toBeUndefined();
  expect(toasts).toEqual([]);
  expect(await ui.keepsBeneath()).toBe(true);
  await ui.unmount();
});

test('Close with draft changes discards them and toasts', async ($, on) => {
  const calls: RunCall[] = [];
  const toasts: string[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun, toasts);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  const terra = (await modelButtons(ui)).find(button => button.text.includes('gpt-5.6-terra'));
  await ui.press({ key: terra!.key! });
  expect((await ui.find({ key: 'role:writer' }))?.text).toContain('*');

  await ui.press({ key: 'close' });
  expect(await ui.find({ key: 'role:writer' })).toBeUndefined();
  expect(toasts).toEqual(['Discarded unsaved model changes']);
  expect(calls.filter(call => call.argv.includes('set'))).toEqual([]);
  await ui.unmount();
});

test('submitting a prompt closes the form, toasts, and still passes the prompt on', async ($, on) => {
  const calls: RunCall[] = [];
  const toasts: string[] = [];
  const seen: string[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], [], calls, standardRun, toasts);
  on('prompt.submit', (_, e) => {
    const text = String((e as { text?: string }).text ?? '');
    seen.push(text);
    return { text };
  });
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  const terra = (await modelButtons(ui)).find(button => button.text.includes('gpt-5.6-terra'));
  await ui.press({ key: terra!.key! });

  await $.prompt.submit({ text: 'hello' });
  expect(seen).toEqual(['hello']);
  expect(await ui.find({ key: 'role:writer' })).toBeUndefined();
  expect(toasts).toEqual(['/models closed: unsaved changes discarded']);
  await ui.unmount();
});

// ---- data-root resolution tests stay ---------------------------------------

test('an injected data directory is passed to every runner call', async ($, on) => {
  const calls: RunCall[] = [];
  const listed: string[] = [];
  fakes(on, { CLAUDE_PLUGIN_DATA: '/data' }, [], listed, calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  expect(listed).toEqual([]);
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) expect(call.init?.env?.AGENT_DELEGATION_DATA).toBe('/data');
  await ui.unmount();
});

test('a single plugin data directory is used when CLAUDE_PLUGIN_DATA is absent', async ($, on) => {
  const calls: RunCall[] = [];
  const listed: string[] = [];
  fakes(on, { CLAUDE_CONFIG_DIR: '/cfg' },
    [dir('agent-delegation-agent-delegation'), dir('unrelated-plugin')], listed, calls, standardRun);
  await start($);
  const ui = await mountBand($);
  await $.command.run(RUN);
  expect(listed[0]).toMatch(/plugins[\\/]data$/);
  for (const call of calls) {
    expect(call.init?.env?.AGENT_DELEGATION_DATA).toBe('/cfg/plugins/data/agent-delegation-agent-delegation');
  }
  await ui.unmount();
});

test('two plugin data directories show an error and run nothing', async ($, on) => {
  const calls: RunCall[] = [];
  const listed: string[] = [];
  fakes(on, { CLAUDE_CONFIG_DIR: '/cfg' },
    [dir('agent-delegation-one'), dir('agent-delegation-two')], listed, calls, standardRun);
  await start($);
  const ui = await mountBand($);
  const res = await $.command.run(RUN);
  expect(calls).toEqual([]);
  expect(listed[0]).toMatch(/plugins[\\/]data$/);
  expect(res.text).toContain('agent-delegation-one');
  expect(res.text).toContain('agent-delegation-two');
  await ui.unmount();
});
