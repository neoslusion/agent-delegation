import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from '../scripts/lib/fs.mjs';
import { probeOpencodeCatalog } from '../scripts/lib/provider-readiness.mjs';

// A fake `opencode` binary that answers --version, models and `api model.list`
// from an injected scenario, so the probe is exercised without the real service.
const FAKE_BINARY = [
  'const args = process.argv.slice(2);',
  'const scenario = JSON.parse(process.env.FAKE_OPENCODE_SCENARIO || "{}");',
  'if (args[0] === "--version") { console.log("fake opencode 1"); process.exit(0); }',
  'if (args[0] === "models") {',
  '  if (scenario.modelsFail) { console.error("catalog unavailable"); process.exit(3); }',
  '  process.stdout.write((scenario.models || []).join("\\n") + "\\n");',
  '  process.exit(0);',
  '}',
  'if (args[0] === "api" && args[1] === "model.list") {',
  '  if (scenario.variantsFail) { console.error("service offline"); process.exit(7); }',
  '  if (scenario.variantsMalformed) { process.stdout.write("not json"); process.exit(0); }',
  '  process.stdout.write(JSON.stringify({ data: scenario.modelList || [] }));',
  '  process.exit(0);',
  '}',
  'process.exit(0);',
].join('\n');

function fixture(scenario = {}) {
  const cwd = makeTempDir('opencode-efforts-');
  const binary = join(cwd, 'fake-opencode.mjs');
  writeFileSync(binary, FAKE_BINARY);
  return { binary, cwd, env: { ...process.env, FAKE_OPENCODE_SCENARIO: JSON.stringify(scenario) } };
}

const model = (providerID, modelID, variants) => ({ providerID, modelID, id: modelID,
  variants: variants.map(id => ({ id, settings: { reasoningEffort: id } })) });

test('OpenCode variants are parsed into efforts per model, in the order OpenCode lists them', async () => {
  const scenario = {
    models: ['opencode/alpha', 'opencode-go/beta', 'mistral/gamma'],
    modelList: [
      model('opencode', 'alpha', ['none', 'low', 'high']),
      model('opencode-go', 'beta', ['minimal', 'medium', 'max', 'xhigh']),
    ],
  };
  const c = fixture(scenario);
  const report = await probeOpencodeCatalog(c.binary, { ...c, timeoutMs: 3000 });
  assert.deepEqual(report.models.map(item => item.id), scenario.models);
  assert.deepEqual(report.models.map(item => item.efforts), [
    ['none', 'low', 'high'],
    ['minimal', 'medium', 'max', 'xhigh'],
    [], // a model absent from model.list keeps empty efforts
  ]);
  assert.doesNotMatch(report.hint, /could not be read/);
});

test('a failing variants call keeps the ids, leaves efforts empty and adds a hint', async () => {
  const c = fixture({ models: ['opencode/alpha', 'opencode-go/beta'], variantsFail: true });
  const report = await probeOpencodeCatalog(c.binary, { ...c, timeoutMs: 3000 });
  assert.deepEqual(report.models.map(item => item.id), ['opencode/alpha', 'opencode-go/beta']);
  assert.deepEqual(report.models.map(item => item.efforts), [[], []]);
  assert.match(report.hint, /efforts could not be read.*service offline/);
});

test('a model without variants gets empty efforts while models with variants are filled', async () => {
  const c = fixture({ models: ['opencode/alpha', 'opencode/plain'], modelList: [
    model('opencode', 'alpha', ['low', 'high']),
    model('opencode', 'plain', []),
  ] });
  const report = await probeOpencodeCatalog(c.binary, { ...c, timeoutMs: 3000 });
  assert.deepEqual(report.models.find(item => item.id === 'opencode/alpha').efforts, ['low', 'high']);
  assert.deepEqual(report.models.find(item => item.id === 'opencode/plain').efforts, []);
});

test('a malformed variants response does not fail the probe and adds a hint', async () => {
  const c = fixture({ models: ['opencode/alpha'], variantsMalformed: true });
  const report = await probeOpencodeCatalog(c.binary, { ...c, timeoutMs: 3000 });
  assert.deepEqual(report.models.map(item => item.id), ['opencode/alpha']);
  assert.deepEqual(report.models[0].efforts, []);
  assert.match(report.hint, /efforts could not be read.*unexpected response/);
});
