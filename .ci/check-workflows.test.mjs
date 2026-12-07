import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { checkCommit, checkPush, git, pushedBranches, repositoryRoot, validatePolicy } from './check-workflows.mjs';
import { installHooks } from './install-hooks.mjs';

const sandbox = mkdtempSync(join(tmpdir(), 'ci-guard-test-'));
// Git hooks export local repository variables; fixture commands must not inherit
// them and accidentally operate on the checkout that launched this test suite.
const localGitNames = execFileSync('git', ['rev-parse', '--local-env-vars'], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim().split(/\r?\n/);
const inheritedGit = new Map(localGitNames.map(name => [name, process.env[name]]));
for (const name of localGitNames) delete process.env[name];
const original = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
process.env.GIT_CONFIG_GLOBAL = join(sandbox, 'global-config');
process.env.GIT_CONFIG_NOSYSTEM = '1';
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
after(() => {
  for (const [name, value] of inheritedGit) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  for (const [key, value] of [['GIT_CONFIG_GLOBAL', original.global], ['GIT_CONFIG_NOSYSTEM', original.system]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  assert.equal(dirname(resolve(sandbox)), resolve(tmpdir()));
  rmSync(sandbox, { recursive: true, force: true });
});

let next = 0;
function write(repo, path, contents) {
  const target = join(repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}
function commit(repo) {
  git(repo, ['add', '-A']);
  git(repo, ['-c', `core.hooksPath=${join(sandbox, 'empty-hooks')}`, 'commit', '-qm', 'fixture']);
  return git(repo, ['rev-parse', 'HEAD']).trim();
}
function fixture(workflows = { '.github/workflows/ci.yml': 'on: workflow_dispatch\njobs: {}\n' }) {
  const repo = join(sandbox, `repo-${++next}`);
  mkdirSync(repo);
  git(repo, ['init', '-q', '--initial-branch=main']);
  git(repo, ['config', 'user.name', 'Local guard tests']);
  git(repo, ['config', 'user.email', 'local-guard@example.invalid']);
  git(repo, ['config', 'commit.gpgSign', 'false']);
  const approved = {};
  for (const [path, contents] of Object.entries(workflows)) {
    write(repo, path, contents);
    approved[path] = git(repo, ['hash-object', path]).trim();
  }
  write(repo, '.ci/workflows.json', JSON.stringify({ schemaVersion: 1, workflows: approved }));
  return { repo, head: commit(repo), approved };
}
function update(sha, remote = 'refs/heads/main', local = remote) {
  return `${local} ${sha} ${remote} ${'0'.repeat(40)}\n`;
}

test('approved manual workflow and an explicit no-workflow baseline pass', () => {
  const one = fixture();
  assert.equal(checkCommit(one.repo).workflowCount, 1);
  const empty = fixture({});
  assert.equal(checkCommit(empty.repo).workflowCount, 0);
});

test('temp Git fixtures stay isolated when launched with an inherited hook environment', () => {
  const host = fixture();
  const env = { ...process.env, GIT_DIR: join(host.repo, '.git'), GIT_WORK_TREE: host.repo,
    GIT_INDEX_FILE: join(host.repo, '.git/index'), GIT_COMMON_DIR: join(host.repo, '.git') };
  // Start an independent runner, not a worker using its parent's test protocol.
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(process.execPath, ['--test', '--test-name-pattern=approved manual workflow', fileURLToPath(import.meta.url)], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env,
  });
  assert.match(output, /approved manual workflow/);
  assert.equal(git(host.repo, ['rev-parse', 'HEAD']).trim(), host.head);
  assert.equal(git(host.repo, ['status', '--porcelain']), '');
});

test('new, modified, deleted and renamed workflows fail closed', () => {
  for (const operation of ['new', 'modified', 'deleted', 'renamed']) {
    const { repo } = fixture();
    const path = '.github/workflows/ci.yml';
    if (operation === 'new') write(repo, '.github/workflows/extra.yaml', 'on: push\n');
    if (operation === 'modified') write(repo, path, 'on: push\n');
    if (operation === 'deleted' || operation === 'renamed') rmSync(join(repo, path));
    if (operation === 'renamed') write(repo, '.github/workflows/renamed.yaml', 'on: workflow_dispatch\n');
    commit(repo);
    assert.throws(() => checkCommit(repo), /Unapproved workflow|Changed workflow|Approved workflow is missing/, operation);
  }
});

test('missing, malformed and unsupported policies are denied without printing contents', () => {
  const { repo } = fixture();
  rmSync(join(repo, '.ci/workflows.json'));
  commit(repo);
  assert.throws(() => checkCommit(repo), /Missing or unreadable/);
  write(repo, '.ci/workflows.json', 'private-content-is-not-json');
  commit(repo);
  assert.throws(() => checkCommit(repo), error => /Malformed JSON/.test(error.message) && !error.message.includes('private-content'));
  for (const policy of [
    { schemaVersion: 2, workflows: {} },
    { schemaVersion: 1, workflows: [], extra: true },
    { schemaVersion: 1, workflows: { 'outside/ci.yml': 'a'.repeat(40) } },
    { schemaVersion: 1, workflows: { '.github/workflows/ci.yml': 'not-a-blob' } },
  ]) assert.throws(() => validatePolicy(policy), /Malformed|Unsupported/);
});

test('reads approved policy and workflow files from the pushed commit, never the working tree', () => {
  const { repo, head } = fixture();
  write(repo, '.github/workflows/ci.yml', 'on: push\n');
  const changed = commit(repo);
  const changedBlob = git(repo, ['rev-parse', `${changed}:.github/workflows/ci.yml`]).trim();
  write(repo, '.ci/workflows.json', JSON.stringify({ schemaVersion: 1, workflows: { '.github/workflows/ci.yml': changedBlob } }));
  assert.throws(() => checkPush(repo, update(changed)), /Changed workflow/);
  git(repo, ['reset', '--hard', head]);
  assert.throws(() => checkPush(repo, update(changed)), /Changed workflow/);
  assert.equal(checkPush(repo, update(head))[0].commit, head);
});

test('every unique branch SHA is checked, including several branches in one push', () => {
  const { repo, head } = fixture();
  write(repo, '.github/workflows/ci.yml', 'on: pull_request\n');
  const bad = commit(repo);
  assert.deepEqual(pushedBranches(update(head) + update(head, 'refs/heads/other')), [head]);
  assert.equal(checkPush(repo, update(head) + update(head, 'refs/heads/other')).length, 1);
  assert.throws(() => checkPush(repo, update(head) + update(bad, 'refs/heads/other')), /Changed workflow/);
  assert.throws(() => pushedBranches('bad input\n'), /Malformed pre-push/);
  assert.throws(() => pushedBranches(update('not-a-sha')), /Unsupported branch update/);
});

test('tags, deletion refs and empty input need no policy or commit', () => {
  const { repo } = fixture();
  rmSync(join(repo, '.ci/workflows.json'));
  const bad = commit(repo);
  assert.deepEqual(checkPush(repo, update(bad, 'refs/tags/v1.0.0')), []);
  assert.deepEqual(checkPush(repo, update('0'.repeat(40), 'refs/heads/old', '(delete)')), []);
  assert.deepEqual(checkPush(repo, '\n'), []);
});

test('CLI checks HEAD, accepts explicit safe commit refs and rejects option-shaped refs', () => {
  const { repo, head } = fixture();
  const guard = fileURLToPath(new URL('./check-workflows.mjs', import.meta.url));
  const invoke = args => execFileSync(process.execPath, [guard, ...args], { cwd: repo, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  assert.match(invoke([]), /Workflow policy passed/);
  assert.match(invoke(['--ref', head]), /Workflow policy passed/);
  assert.throws(() => invoke(['--ref', '--help']), error => error.status === 1 && /Cannot resolve/.test(String(error.stderr)));
});

test('installer opts in locally and is idempotent', () => {
  const { repo } = fixture({});
  write(repo, '.githooks/pre-push', '#!/bin/sh\nexit 0\n');
  assert.equal(installHooks(repo).installed, true);
  assert.equal(git(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.githooks');
  assert.equal(installHooks(repo).installed, true);
});

test('installer preserves custom hooks, custom config and configured Husky', () => {
  for (const kind of ['native', 'config', 'empty-config', 'husky']) {
    const { repo } = fixture({});
    write(repo, '.githooks/pre-push', '#!/bin/sh\nexit 0\n');
    if (kind === 'native') write(repo, '.git/hooks/pre-commit', 'custom hook content');
    if (kind === 'config') git(repo, ['config', '--local', 'core.hooksPath', 'custom-hooks']);
    if (kind === 'empty-config') git(repo, ['config', '--local', 'core.hooksPath', '']);
    if (kind === 'husky') git(repo, ['config', '--local', 'core.hooksPath', '.husky/_']);
    if (kind === 'husky') assert.equal(installHooks(repo).installed, false);
    else assert.throws(() => installHooks(repo), /Existing .*preserved/);
    if (kind === 'native') {
      assert.equal(readFileSync(join(repo, '.git/hooks/pre-commit'), 'utf8'), 'custom hook content');
      assert.throws(() => git(repo, ['config', '--local', '--get', 'core.hooksPath']));
    } else {
      assert.equal(git(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(),
        kind === 'config' ? 'custom-hooks' : kind === 'empty-config' ? '' : '.husky/_');
    }
  }
});

test('root lookup and installation work inside a linked Git worktree', () => {
  const { repo } = fixture({});
  write(repo, '.githooks/pre-push', '#!/bin/sh\nexit 0\n');
  commit(repo);
  const worktree = join(sandbox, `worktree-${next}`);
  git(repo, ['worktree', 'add', '-q', '-b', 'guard-worktree', worktree]);
  mkdirSync(join(worktree, 'nested'));
  assert.equal(resolve(repositoryRoot(join(worktree, 'nested'))), resolve(worktree));
  assert.equal(installHooks(join(worktree, 'nested')).installed, true);
  assert.equal(checkCommit(worktree).workflowCount, 0);
  assert.ok(existsSync(join(worktree, '.githooks/pre-push')));
});
