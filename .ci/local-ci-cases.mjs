// Explicitly named test entry point so repositories with custom discovery stay intact.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { commandFor, localCheckEnvironment, validateConfig, verifyLocal } from './verify-local.mjs';

const source = dirname(fileURLToPath(import.meta.url));
const quiet = () => {};
const zero = '0'.repeat(40);
const profile = steps => ({ schemaVersion: 1, setup: ['Use locked project dependencies.'], steps });
const defaultStep = { name: 'Fixture app check', command: 'node', args: ['check.mjs'] };

function runGit(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture(t, script = "import {writeFileSync} from 'node:fs'; writeFileSync('.local-ci-ran', 'checked');", steps = [defaultStep]) {
  const parent = resolve(tmpdir());
  const repo = mkdtempSync(join(parent, 'local-ci-verification-'));
  t.after(() => {
    // Only remove this test's freshly-created direct child of the OS temp directory.
    assert.equal(dirname(resolve(repo)), parent);
    assert.ok(basename(repo).startsWith('local-ci-verification-'));
    rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
  });
  runGit(repo, ['init', '-b', 'main']);
  runGit(repo, ['config', 'user.name', 'Local CI test']);
  runGit(repo, ['config', 'user.email', 'local-ci-test@example.invalid']);
  runGit(repo, ['config', 'core.autocrlf', 'false']);
  mkdirSync(join(repo, '.ci'));
  for (const name of ['verify-local.mjs', 'check-workflows.mjs']) copyFileSync(join(source, name), join(repo, '.ci', name));
  writeFileSync(join(repo, '.ci', 'workflows.json'), JSON.stringify({ schemaVersion: 1, workflows: {} }));
  writeFileSync(join(repo, '.ci', 'local-ci.json'), JSON.stringify(profile(steps)));
  writeFileSync(join(repo, '.gitignore'), '.local-ci-ran\n');
  writeFileSync(join(repo, 'README.md'), 'Fixture app\n');
  writeFileSync(join(repo, 'check.mjs'), script);
  runGit(repo, ['add', '.ci', '.gitignore', 'README.md', 'check.mjs']);
  runGit(repo, ['commit', '-m', 'fixture baseline']);
  return { repo, sha: runGit(repo, ['rev-parse', 'HEAD']) };
}

function push(sha, ref = 'refs/heads/feature') {
  return `${ref} ${sha} ${ref} ${zero}\n`;
}

test('a manual verification executes a real app command against committed configuration', t => {
  const { repo, sha } = fixture(t);
  const result = verifyLocal({ repo, log: quiet });
  assert.equal(result.checked, true);
  assert.deepEqual(result.commits, [sha]);
  assert.equal(readFileSync(join(repo, '.local-ci-ran'), 'utf8'), 'checked');
});

test('pushing multiple refs at the same HEAD runs the suite once', t => {
  const { repo, sha } = fixture(t, "import{existsSync,readFileSync,writeFileSync}from'node:fs';const p='.local-ci-ran';writeFileSync(p,String((existsSync(p)?Number(readFileSync(p,'utf8')):0)+1));");
  verifyLocal({ repo, prePush: true, input: push(sha) + push(sha, 'refs/heads/another'), log: quiet });
  assert.equal(readFileSync(join(repo, '.local-ci-ran'), 'utf8'), '1');
});

test('a different committed branch tip cannot borrow checks from the current checkout', t => {
  const { repo, sha } = fixture(t);
  writeFileSync(join(repo, 'README.md'), 'Later app version\n');
  runGit(repo, ['add', 'README.md']);
  runGit(repo, ['commit', '-m', 'newer checkout']);
  assert.throws(() => verifyLocal({ repo, prePush: true, input: push(sha), log: quiet }), /different branch|old commit/);
  assert.equal(existsSync(join(repo, '.local-ci-ran')), false);
});

test('tracked edits block verification before app commands execute', t => {
  const { repo } = fixture(t);
  writeFileSync(join(repo, 'README.md'), 'Uncommitted edit\n');
  assert.throws(() => verifyLocal({ repo, log: quiet }), /clean checkout/);
  assert.equal(existsSync(join(repo, '.local-ci-ran')), false);
});

test('untracked app inputs also block verification', t => {
  const { repo } = fixture(t);
  writeFileSync(join(repo, 'new-input.js'), 'export const unverified = true;\n');
  assert.throws(() => verifyLocal({ repo, log: quiet }), /clean checkout/);
});

test('an actual application failure stops the suite and propagates a failure', t => {
  const { repo } = fixture(t, 'process.exit(7);');
  assert.throws(() => verifyLocal({ repo, log: quiet }), /exit code 7/);
});

test('commands that modify the tested source cannot certify the old commit', t => {
  const { repo } = fixture(t, "import{appendFileSync}from'node:fs';appendFileSync('README.md','changed by check');");
  assert.throws(() => verifyLocal({ repo, log: quiet }), /clean checkout/);
});

test('workflow-policy failures stop the app suite before it runs', t => {
  const { repo } = fixture(t);
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(repo, '.github', 'workflows', 'unexpected.yml'), 'name: unexpected\non: push\n');
  runGit(repo, ['add', '.github/workflows/unexpected.yml']);
  runGit(repo, ['commit', '-m', 'unapproved workflow']);
  assert.throws(() => verifyLocal({ repo, log: quiet }), /Unapproved workflow/);
  assert.equal(existsSync(join(repo, '.local-ci-ran')), false);
});

test('tag-only and deletion-only updates do not obstruct release publication', t => {
  const { repo, sha } = fixture(t);
  const input = `refs/tags/v1 ${sha} refs/tags/v1 ${zero}\n(delete) ${zero} refs/heads/old ${sha}\n`;
  assert.equal(verifyLocal({ repo, prePush: true, input, log: quiet }).checked, false);
  assert.equal(existsSync(join(repo, '.local-ci-ran')), false);
});

test('empty and malformed profiles fail instead of silently skipping application checks', () => {
  assert.throws(() => validateConfig(profile([])), /at least one real check/);
  assert.throws(() => validateConfig(profile([{ ...defaultStep, env: null }])), /Invalid local check/);
  assert.throws(() => validateConfig(profile([{ ...defaultStep, command: 'npm run lint' }])), /Invalid local check/);
});

test('working directories cannot escape the checkout', t => {
  const { repo } = fixture(t, undefined, [{ ...defaultStep, cwd: '..' }]);
  assert.throws(() => verifyLocal({ repo, log: quiet }), /inside the checkout/);
});

test('hook-local Git variables are removed from child check environments', t => {
  const { repo } = fixture(t);
  const env = localCheckEnvironment(repo, { GIT_DIR: 'wrong', GIT_INDEX_FILE: 'wrong', APP_SETTING: 'kept', CUSTOM_PROVIDER_SECRET: 'fixture-value' });
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_INDEX_FILE, undefined);
  assert.equal(env.APP_SETTING, 'kept');
  assert.equal(env.CUSTOM_PROVIDER_SECRET, '');
  assert.equal(env.CONVEX_DEPLOY_KEY, '');
  assert.equal(env.OPENAI_API_KEY, '');
});

test('the real Git pre-push hook permits verified branches and blocks a failing update', t => {
  const { repo, sha } = fixture(t);
  const remoteParent = resolve(tmpdir());
  const remote = mkdtempSync(join(remoteParent, 'local-ci-verification-'));
  t.after(() => {
    assert.equal(dirname(resolve(remote)), remoteParent);
    assert.ok(basename(remote).startsWith('local-ci-verification-'));
    rmSync(remote, { recursive: true, force: true, maxRetries: 3 });
  });
  runGit(remote, ['init', '--bare']);
  mkdirSync(join(repo, '.githooks'));
  writeFileSync(join(repo, '.githooks', 'pre-push'), '#!/bin/sh\nset -eu\ncd "$(git rev-parse --show-toplevel)"\nexec node .ci/verify-local.mjs --pre-push\n', { mode: 0o755 });
  runGit(repo, ['add', '.githooks/pre-push']);
  runGit(repo, ['commit', '-m', 'install fixture hook']);
  runGit(repo, ['config', 'core.hooksPath', '.githooks']);
  runGit(repo, ['push', remote, 'HEAD:refs/heads/main']);
  const verified = runGit(repo, ['rev-parse', 'HEAD']);
  assert.notEqual(verified, sha);
  assert.equal(runGit(remote, ['rev-parse', 'refs/heads/main']), verified);
  assert.equal(readFileSync(join(repo, '.local-ci-ran'), 'utf8'), 'checked');
  writeFileSync(join(repo, 'check.mjs'), 'process.exit(7);\n');
  runGit(repo, ['add', 'check.mjs']);
  runGit(repo, ['commit', '-m', 'failing fixture app']);
  assert.throws(() => runGit(repo, ['push', remote, 'HEAD:refs/heads/main']));
  assert.equal(runGit(remote, ['rev-parse', 'refs/heads/main']), verified);
  runGit(repo, ['tag', 'release-fixture']);
  runGit(repo, ['push', remote, 'refs/tags/release-fixture']);
  assert.equal(runGit(remote, ['rev-parse', 'refs/tags/release-fixture']), runGit(repo, ['rev-parse', 'HEAD']));
});

test('Windows package manager entry points reject shell interpolation', () => {
  const result = commandFor({ ...defaultStep, command: 'npm', args: ['run', 'typecheck'] }, 'win32');
  assert.equal(result.command, 'npm.cmd');
  assert.equal(result.shell, true);
  assert.throws(() => commandFor({ ...defaultStep, command: 'npm', args: ['run', 'x&bad'] }, 'win32'), /shell argument/);
});
