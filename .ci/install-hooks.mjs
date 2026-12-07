#!/usr/bin/env node
// Opt in per checkout without replacing another hook manager or custom hook.
import { chmodSync, existsSync, lstatSync, readdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, repositoryRoot } from './check-workflows.mjs';

function hooksPath(repo) {
  try {
    return git(repo, ['config', '--get', 'core.hooksPath']).trim();
  } catch (error) {
    if (error.status === 1) return null;
    throw new Error('Cannot inspect the existing Git hook configuration.');
  }
}

export function installHooks(cwd = process.cwd()) {
  const repo = repositoryRoot(cwd);
  const configured = hooksPath(repo);
  const targetDirectory = join(repo, '.githooks');
  const hook = join(targetDirectory, 'pre-push');
  if (configured !== null && /(?:^|[/\\])\.husky(?:[/\\]|$)/.test(configured)) {
    return { installed: false, message: 'Existing Husky configuration preserved. Add the workflow guard to its pre-push hook.' };
  }
  if (configured !== null && resolve(repo, configured) !== targetDirectory) {
    throw new Error('Existing core.hooksPath preserved. Integrate the workflow guard in that hook manager.');
  }
  if (configured === null && existsSync(join(repo, '.husky'))) {
    return { installed: false, message: 'Existing Husky directory preserved. Add the workflow guard to its pre-push hook.' };
  }
  if (!existsSync(hook) || !lstatSync(hook).isFile()) {
    throw new Error('Missing regular .githooks/pre-push file; no hook configuration changed.');
  }
  if (configured !== null) {
    return { installed: true, message: 'The local .githooks hook directory is already configured.' };
  }
  const nativePath = git(repo, ['rev-parse', '--git-path', 'hooks']).trim();
  const nativeDirectory = isAbsolute(nativePath) ? nativePath : resolve(repo, nativePath);
  if (existsSync(nativeDirectory) && readdirSync(nativeDirectory).some(name => !name.endsWith('.sample'))) {
    throw new Error('Existing Git hooks preserved. Integrate the workflow guard without replacing them.');
  }
  chmodSync(hook, lstatSync(hook).mode | 0o111);
  git(repo, ['config', '--local', 'core.hooksPath', '.githooks']);
  return { installed: true, message: 'Installed the repository-local workflow guard hook in .githooks.' };
}

export function main() {
  try {
    console.log(installHooks().message);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
