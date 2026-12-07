import test from 'node:test';
import assert from 'node:assert/strict';
import { testPlan } from './driveos-tests.mjs';
const root = 'npm run build --workspace=packages/shared && npm test --workspace=packages/shared && npm test --workspace=apps/agent && node --test scripts/one.test.mjs scripts/two.test.mjs && npm run test:folder-reveal';
const agent = 'npm run build && node --test dist/*.test.js';
const folder = 'npm run build --workspace=apps/agent && node --test scripts/folder.test.mjs';
test('all declared Node files remain in the serialized plan and Jest runs in band', () => {
  const plan = testPlan(root, agent, folder);
  assert.deepEqual(plan.filter(step => step.command === 'node').map(step => step.args), [
    ['--test', '--test-concurrency=1', 'dist/*.test.js'],
    ['--test', '--test-concurrency=1', 'scripts/one.test.mjs', 'scripts/two.test.mjs'],
    ['--test', '--test-concurrency=1', 'scripts/folder.test.mjs'],
  ]);
  assert.deepEqual(plan[1].args, ['test', '--workspace=packages/shared', '--', '--runInBand']);
  assert.equal(plan.filter(step => step.name.startsWith('Build agent')).length, 2);
});
test('new script gates and unsupported command syntax fail before anything executes', () => {
  assert.throws(() => testPlan(root + ' && npm run new-gate', agent, folder), /shape changed/);
  assert.throws(() => testPlan(root, agent + ' && deploy', folder), /test list/);
  assert.throws(() => testPlan(root.replace('scripts/one.test.mjs', '../other.test.mjs'), agent, folder), /test list/);
});

