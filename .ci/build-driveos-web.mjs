#!/usr/bin/env node
// DriveOS's shared workspace must be compiled from projected tracked source,
// because its ignored dist/ files are deliberately excluded from the projection.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildNext, crossDrive } from './build-next.mjs';

const below = (root, candidate) => {
  const value = relative(root, candidate);
  return value !== '..' && !value.startsWith('..' + sep) && !isAbsolute(value);
};
function outputInfo(filename) {
  try { return lstatSync(filename); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}
export function sharedBuildPlan(buildRoot) {
  const root = realpathSync(buildRoot);
  const cwd = realpathSync(join(root, 'packages/shared'));
  if (!below(root, cwd)) throw Error('Shared workspace must remain inside the build source.');
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  if (manifest.name !== '@driveos/shared' || manifest.scripts?.build?.trim() !== 'tsc') {
    throw Error('Review the shared build prerequisite: expected @driveos/shared and build script tsc.');
  }
  const config = JSON.parse(readFileSync(join(cwd, 'tsconfig.json'), 'utf8'));
  const options = config.compilerOptions ?? {};
  if (config.extends !== undefined || config.references !== undefined
    || options.outFile !== undefined || options.declarationDir !== undefined
    || options.tsBuildInfoFile !== undefined || options.composite === true
    || options.noEmit === true || options.emitDeclarationOnly === true
    || (options.rootDir !== undefined && !['src', './src'].includes(options.rootDir))
    || (options.outDir !== undefined && !['dist', './dist'].includes(options.outDir))) {
    throw Error('Unsafe or unsupported shared TypeScript output configuration; review before building.');
  }
  const require = createRequire(join(root, 'package.json'));
  const compiler = join(dirname(realpathSync(require.resolve('typescript/package.json'))), 'bin/tsc');
  return {
    cwd,
    args: [compiler, '--project', 'tsconfig.json', '--rootDir', './src',
      '--outDir', './dist', '--incremental', 'false'],
  };
}
export function compileShared(buildRoot, environment) {
  const plan = sharedBuildPlan(buildRoot);
  const output = join(plan.cwd, 'dist');
  const rejectOutputLinks = directory => {
    if (lstatSync(directory).isSymbolicLink()) throw Error('Shared build output cannot redirect through a link.');
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw Error('Shared build output cannot contain links.');
      if (entry.isDirectory()) rejectOutputLinks(join(directory, entry.name));
    }
  };
  if (outputInfo(output)) rejectOutputLinks(output);
  const result = spawnSync(process.execPath, plan.args, {
    cwd: plan.cwd, env: environment, stdio: 'inherit', windowsHide: true,
  });
  if (result.error || result.signal || result.status !== 0) throw Error('Shared source compilation failed; Next was not started.');
}
export function prepareSharedProjection(projection, environment) {
  if (outputInfo(join(projection.root, 'packages/shared/dist'))) {
    throw Error('Expected a fresh projection without generated shared dist; never copy ignored output.');
  }
  console.log('[local build] Compiling the projected shared workspace from tracked source.');
  compileShared(projection.root, environment);
}
export function buildDriveosWeb(environment = process.env) {
  const repo = realpathSync(execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8', windowsHide: true,
  }).trim());
  const git = args => execFileSync('git', ['--no-replace-objects', '-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  const sha = git(['rev-parse', 'HEAD']);
  const requireCandidate = () => {
    if (git(['rev-parse', 'HEAD']) !== sha || git(['status', '--porcelain', '--untracked-files=normal'])) {
      throw Error('Shared/Next preparation requires the same clean committed candidate.');
    }
  };
  requireCandidate();
  const require = createRequire(join(repo, 'apps/web/package.json'));
  const nextPackage = realpathSync(require.resolve('next/package.json'));
  // Cross-drive builds compile inside the fresh projection. Native same-drive
  // builds compile the current shared source before the ordinary Next command.
  if (!crossDrive(join(repo, 'apps/web'), nextPackage)) compileShared(repo, environment);
  requireCandidate();
  const result = buildNext('apps/web', environment, prepareSharedProjection);
  requireCandidate();
  return result;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 2) throw Error('Usage: node .ci/build-driveos-web.mjs');
    process.exitCode = buildDriveosWeb();
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

