import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { cleanupProjection, createProjection, crossDrive, verifyProjection } from './build-next.mjs';

function fixture(t) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'local-next-build-test-'));
  t.after(() => {
    assert.equal(dirname(base), realpathSync(tmpdir()));
    assert.ok(base.includes('local-next-build-test-'));
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  const repo = join(base, 'repo');
  const modules = join(base, 'deps/node_modules');
  mkdirSync(join(repo, 'app'), { recursive: true });
  mkdirSync(join(modules, '@local'), { recursive: true });
  mkdirSync(join(modules, 'external'), { recursive: true });
  writeFileSync(join(modules, 'external/index.js'), 'export const installed = true;\n');
  writeFileSync(join(repo, '.gitignore'), '.env.local\nnode_modules/\n');
  writeFileSync(join(repo, 'package.json'), '{"private":true,"workspaces":["app"]}\n');
  writeFileSync(join(repo, 'app/package.json'), '{"name":"@local/app","scripts":{"build":"next build"}}\n');
  writeFileSync(join(repo, 'app/source.js'), 'export const committed = true;\n');
  writeFileSync(join(repo, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n');
  writeFileSync(join(repo, '.env.local'), 'PRIVATE_FIXTURE_VALUE=must-not-copy\n');
  const git = args => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Local build test']);
  git(['config', 'user.email', 'local-build@example.invalid']);
  git(['config', 'core.autocrlf', 'false']);
  git(['add', '.gitignore', 'package.json', 'app', 'tsconfig.json']);
  git(['commit', '-m', 'tracked fixture']);
  const stale = join(base, 'stale-app');
  mkdirSync(stale);
  writeFileSync(join(stale, 'source.js'), 'stale code must not be imported\n');
  symlinkSync(stale, join(modules, '@local/app'), 'junction');
  return { base, repo, modules, sha: git(['rev-parse', 'HEAD']) };
}

test('cross-drive fallback is specific to Windows and different physical drives', () => {
  assert.equal(crossDrive('C:/repo', 'D:/deps/node_modules/next', 'win32'), true);
  assert.equal(crossDrive('C:/repo', 'c:/deps/node_modules/next', 'win32'), false);
  assert.equal(crossDrive('/repo', '/deps/node_modules/next', 'linux'), false);
});

test('projection copies exact committed blobs and excludes ignored dotenv files', t => {
  const { repo, modules, sha } = fixture(t);
  writeFileSync(join(repo, 'app/source.js'), 'uncommitted fixture edit\n');
  const projection = createProjection(realpathSync(repo), sha, [{ path: realpathSync(modules), relative: '' }]);
  assert.equal(projection.root.split(/[\\/]/).some(part => part.toLowerCase() === 'node_modules'), false);
  assert.equal(readFileSync(join(projection.root, 'app/source.js'), 'utf8'), 'export const committed = true;\n');
  assert.equal(existsSync(join(projection.root, '.env.local')), false);
  assert.equal(projection.files.length, 5);
  verifyProjection(projection);
  cleanupProjection(projection);
  assert.equal(existsSync(projection.root), false);
  assert.equal(readFileSync(join(modules, 'external/index.js'), 'utf8'), 'export const installed = true;\n');
});

test('workspace links bind projected committed source and tracked drift fails', t => {
  const { repo, modules, sha } = fixture(t);
  const projection = createProjection(realpathSync(repo), sha, [{ path: realpathSync(modules), relative: '' }]);
  assert.equal(realpathSync(join(projection.root, 'node_modules/@local/app')), realpathSync(join(projection.root, 'app')));
  writeFileSync(join(projection.root, 'tsconfig.json'), '{}\n');
  assert.throws(() => verifyProjection(projection), /changed tracked source tsconfig/);
  cleanupProjection(projection);
});

test('replacement refs cannot substitute different source for the committed SHA', t => {
  const { repo, modules, sha } = fixture(t);
  const git = args => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  writeFileSync(join(repo, 'app/source.js'), 'replacement commit must not be projected\n');
  git(['add', 'app/source.js']);
  git(['commit', '-m', 'replacement fixture']);
  const replacement = git(['rev-parse', 'HEAD']);
  git(['replace', sha, replacement]);
  const projection = createProjection(realpathSync(repo), sha, [{ path: realpathSync(modules), relative: '' }]);
  assert.equal(readFileSync(join(projection.root, 'app/source.js'), 'utf8'), 'export const committed = true;\n');
  cleanupProjection(projection);
});

test('cleanup refuses a directory that the projection did not freshly create', t => {
  const { repo } = fixture(t);
  assert.throws(() => cleanupProjection({ root: resolve(repo), cache: dirname(repo), files: [], links: [] }), /Refusing cleanup/);
  assert.equal(existsSync(join(repo, 'package.json')), true);
});
