import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from '../scripts/lib/fs.mjs';
import { resolveStateRoot, upsertJob, mutateJob, readJobFile } from '../scripts/lib/state.mjs';

const OLD = '2020-01-01T00:00:00.000Z';
const FUTURE = '2030-01-01T00:00:00.000Z';

function newRoot() {
  return resolveStateRoot(makeTempDir('state-updated-at-'), 'slug');
}

function seed(root, id) {
  upsertJob(root, { id, status: 'queued', title: id, updatedAt: OLD });
}

test('mutateJob stamps a newer updatedAt when only status changes', () => {
  const root = newRoot();
  seed(root, 'task-mutate');
  assert.equal(readJobFile(root, 'task-mutate').updatedAt, OLD);

  const next = mutateJob(root, 'task-mutate', current => ({ ...current, status: 'running' }));
  assert.equal(next.status, 'running');

  const after = readJobFile(root, 'task-mutate');
  assert.notEqual(after.updatedAt, OLD, 'updatedAt must move on a status-only write');
  assert.ok(Date.parse(after.updatedAt) > Date.parse(OLD));
});

test('mutateJob keeps an explicitly different updatedAt from the caller', () => {
  const root = newRoot();
  seed(root, 'task-mutate-explicit');
  mutateJob(root, 'task-mutate-explicit', current => ({
    ...current, status: 'completed', updatedAt: FUTURE,
  }));
  assert.equal(readJobFile(root, 'task-mutate-explicit').updatedAt, FUTURE);
});

test('upsertJob stamps a newer updatedAt when updating an existing record', () => {
  const root = newRoot();
  seed(root, 'task-upsert');
  upsertJob(root, { id: 'task-upsert', status: 'completed', updatedAt: OLD });

  const after = readJobFile(root, 'task-upsert');
  assert.equal(after.status, 'completed');
  assert.notEqual(after.updatedAt, OLD, 'updatedAt must move on an update to an existing job');
  assert.ok(Date.parse(after.updatedAt) > Date.parse(OLD));
});

test('upsertJob keeps an explicitly different updatedAt for an existing record', () => {
  const root = newRoot();
  seed(root, 'task-upsert-explicit');
  upsertJob(root, { id: 'task-upsert-explicit', status: 'completed', updatedAt: FUTURE });
  assert.equal(readJobFile(root, 'task-upsert-explicit').updatedAt, FUTURE);
});

test('upsertJob keeps the supplied updatedAt when there is no existing file', () => {
  const root = newRoot();
  upsertJob(root, { id: 'task-new', status: 'queued', updatedAt: OLD });
  assert.equal(readJobFile(root, 'task-new').updatedAt, OLD);
});
