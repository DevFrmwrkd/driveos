#!/usr/bin/env node
// Local-only cost policy. Never executes a workflow or updates its approval list.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const POLICY_PATH = '.ci/workflows.json';
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const ZERO_ID = /^(?:0{40}|0{64})$/;

export class WorkflowPolicyError extends Error {}

export function git(repo, args) {
  return execFileSync('git', ['--no-replace-objects', '-C', repo, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024,
  });
}

export function repositoryRoot(cwd = process.cwd()) {
  try {
    return git(cwd, ['rev-parse', '--show-toplevel']).trim();
  } catch {
    throw new WorkflowPolicyError('Run the workflow guard inside a Git checkout.');
  }
}

export function resolveCommit(repo, ref) {
  try {
    const commit = git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
    if (!OBJECT_ID.test(commit)) throw new Error('Not a commit');
    return commit;
  } catch {
    throw new WorkflowPolicyError('Cannot resolve the requested Git commit.');
  }
}

export function validatePolicy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.schemaVersion !== 1
      || Object.keys(value).sort().join(',') !== 'schemaVersion,workflows'
      || !value.workflows || typeof value.workflows !== 'object' || Array.isArray(value.workflows)) {
    throw new WorkflowPolicyError(`Malformed or unsupported ${POLICY_PATH}.`);
  }
  for (const [path, blob] of Object.entries(value.workflows)) {
    if (!WORKFLOW_PATH.test(path) || path.includes('\\') || /[\x00-\x1f\x7f]/.test(path)
        || typeof blob !== 'string' || !OBJECT_ID.test(blob)) {
      throw new WorkflowPolicyError(`Unsupported approval entry in ${POLICY_PATH}: ${JSON.stringify(path)}.`);
    }
  }
  return value.workflows;
}

export function readPolicy(repo, commit) {
  let contents;
  try {
    contents = git(repo, ['cat-file', 'blob', `${commit}:${POLICY_PATH}`]);
  } catch {
    throw new WorkflowPolicyError(`Missing or unreadable ${POLICY_PATH} in the checked commit.`);
  }
  let policy;
  try {
    policy = JSON.parse(contents);
  } catch {
    throw new WorkflowPolicyError(`Malformed JSON in ${POLICY_PATH} in the checked commit.`);
  }
  return validatePolicy(policy);
}

export function trackedWorkflows(repo, commit) {
  const entries = git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', '.github/workflows']);
  const workflows = new Map();
  for (const entry of entries.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) throw new WorkflowPolicyError('Cannot read the tracked workflow inventory.');
    const path = entry.slice(tab + 1);
    if (!WORKFLOW_PATH.test(path)) continue;
    const [mode, type, blob] = entry.slice(0, tab).split(' ');
    if (!['100644', '100755'].includes(mode) || type !== 'blob' || !OBJECT_ID.test(blob)
        || /[\x00-\x1f\x7f\ufffd]/.test(path)) {
      throw new WorkflowPolicyError(`Unsupported tracked workflow: ${JSON.stringify(path)}.`);
    }
    workflows.set(path, blob.toLowerCase());
  }
  return workflows;
}

export function checkCommit(repo, ref = 'HEAD') {
  const commit = resolveCommit(repo, ref);
  const approved = readPolicy(repo, commit);
  const workflows = trackedWorkflows(repo, commit);
  const failures = [];
  for (const [path, blob] of workflows) {
    if (!Object.hasOwn(approved, path)) failures.push(`Unapproved workflow: ${JSON.stringify(path)}`);
    else if (approved[path].toLowerCase() !== blob) failures.push(`Changed workflow: ${JSON.stringify(path)}`);
  }
  for (const path of Object.keys(approved)) {
    if (!workflows.has(path)) failures.push(`Approved workflow is missing: ${JSON.stringify(path)}`);
  }
  if (failures.length) {
    throw new WorkflowPolicyError(`${failures.join('\n')}\nAn explicit owner request is required to change the approved workflow policy.`);
  }
  return { commit, workflowCount: workflows.size };
}

export function pushedBranches(input) {
  const commits = new Set();
  for (const [index, line] of input.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 4) throw new WorkflowPolicyError(`Malformed pre-push input at line ${index + 1}.`);
    const [, localSha, remoteRef] = fields;
    if (ZERO_ID.test(localSha) || remoteRef.startsWith('refs/tags/')) continue;
    if (!remoteRef.startsWith('refs/heads/') || remoteRef === 'refs/heads/' || !OBJECT_ID.test(localSha)) {
      throw new WorkflowPolicyError(`Unsupported branch update at line ${index + 1}.`);
    }
    commits.add(localSha.toLowerCase());
  }
  return [...commits];
}

export function checkPush(repo, input) {
  return pushedBranches(input).map(commit => checkCommit(repo, commit));
}

export function main(args = process.argv.slice(2)) {
  try {
    if (args.length === 1 && args[0] === '--help') {
      console.log('Usage: node .ci/check-workflows.mjs [--ref COMMIT | --pre-push]');
      return 0;
    }
    const prePush = args.length === 1 && args[0] === '--pre-push';
    const ref = args.length === 0 ? 'HEAD' : args.length === 2 && args[0] === '--ref' ? args[1] : null;
    if (!prePush && !ref) throw new WorkflowPolicyError('Use no arguments, --ref COMMIT, or --pre-push.');
    const repo = repositoryRoot();
    const results = prePush ? checkPush(repo, readFileSync(0, 'utf8')) : [checkCommit(repo, ref)];
    if (!results.length) console.log('No branch updates require workflow policy checks.');
    for (const result of results) {
      console.log(`Workflow policy passed for ${result.commit}: ${result.workflowCount} approved workflow(s).`);
    }
    return 0;
  } catch (error) {
    console.error(error instanceof WorkflowPolicyError ? error.message : 'Unable to check the workflow policy.');
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
