#!/usr/bin/env node
// Same regression gates as package.json, with local Node/Jest files serialized.
// Hosted package scripts and their timeouts remain unchanged.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function files(value, prefix) {
  const result = value.trim().split(/\s+/);
  if (!result.length || result.some(file => !file.startsWith(prefix)
    || file.includes('..') || !/^[A-Za-z0-9_./*+-]+$/.test(file)
    || !/\.test\.(?:m?js)$/.test(file))) throw new Error('Unsupported regression test list; review the local test plan.');
  return result;
}
export function testPlan(rootScript, agentScript, folderScript) {
  const prefix = 'npm run build --workspace=packages/shared && npm test --workspace=packages/shared && npm test --workspace=apps/agent && node --test ';
  const suffix = ' && npm run test:folder-reveal';
  const agentPrefix = 'npm run build && node --test ';
  const folderPrefix = 'npm run build --workspace=apps/agent && node --test ';
  if (!rootScript.startsWith(prefix) || !rootScript.endsWith(suffix)
    || !agentScript.startsWith(agentPrefix) || !folderScript.startsWith(folderPrefix)) {
    throw new Error('Regression script shape changed; review the local plan instead of omitting a new gate.');
  }
  const nodeTest = (name, tests, cwd = '.') => ({ name, command: 'node', args: ['--test', '--test-concurrency=1', ...tests], cwd });
  const npm = (name, args) => ({ name, command: 'npm', args, cwd: '.' });
  return [
    npm('Build shared package', ['run', 'build', '--workspace=packages/shared']),
    npm('Shared Jest tests', ['test', '--workspace=packages/shared', '--', '--runInBand']),
    npm('Build agent', ['run', 'build', '--workspace=apps/agent']),
    nodeTest('Agent tests (one file at a time)', files(agentScript.slice(agentPrefix.length), 'dist/'), 'apps/agent'),
    nodeTest('Root regression tests (one file at a time)', files(rootScript.slice(prefix.length, -suffix.length), 'scripts/')),
    npm('Build agent for folder checks', ['run', 'build', '--workspace=apps/agent']),
    nodeTest('Folder reveal tests (one file at a time)', files(folderScript.slice(folderPrefix.length), 'scripts/')),
  ];
}
function main() {
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const agent = JSON.parse(fs.readFileSync(path.join(root, 'apps/agent/package.json'), 'utf8'));
  for (const step of testPlan(pkg.scripts.test, agent.scripts.test, pkg.scripts['test:folder-reveal'])) {
    console.log('\n[local regression] ' + step.name);
    const npm = step.command === 'npm';
    const result = spawnSync(npm && process.platform === 'win32' ? 'npm.cmd' : npm ? 'npm' : process.execPath,
      step.args, { cwd: path.join(root, step.cwd), shell: npm && process.platform === 'win32',
        env: process.env, stdio: 'inherit', windowsHide: true });
    if (result.error || result.signal || result.status !== 0) throw new Error(step.name + ' failed');
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

