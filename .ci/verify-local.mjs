#!/usr/bin/env node
// Run reviewed local checks for the exact committed branch before a push.
// This never installs dependencies, changes workflow approvals, or deploys.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCommit, git, pushedBranches, repositoryRoot, resolveCommit } from './check-workflows.mjs';

export class LocalCiError extends Error {}
const CONFIG = '.ci/local-ci.json';
const packageManagers = new Set(['npm', 'pnpm', 'yarn']);

function keysAllowed(value, allowed) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => allowed.includes(key));
}

export function validateConfig(value) {
  if (!keysAllowed(value, ['schemaVersion', 'setup', 'steps']) || value.schemaVersion !== 1
      || !Array.isArray(value.steps) || value.steps.length === 0
      || (value.setup !== undefined && (!Array.isArray(value.setup)
        || !value.setup.every(item => typeof item === 'string' && item.trim())))) {
    throw new LocalCiError(`Invalid ${CONFIG}: require schemaVersion 1 and at least one real check.`);
  }
  for (const step of value.steps) {
    if (!keysAllowed(step, ['name', 'command', 'args', 'cwd', 'env'])
        || typeof step.name !== 'string' || !step.name.trim()
        || typeof step.command !== 'string' || !/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(step.command)
        || !Array.isArray(step.args) || !step.args.every(arg => typeof arg === 'string' && !/[\0\r\n]/.test(arg))
        || (step.cwd !== undefined && (typeof step.cwd !== 'string' || !step.cwd || isAbsolute(step.cwd)))
        || (step.env !== undefined && (step.env === null || typeof step.env !== 'object' || Array.isArray(step.env)
          || !Object.entries(step.env).every(([key, val]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
            && typeof val === 'string' && !/[\0]/.test(val))))) {
      throw new LocalCiError(`Invalid local check definition in ${CONFIG}.`);
    }
  }
  return value;
}

export function committedConfig(repo, sha) {
  try {
    return validateConfig(JSON.parse(git(repo, ['cat-file', 'blob', `${sha}:${CONFIG}`])));
  } catch (error) {
    if (error instanceof LocalCiError) throw error;
    throw new LocalCiError(`Cannot read ${CONFIG} from the committed candidate.`);
  }
}

export function requireCleanHead(repo, expected) {
  if (resolveCommit(repo, 'HEAD') !== expected
      || git(repo, ['status', '--porcelain', '--untracked-files=normal']).trim()) {
    throw new LocalCiError('Local CI requires the exact pushed commit in a clean checkout. Commit or stash changes, then verify again.');
  }
}

export function localCheckEnvironment(repo, environment = process.env) {
  const env = { ...environment };
  // Tests may create nested Git repositories. Do not redirect them into this checkout.
  for (const name of git(repo, ['rev-parse', '--local-env-vars']).trim().split(/\s+/)) delete env[name];
  // Verification is not a deployment or a paid-provider regression. Empty
  // values also prevent normal dotenv loading from restoring common tokens.
  const credentials = new Set([
    'CONVEX_DEPLOY_KEY', 'VERCEL_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN',
    'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY',
    'CLERK_SECRET_KEY', 'SENTRY_AUTH_TOKEN', 'SENTRY_DSN', 'NEXT_PUBLIC_SENTRY_DSN',
  ]);
  for (const name of Object.keys(env)) {
    if (/(?:TOKEN|SECRET|(?:^|_)API_?KEY(?:_|$)|DEPLOY_KEY)/i.test(name)) credentials.add(name);
  }
  for (const name of credentials) env[name] = '';
  return env;
}

export function commandFor(step, platform = process.platform) {
  const command = step.command === 'node' ? process.execPath
    : step.command === 'python' ? (platform === 'win32' ? 'python' : 'python3')
      : step.command;
  const shell = platform === 'win32' && packageManagers.has(command);
  // Windows package-manager entry points are .cmd files. Keep their arguments
  // literal and simple rather than accepting shell expressions from the profile.
  if (shell && step.args.some(arg => !/^[A-Za-z0-9_./\\:=@,+*\-]+$/.test(arg))) {
    throw new LocalCiError(`Unsupported Windows shell argument in ${step.name}. Use a checked-in Node wrapper for complex arguments.`);
  }
  return { command: shell ? `${command}.cmd` : command, args: step.args, shell };
}

function checkDirectory(repo, value = '.') {
  const root = realpathSync(repo);
  let directory;
  try { directory = realpathSync(resolve(root, value)); } catch {
    throw new LocalCiError(`Missing local check directory: ${value}.`);
  }
  const rel = relative(root, directory);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new LocalCiError('Local check directories must stay inside the checkout.');
  }
  return directory;
}

export function verifyLocal({ repo = repositoryRoot(), input, prePush = false, log = console.log } = {}) {
  const head = resolveCommit(repo, 'HEAD');
  const commits = prePush ? pushedBranches(input ?? '') : [head];
  if (commits.length === 0) {
    log('No branch updates: local application checks are not required for tag-only or deletion-only pushes.');
    return { checked: false, commits: [] };
  }
  for (const sha of commits) checkCommit(repo, sha);
  if (commits.some(sha => sha !== head)) {
    throw new LocalCiError('Check out the branch commit being pushed. Local CI cannot verify a different branch or an old commit.');
  }
  requireCleanHead(repo, head);
  const config = committedConfig(repo, head);
  const environment = localCheckEnvironment(repo);
  environment.CI = '1';
  log(`Running ${config.steps.length} local check(s) for ${head}.`);
  for (const step of config.steps) {
    const cwd = checkDirectory(repo, step.cwd);
    const { command, args, shell } = commandFor(step);
    log(`\n[local CI] ${step.name}`);
    const result = spawnSync(command, args, {
      cwd, env: { ...environment, ...step.env }, stdio: 'inherit', shell, windowsHide: true,
    });
    if (result.error || result.signal || result.status !== 0) {
      const detail = result.error ? 'could not start; install the documented prerequisites'
        : result.signal ? `stopped by ${result.signal}` : `failed with exit code ${result.status}`;
      throw new LocalCiError(`${step.name} ${detail}. Push stopped. See ${CONFIG} and .ci/README.md.`);
    }
    requireCleanHead(repo, head);
  }
  requireCleanHead(repo, head);
  log(`\nLocal CI passed for the unchanged committed revision ${head}.`);
  return { checked: true, commits, steps: config.steps.length };
}

export function main(args = process.argv.slice(2)) {
  try {
    if (args.length === 1 && args[0] === '--help') {
      console.log('Usage: node .ci/verify-local.mjs [--pre-push]');
      return 0;
    }
    if (args.length > 1 || (args.length === 1 && args[0] !== '--pre-push')) {
      throw new LocalCiError('Use no arguments for a manual check, or --pre-push for Git hook input.');
    }
    const prePush = args[0] === '--pre-push';
    verifyLocal({ prePush, ...(prePush ? { input: readFileSync(0, 'utf8') } : {}) });
    return 0;
  } catch (error) {
    console.error(error instanceof LocalCiError ? error.message : `Local CI could not complete: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
