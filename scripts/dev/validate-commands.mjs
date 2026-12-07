import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadDelegationConfig } from '../lib/delegation-config.mjs';

const root = resolve(import.meta.dirname, '../..');
const plugin = 'plugins/agent-delegation';
const errors = [];
function files(directory) {
  const path = join(root, directory);
  if (directory === 'skills' && !existsSync(path)) return [];
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.md$/i.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name));
}
const report = (path, issue) => errors.push(`${path}: ${issue}`);
const read = path => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const example = 'examples/agent-delegation.json';
try { loadDelegationConfig(root, example, {}); }
catch (error) { report(example, error.message); }

function frontmatter(path, required) {
  const parsed = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(read(path));
  if (!parsed) { report(path, 'Missing frontmatter'); return { fields: {}, body: '' }; }
  const [, header, body] = parsed;
  const fields = Object.fromEntries([...header.matchAll(/^([\w-]+):[ \t]*(.+)$/gm)].map(([, name, value]) => [name, value.trim()]));
  for (const name of required) if (!fields[name]) report(path, `Missing ${name}`);
  return { fields, body };
}

const legacySkills = new Set();
const codexManifest = JSON.parse(read(join(root, plugin, '.codex-plugin', 'plugin.json')));
const delegate = join(root, plugin, codexManifest.skills ?? 'skills', 'delegate', 'SKILL.md');
if (!existsSync(delegate)) report(delegate, 'Configured Codex skill entry point is missing');
for (const path of [...files('skills'), ...files(`${plugin}/skills`)].filter(path => /[/\\]SKILL.md$/i.test(path))) {
  const { fields } = frontmatter(path, ['description']);
  const name = fields.name ?? dirname(path).split(/[/\\]/).at(-1);
  if (name !== dirname(path).split(/[/\\]/).at(-1)) report(path, 'Skill name must match its directory');
  if (path.startsWith(join(root, 'skills'))) legacySkills.add(name);
}

const agents = new Set();
for (const path of files('agents')) {
  const { fields } = frontmatter(path, ['name', 'description', 'tools']);
  if (agents.has(fields.name)) report(path, 'Duplicate agent name');
  agents.add(fields.name);
  for (const skill of (fields.skills ?? '').replace(/^\[|\]$/g, '').split(',').map(name => name.trim()).filter(Boolean)) {
    if (!legacySkills.has(skill)) report(path, `Unknown skill ${skill}`);
  }
}

const commandDirs = process.argv[2] ? [process.argv[2]] : ['commands', `${plugin}/commands`];
for (const path of commandDirs.flatMap(files)) {
  const { fields, body } = frontmatter(path, ['description', 'disable-model-invocation', 'allowed-tools']);
  if (!['true', 'false'].includes(fields['disable-model-invocation'])) report(path, 'Invalid disable-model-invocation');
  if (!body.includes('$ARGUMENTS')) report(path, 'Missing slash-command arguments');
  const scripts = [...body.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/(scripts\/[\w-]+\.mjs)/g)];
  const routes = [...body.matchAll(/subagent_type:\s*["']agy:([\w-]+)["']/g)];
  if (!scripts.length && !routes.length) report(path, 'No runner or agent entry point');
  if (routes.length && !fields['allowed-tools']?.split(',').some(tool => tool.trim() === 'Agent')) report(path, 'Agent dispatch requires the Agent tool');
  for (const [, script] of scripts) if (!existsSync(join(root, script))) report(path, `Missing runner ${script}`);
  for (const [, name] of routes) if (!agents.has(name)) report(path, `Unknown agent ${name}`);
}

for (const path of [join(root, 'README.md'), ...files('docs'), ...files('skills'), ...files(`${plugin}/skills`)]) {
  for (const [, target] of read(path).matchAll(/\]\(([^\s#)]+)(?:#[^\s)]+)?\)/g)) {
    if (/^[\w+.-]+:/.test(target)) continue;
    if (!existsSync(resolve(dirname(path), target))) report(path, `Broken local link ${target}`);
  }
}

for (const error of errors) console.error(error);
if (errors.length) process.exitCode = 1;
else console.log('Agent entry points and local documentation links are valid');
