#!/usr/bin/env node
// Build Next directly. Windows cross-drive dependencies use an exact committed projection.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const owned = new Map();
const git = (repo, args, options = {}) => execFileSync('git', ['--no-replace-objects', '-C', repo, ...args], { encoding: 'utf8', windowsHide: true, ...options });
const below = (root, candidate) => { const value = relative(root, candidate); return value !== '..' && !value.startsWith(`..${sep}`) && !isAbsolute(value); };
export const crossDrive = (project, dependency, platform = process.platform) => platform === 'win32' && win32.parse(project).root.toLowerCase() !== win32.parse(dependency).root.toLowerCase();

function workspaceDirectories(projection) {
  const manifest = JSON.parse(readFileSync(join(projection.root, 'package.json'), 'utf8'));
  const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages ?? [];
  const matches = (pattern, directory) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('**', '\0').replaceAll('*', '[^/]*').replaceAll('\0', '.*').replaceAll('?', '[^/]')}$`).test(directory);
  const result = new Map(manifest.name ? [[manifest.name, '.']] : []);
  for (const entry of projection.files) {
    if (!entry.path.endsWith('/package.json')) continue;
    const directory = entry.path.slice(0, -'/package.json'.length);
    if (!patterns.some(pattern => !pattern.startsWith('!') && matches(pattern, directory)) || patterns.some(pattern => pattern.startsWith('!') && matches(pattern.slice(1), directory))) continue;
    const workspace = JSON.parse(readFileSync(join(projection.root, entry.path), 'utf8'));
    if (typeof workspace.name !== 'string' || result.has(workspace.name)) throw Error('Invalid or duplicate committed workspace package name.');
    result.set(workspace.name, directory);
  }
  return result;
}

function cleanHead(repo, sha) {
  if (git(repo, ['rev-parse', 'HEAD']).trim() !== sha || git(repo, ['status', '--porcelain', '--untracked-files=normal']).trim()) throw Error('Next verification requires an unchanged clean committed checkout.');
}

function nextEnvironment(environment) {
  const env = { ...environment, CI: '1', NEXT_TELEMETRY_DISABLED: '1' };
  // Preserved symlinks create duplicate Webpack/React module identities in this fallback.
  if (env.NODE_OPTIONS) env.NODE_OPTIONS = env.NODE_OPTIONS.replace(/(?:^|\s)["']?--preserve-symlinks(?:-main)?["']?(?=\s|$)/g, ' ').trim();
  return env;
}

export function verifyProjection(projection) {
  for (const entry of projection.files) {
    const filename = resolve(projection.root, entry.path);
    if (!below(projection.root, filename) || !lstatSync(filename).isFile()) throw Error('Projected tracked source was replaced or escaped.');
    if (createHash('sha256').update(readFileSync(filename)).digest('hex') !== entry.sha256) throw Error(`Next changed tracked source ${entry.path}. Commit the required source/configuration update before pushing.`);
  }
}

export function createProjection(repo, sha, moduleDirectories) {
  if (!moduleDirectories.length) throw Error('Missing installed dependency directory.');
  const dependencyRoot = realpathSync(moduleDirectories.at(-1).path);
  // Next excludes dependency paths from source transforms. Keep projected source
  // outside every node_modules segment, on the same physical dependency drive.
  let cacheParent = dirname(dependencyRoot);
  while (cacheParent.split(/[\\/]/).some(part => part.toLowerCase() === 'node_modules')) {
    const parent = dirname(cacheParent);
    if (parent === cacheParent) throw Error('Cannot find a source-safe cache beside installed dependencies.');
    cacheParent = parent;
  }
  const cache = join(cacheParent, '.local-ci-build-cache');
  if (!existsSync(cache)) mkdirSync(cache);
  if (lstatSync(cache).isSymbolicLink() || !lstatSync(cache).isDirectory() || !below(cacheParent, realpathSync(cache))) throw Error('Dependency cache must be a regular bounded directory.');
  const root = mkdtempSync(join(cache, `local-ci-build-${sha.slice(0, 12)}-`));
  const projection = { root, cache: realpathSync(cache), sha, files: [], links: [] };
  owned.set(root, projection);
  try {
    const records = git(repo, ['ls-tree', '-r', '-z', '--full-tree', sha]).split('\0').filter(Boolean).map(record => {
      const [metadata, ...name] = record.split('\t');
      const [mode, type, id] = metadata.split(' ');
      const path = name.join('\t');
      if (type !== 'blob' || !['100644', '100755'].includes(mode) || path.split('/').some(part => part.toLowerCase() === '.git') || !below(root, resolve(root, path))) throw Error('Cross-drive projection requires regular tracked files inside the repository.');
      return { id, path };
    });
    const blobs = git(repo, ['cat-file', '--batch'], { input: records.map(record => record.id).join('\n') + '\n', encoding: null, maxBuffer: 256 * 1024 * 1024 });
    let offset = 0;
    for (const record of records) {
      const end = blobs.indexOf(10, offset);
      const [id, type, lengthText] = blobs.subarray(offset, end).toString('utf8').split(' ');
      const length = Number(lengthText);
      if (end < offset || id !== record.id || type !== 'blob' || !Number.isSafeInteger(length) || length < 0) throw Error('Invalid committed blob projection.');
      const bytes = blobs.subarray(end + 1, end + 1 + length);
      if (bytes.length !== length || blobs[end + 1 + length] !== 10) throw Error('Truncated committed blob projection.');
      const filename = resolve(root, record.path);
      mkdirSync(dirname(filename), { recursive: true });
      writeFileSync(filename, bytes);
      projection.files.push({ path: record.path, sha256: createHash('sha256').update(bytes).digest('hex') });
      offset = end + 1 + length + 1;
    }
    const workspaces = workspaceDirectories(projection);
    for (const modules of moduleDirectories) {
      const destination = resolve(root, modules.relative, 'node_modules');
      if (!below(root, destination) || existsSync(destination)) throw Error('Unexpected tracked dependency directory in projection.');
      mkdirSync(destination, { recursive: true });
      const link = (source, target, packageName) => {
        const actual = realpathSync(source);
        const projected = workspaces.has(packageName) ? resolve(root, workspaces.get(packageName)) : below(repo, actual) ? resolve(root, relative(repo, actual)) : actual;
        if ((workspaces.has(packageName) || below(repo, actual)) && !existsSync(projected)) throw Error('Workspace dependency does not bind to projected tracked source.');
        if (!statSync(actual).isDirectory()) throw Error('Installed dependency entry must be a directory.');
        symlinkSync(projected, target, 'junction');
        projection.links.push(target);
      };
      for (const entry of readdirSync(modules.path)) {
        if (entry.startsWith('.')) continue;
        if (entry.startsWith('@')) {
          const scope = join(destination, entry);
          mkdirSync(scope);
          for (const name of readdirSync(join(modules.path, entry))) link(join(modules.path, entry, name), join(scope, name), `${entry}/${name}`);
        } else link(join(modules.path, entry), join(destination, entry), entry);
      }
    }
    verifyProjection(projection);
    return projection;
  } catch (error) { cleanupProjection(projection); throw error; }
}

export function cleanupProjection(projection) {
  if (owned.get(projection.root) !== projection || dirname(projection.root) !== projection.cache || !basename(projection.root).startsWith('local-ci-build-') || realpathSync(projection.root) !== projection.root || !below(projection.cache, projection.root)) throw Error('Refusing cleanup outside the fresh owned build directory.');
  const unlinkOnly = directory => {
    for (const entry of readdirSync(directory)) {
      const filename = resolve(directory, entry);
      if (!below(projection.root, filename)) throw Error('Unexpected build cleanup path.');
      const info = lstatSync(filename);
      if (info.isSymbolicLink()) unlinkSync(filename);
      else if (info.isDirectory()) unlinkOnly(filename);
    }
  };
  unlinkOnly(projection.root);
  // All dependency junctions are unlinked first. The checked target is this fresh child only.
  rmSync(projection.root, { recursive: true, force: true, maxRetries: 3 });
  owned.delete(projection.root);
}

// DriveOS-local extension: preparation is reviewed code, never a shell/config string.
export function buildNext(projectRelative = '.', environment = process.env, prepareProjection) {
  if (prepareProjection !== undefined && typeof prepareProjection !== 'function') throw Error('Invalid projected build preparation callback.');
  const repo = realpathSync(git(process.cwd(), ['rev-parse', '--show-toplevel']).trim());
  if (isAbsolute(projectRelative)) throw Error('Use a repository-relative Next application directory.');
  const project = realpathSync(resolve(repo, projectRelative));
  if (!below(repo, project)) throw Error('Next application must remain inside the checkout.');
  const sha = git(repo, ['rev-parse', 'HEAD']).trim();
  cleanHead(repo, sha);
  const manifest = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
  if (manifest.scripts?.build?.trim() !== 'next build') throw Error('Review the local build profile: this helper requires the existing build script to be exactly next build.');
  const require = createRequire(join(project, 'package.json'));
  const nextPackage = realpathSync(require.resolve('next/package.json'));
  const cli = join(dirname(nextPackage), 'dist/bin/next');
  const env = nextEnvironment(environment);
  let projection;
  let result;
  try {
    let cwd = project;
    if (crossDrive(project, nextPackage)) {
      const modules = [];
      for (let directory = project; below(repo, directory); directory = dirname(directory)) {
        const installed = join(directory, 'node_modules');
        if (existsSync(installed)) modules.push({ path: realpathSync(installed), relative: relative(repo, directory) });
        if (directory === repo) break;
      }
      projection = createProjection(repo, sha, modules);
      cwd = resolve(projection.root, relative(repo, project));
      console.log(`[local build] Exact tracked ${sha} projected onto the installed dependency drive.`);
      if (prepareProjection) {
        prepareProjection(projection, env);
        verifyProjection(projection);
      }
    }
    result = spawnSync(process.execPath, [cli, 'build'], { cwd, env, stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    if (projection) {
      verifyProjection(projection);
      const receipt = join(projection.cache, `${basename(projection.root)}.proof.json`);
      writeFileSync(receipt, JSON.stringify({ sha, project: relative(repo, project), sourceFiles: projection.files, sourceUnchanged: true, exitCode: result.status, signal: result.signal }, null, 2), { flag: 'wx' });
      console.log(`[local build] Source proof: ${receipt}`);
    }
    cleanHead(repo, sha);
  } finally {
    try { cleanHead(repo, sha); } finally { if (projection) cleanupProjection(projection); }
  }
  return result.signal ? 1 : result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length > 3) throw Error('Usage: node .ci/build-next.mjs [relative-app-directory]');
    process.exitCode = buildNext(process.argv[2]);
  } catch (error) { console.error(`Local Next build could not complete: ${error.message}`); process.exitCode = 1; }
}
