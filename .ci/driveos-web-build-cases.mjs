import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { buildDriveosWeb, compileShared, sharedBuildPlan } from './build-driveos-web.mjs';
import { crossDrive } from './build-next.mjs';

function removeOwned(root, parent, prefix) {
  assert.equal(path.dirname(root), fs.realpathSync(parent));
  assert.ok(path.basename(root).startsWith(prefix));
  assert.equal(fs.realpathSync(root), root);
  const unlink = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) fs.unlinkSync(filename);
      else if (entry.isDirectory()) unlink(filename);
    }
  };
  unlink(root);
  fs.rmSync(root, { recursive: true, force: true });
}
function fixture(t) {
  const local = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp') : os.tmpdir();
  const sourceParent = fs.realpathSync(local);
  const installedCompiler = fs.realpathSync(createRequire(import.meta.url).resolve('typescript/package.json'));
  const depsParent = fs.realpathSync(path.resolve(path.dirname(installedCompiler), '../..'));
  const repo = fs.mkdtempSync(path.join(sourceParent, 'driveos-web-source-'));
  const deps = fs.mkdtempSync(path.join(depsParent, '.driveos-web-fixture-'));
  t.after(() => {
    removeOwned(repo, sourceParent, 'driveos-web-source-');
    removeOwned(deps, depsParent, '.driveos-web-fixture-');
  });
  const write = (root, file, contents) => {
    const filename = path.join(root, file);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, contents);
  };
  write(repo, 'package.json', JSON.stringify({ private: true, workspaces: ['packages/*', 'apps/*'] }));
  write(repo, '.gitignore', 'node_modules/\npackages/shared/dist/\nnext-invoked.flag\n');
  write(repo, 'apps/web/package.json', JSON.stringify({ name: 'fixture-web', scripts: { build: 'next build' } }));
  write(repo, 'packages/shared/package.json', JSON.stringify({
    name: '@driveos/shared', type: 'module', main: 'dist/index.js', scripts: { build: 'tsc' },
  }));
  const config = { compilerOptions: { rootDir: './src', outDir: './dist', declaration: true } };
  write(repo, 'packages/shared/tsconfig.json', JSON.stringify(config));
  write(repo, 'packages/shared/src/index.ts', "export const marker = 'CURRENT_COMMITTED_SOURCE';\n");
  write(repo, 'packages/shared/dist/index.js', 'OLD_IGNORED_DIST_MUST_NOT_BE_COPIED\n');
  write(deps, 'node_modules/typescript/package.json', '{"name":"typescript","version":"0.0.0"}');
  write(deps, 'node_modules/typescript/bin/tsc', [
    "const fs=require('node:fs');",
    "if(process.env.FIXTURE_COMPILE_MODE==='fail')process.exit(7);",
    "const args=process.argv.slice(2);",
    "if(JSON.stringify(args)!==JSON.stringify(['--project','tsconfig.json','--rootDir','./src','--outDir','./dist','--incremental','false']))throw Error('Unsafe compiler options');",
    "if(fs.existsSync('dist/index.js'))throw Error('Ignored output was copied');",
    "fs.mkdirSync('dist',{recursive:true});",
    "fs.writeFileSync('dist/index.js',fs.readFileSync('src/index.ts'));",
    "if(process.env.FIXTURE_COMPILE_MODE==='mutate')fs.writeFileSync('src/index.ts','mutated source');",
  ].join('\n'));
  write(deps, 'node_modules/next/package.json', '{"name":"next","version":"0.0.0"}');
  write(deps, 'node_modules/next/dist/bin/next', [
    "const fs=require('node:fs');",
    "const filename=require.resolve('@driveos/shared',{paths:[process.cwd()]});",
    "const code=fs.readFileSync(filename,'utf8');",
    "if(!code.includes('CURRENT_COMMITTED_SOURCE'))throw Error('Next saw stale shared output');",
    "fs.writeFileSync(process.env.NEXT_FIXTURE_MARKER,code);",
  ].join('\n'));
  fs.mkdirSync(path.join(deps, 'node_modules/@driveos'));
  fs.symlinkSync(path.join(repo, 'packages/shared'), path.join(deps, 'node_modules/@driveos/shared'), 'junction');
  fs.symlinkSync(path.join(deps, 'node_modules'), path.join(repo, 'node_modules'), 'junction');
  const git = args => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
  git(['init', '-q']);
  git(['-c', 'core.autocrlf=false', 'add', '.']);
  git(['-c', 'user.name=Build fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'tracked source']);
  return { repo, deps, config, git, write, marker: path.join(repo, 'next-invoked.flag') };
}
function projected(t, check) {
  const state = fixture(t);
  if (!crossDrive(state.repo, state.deps)) {
    t.skip('Actual cross-drive integration requires Windows source and installed dependencies on different volumes.');
    return;
  }
  const original = process.cwd();
  process.chdir(state.repo);
  try { check(state); } finally { process.chdir(original); }
}
const environment = (marker, mode) => ({
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CI: '1',
  NEXT_FIXTURE_MARKER: marker, ...(mode ? { FIXTURE_COMPILE_MODE: mode } : {}),
});
test('shared compilation fixes all output paths and refuses external output/extends', t => {
  const f = fixture(t);
  assert.deepEqual(sharedBuildPlan(f.repo).args.slice(1), [
    '--project', 'tsconfig.json', '--rootDir', './src', '--outDir', './dist', '--incremental', 'false',
  ]);
  for (const unsafe of [
    { extends: '../outside.json' },
    { compilerOptions: { outDir: '../../outside' } },
    { compilerOptions: { outFile: '../outside.js' } },
    { compilerOptions: { declarationDir: '../outside' } },
    { compilerOptions: { tsBuildInfoFile: '../outside' } },
    { compilerOptions: { composite: true } },
  ]) {
    f.write(f.repo, 'packages/shared/tsconfig.json', JSON.stringify(unsafe));
    assert.throws(() => sharedBuildPlan(f.repo), /Unsafe or unsupported/);
  }
});
test('Next sees freshly compiled projected shared source, never ignored checkout dist', t => projected(t, f => {
  assert.equal(buildDriveosWeb(environment(f.marker)), 0);
  assert.match(fs.readFileSync(f.marker, 'utf8'), /CURRENT_COMMITTED_SOURCE/);
  assert.equal(fs.readFileSync(path.join(f.repo, 'packages/shared/dist/index.js'), 'utf8'), 'OLD_IGNORED_DIST_MUST_NOT_BE_COPIED\n');
  assert.equal(f.git(['status', '--porcelain']).trim(), '');
}));
test('failed preparation stops before Next and preserves the original checkout', t => projected(t, f => {
  assert.throws(() => buildDriveosWeb(environment(f.marker, 'fail')), /Shared source compilation failed/);
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal(f.git(['status', '--porcelain']).trim(), '');
}));
test('compiler source mutation is detected before Next starts', t => projected(t, f => {
  assert.throws(() => buildDriveosWeb(environment(f.marker, 'mutate')), /changed tracked source/);
  assert.equal(fs.existsSync(f.marker), false);
  assert.match(fs.readFileSync(path.join(f.repo, 'packages/shared/src/index.ts'), 'utf8'), /CURRENT_COMMITTED_SOURCE/);
}));
test('dirty committed inputs fail before compilation or Next starts', t => {
  const f = fixture(t);
  f.write(f.repo, 'packages/shared/src/index.ts', 'uncommitted edit');
  const original = process.cwd();
  process.chdir(f.repo);
  try {
    assert.throws(() => buildDriveosWeb(environment(f.marker)), /same clean committed candidate/);
    assert.equal(fs.existsSync(f.marker), false);
    assert.equal(fs.readFileSync(path.join(f.repo, 'packages/shared/dist/index.js'), 'utf8'), 'OLD_IGNORED_DIST_MUST_NOT_BE_COPIED\n');
  } finally { process.chdir(original); }
});
test('dangling generated-output junctions fail before the compiler starts', t => {
  const f = fixture(t);
  const output = path.join(f.repo, 'packages/shared/dist');
  fs.unlinkSync(path.join(output, 'index.js'));
  fs.rmdirSync(output);
  fs.symlinkSync(path.join(f.repo, 'missing-output-target'), output, 'junction');
  assert.throws(() => compileShared(f.repo, environment(f.marker)), /output cannot redirect through a link/);
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal(fs.existsSync(path.join(f.repo, 'missing-output-target')), false);
});

