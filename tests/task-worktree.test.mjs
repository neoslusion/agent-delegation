import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from '../scripts/lib/fs.mjs';
import { runCommand } from '../scripts/lib/process.mjs';
import { runMain } from '../scripts/agent-runner.mjs';

const fake = join(import.meta.dirname, 'fixtures', 'fake-executor.mjs');

function initRepo() {
  const cwd = makeTempDir('wt-repo-');
  const dataRoot = makeTempDir('wt-data-');
  const git = args => {
    const res = runCommand('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    assert.equal(res.code, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  writeFileSync(join(cwd, 'README.md'), '# hello\n');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  // Leave an unrelated dirty file in the parent worktree to verify --worktree stays frictionless.
  writeFileSync(join(cwd, 'local-notes.txt'), 'uncommitted parent edit\n');
  return { cwd, dataRoot };
}

async function runCli(argv, { cwd, env }) {
  let out = '', err = '';
  const code = await runMain(argv, { cwd, env, out: { write: s => { out += s; } }, err: { write: s => { err += s; } } });
  return { code, out, err };
}

test('delegate --worktree isolates edits, reuses worktree on follow-up, diffs, and applies cleanly', async () => {
  const { cwd, dataRoot } = initRepo();
  const env = {
    ...process.env,
    AGENT_DELEGATION_DATA: dataRoot,
    AGENT_SESSION_ID: 'wt-session',
    CLAUDE_BINARY: fake,
    FAKE_EXECUTOR_MUTATION: JSON.stringify({ file: 'feature.txt', content: 'from worktree\n' }),
  };

  const delegated = await runCli(
    ['delegate', 'Implement the requested correction in feature.txt', '--executor', 'claude', '--approve-all', '--worktree', '--wait', '--json'],
    { cwd, env },
  );
  assert.equal(delegated.code, 0, delegated.err);
  const first = JSON.parse(delegated.out);
  assert.equal(first.status, 'completed');
  assert.ok(first.task.worktree?.worktreePath, 'worktree metadata should be stored on the task');
  assert.equal(existsSync(join(cwd, 'feature.txt')), false, 'parent working tree must stay untouched before apply');
  assert.equal(readFileSync(join(first.task.worktree.worktreePath, 'feature.txt'), 'utf8'), 'from worktree\n');
  assert.ok(first.task.result.changedFiles.includes('feature.txt'));

  // Follow-up should inherit and reuse the same active isolated worktree.
  const followEnv = {
    ...env,
    FAKE_EXECUTOR_MUTATION: JSON.stringify({ file: 'second.txt', content: 'from follow-up\n' }),
  };
  const followed = await runCli(
    ['follow-up', first.taskId, 'Implement the requested correction in second.txt', '--approve-all', '--wait', '--json'],
    { cwd, env: followEnv },
  );
  assert.equal(followed.code, 0, followed.err);
  const second = JSON.parse(followed.out);
  assert.equal(second.status, 'completed');
  assert.equal(second.task.worktree.worktreePath, first.task.worktree.worktreePath, 'follow-up must reuse the same worktree');

  const diff = await runCli(['diff', second.taskId, '--json'], { cwd, env });
  assert.equal(diff.code, 0, diff.err);
  const diffData = JSON.parse(diff.out);
  assert.equal(diffData.empty, false);
  assert.deepEqual(diffData.changedFiles.sort(), ['feature.txt', 'second.txt']);
  assert.match(diffData.diff, /from worktree/);
  assert.match(diffData.diff, /from follow-up/);

  const applied = await runCli(['apply', second.taskId, '--json'], { cwd, env });
  assert.equal(applied.code, 0, applied.err);
  const applyData = JSON.parse(applied.out);
  assert.equal(applyData.applied, true);
  assert.equal(applyData.cleaned, true);
  assert.equal(readFileSync(join(cwd, 'feature.txt'), 'utf8'), 'from worktree\n');
  assert.equal(readFileSync(join(cwd, 'second.txt'), 'utf8'), 'from follow-up\n');
  assert.equal(readFileSync(join(cwd, 'local-notes.txt'), 'utf8'), 'uncommitted parent edit\n');
  assert.equal(existsSync(first.task.worktree.worktreePath), false, 'worktree directory should be cleaned up');

  // Re-applying is idempotent.
  const appliedAgain = await runCli(['apply', second.taskId, '--json'], { cwd, env });
  assert.equal(appliedAgain.code, 0, appliedAgain.err);
  assert.equal(JSON.parse(appliedAgain.out).alreadyApplied, true);
});

test('discard removes a worktree task without modifying the parent checkout', async () => {
  const { cwd, dataRoot } = initRepo();
  const env = {
    ...process.env,
    AGENT_DELEGATION_DATA: dataRoot,
    AGENT_SESSION_ID: 'wt-discard',
    CLAUDE_BINARY: fake,
    FAKE_EXECUTOR_MUTATION: JSON.stringify({ file: 'unwanted.txt', content: 'discard me\n' }),
  };

  const delegated = await runCli(
    ['delegate', 'Implement the requested correction in unwanted.txt', '--executor', 'claude', '--approve-all', '--worktree', '--wait', '--json'],
    { cwd, env },
  );
  assert.equal(delegated.code, 0, delegated.err);
  const task = JSON.parse(delegated.out);
  const wtPath = task.task.worktree.worktreePath;
  assert.equal(existsSync(wtPath), true);

  const discarded = await runCli(['discard', task.taskId, '--json'], { cwd, env });
  assert.equal(discarded.code, 0, discarded.err);
  const data = JSON.parse(discarded.out);
  assert.equal(data.discarded, true);
  assert.equal(data.cleaned, true);
  assert.equal(existsSync(wtPath), false);
  assert.equal(existsSync(join(cwd, 'unwanted.txt')), false);
});
