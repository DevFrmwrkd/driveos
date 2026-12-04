// Real agent + real scheduler + bounded page transactions, localhost only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ConvexHttpClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import { selectAgentExecution, runTestAgent } from './lib/agent-test-runtime.mjs';
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = process.env.DRIVEOS_TEST_ANALYSIS_FIXTURE;
assert.ok(app && path.isAbsolute(app));
const config = JSON.parse(fs.readFileSync(path.join(app, '.convex/local/default/config.json'), 'utf8'));
const url = process.env.DRIVEOS_TEST_URL, site = process.env.DRIVEOS_TEST_SITE_URL;
assert.equal(config.deploymentName, 'anonymous-agent'); assert.equal(url, `http://127.0.0.1:${config.ports.cloud}`); assert.equal(site, `http://127.0.0.1:${config.ports.site}`);
const fixture = fs.mkdtempSync(path.join(process.env.DRIVEOS_TEST_DIRECTORY, 'driveos-analysis-timeout-'));
console.log('One-click scan/analysis evidence: ' + fixture);
const baseline = process.env.DRIVEOS_TEST_TIMEOUT_BASELINE === 'true';
const recoveryOnly = process.env.DRIVEOS_TEST_TIMEOUT_RECOVERY_ONLY === 'true', seededRows = recoveryOnly ? 512 : 4096, catalogRows = seededRows + 6;
const scaleOnly = process.env.DRIVEOS_TEST_TIMEOUT_SCALE_ONLY === 'true';
const agent = selectAgentExecution({ entry: process.env.DRIVEOS_TEST_AGENT_ENTRY || path.join(repository, 'apps/agent/dist/index.js'), runtime: process.env.DRIVEOS_TEST_AGENT_RUNTIME || process.execPath });
const client = new ConvexHttpClient(url, { logger: false }), admin = new ConvexHttpClient(url, { logger: false }); admin.setAdminAuth(config.adminKey);
const results = [], hashes = new Map(), observations = [];
let tenantId, machine;
const query = (module, name, args = {}) => client.query(anyApi[module][name], args);
const mutation = (module, name, args = {}) => client.mutation(anyApi[module][name], args);
const qa = (name, args = {}) => admin.mutation(anyApi.qaScanAnalysisReview[name], { tenantId, ...args });
const qaQuery = (name, args = {}) => admin.query(anyApi.qaScanAnalysisReview[name], { tenantId, ...args });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const mark = name => { results.push({ name, status: 'passed' }); fs.writeFileSync(path.join(fixture, 'progress.json'), JSON.stringify({ results, at: new Date().toISOString() }, null, 2)); console.log('PASS ' + name); };
function cli(args, name) {
  const result = runTestAgent(agent, args, { cwd: repository, windowsHide: true, encoding: 'utf8', timeout: 120000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, DRIVEOS_AGENT_HOME: path.join(fixture, 'agent-home'), DRIVEOS_CONVEX_URL: site, TEMP: fixture, TMP: fixture, TMPDIR: fixture } });
  fs.writeFileSync(path.join(fixture, name + '.log'), (result.stdout || '') + '\n' + (result.stderr || ''));
  assert.equal(result.status, 0, name + ' must finish naturally'); return result.stdout;
}
function intact() { for (const [file, checksum] of hashes) assert.equal(digest(fs.readFileSync(file)), checksum); }
async function noCleanup() { assert.ok((await query('cleanup', 'listJobs')).every(job => job.action === 'scan')); assert.deepEqual(await query('cleanup', 'listQuarantine'), []); intact(); }
async function waitFor(read, ready, name, timeout = 180000) { const end = Date.now() + timeout; do { const value = await read(); if (await ready(value)) return value; await sleep(50); } while (Date.now() < end); throw Error('Timed out: ' + name); }
async function expire() { await qa('timeoutExpireSettledCooldown'); }
async function statusDone(expected = 'completed', timeoutMs = 180000) {
  return waitFor(() => query('scans', 'analysisStatus'), async status => {
    if (status.status === 'queued') {
      const current = await qaQuery('state');
      if (current.scheduled?.state.kind === 'pending' && !current.state.analysisClaimed && current.scheduled.scheduledTime > Date.now() + 1000) await qa('expeditePendingRun', { analysisRunId: current.state.analysisRunId });
    }
    if (expected === 'completed') assert.notEqual(status.status, 'failed', status.error);
    return status.status === expected && (expected !== 'completed' || status.catalogCurrent);
  }, 'analysis ' + expected, timeoutMs);
}
async function rawResults() {
  const output = {};
  for (const table of ['duplicateClusters', 'recommendations']) {
    let cursor = null; const rows = [];
    do { const page = await qaQuery('timeoutResultsPage', { table, cursor }); rows.push(...page.page); cursor = page.isDone ? null : page.continueCursor; } while (cursor);
    output[table] = rows.sort((a, b) => a._id.localeCompare(b._id));
  }
  return { hash: digest(JSON.stringify(output)), counts: Object.fromEntries(Object.entries(output).map(([name, rows]) => [name, rows.length])) };
}
async function scratchGone() { return waitFor(() => qaQuery('scratchCounts'), value => value.workspaces === 0 && value.nonemptyWorkspaces === 0, 'scratch cleanup', 60000); }
async function trace() { let cursor = null; const entries = []; do { const page = await qaQuery('timeoutTracePage', { cursor }); entries.push(...page.page.filter(row => row.action === 'qa_timeout_step').map(row => row.metadata)); cursor = page.isDone ? null : page.continueCursor; } while (cursor); return entries; }
async function startManual() { await expire(); assert.equal((await mutation('scans', 'requestAnalysis')).scheduled, true); }
async function pendingCollection() { return waitFor(() => qaQuery('state'), async value => {
  const cp = value.state.analysisCheckpoint; if (!cp || value.scheduled?.state.kind !== 'pending') return false;
  const work = (await qaQuery('timeoutWorkspaces')).find(work => String(work._id) === String(cp.workspaceId));
  return work?.phase === 'collect' && work.sequence >= 2;
}, 'owned pending page continuation', 30000); }
try {
  const email = `qa-timeout-${Date.now()}@driveos.test`;
  const auth = await client.action(anyApi.auth.signIn, { provider: 'password', params: { flow: 'signUp', email, password: 'DriveOS-local-QA-2026!', name: 'Timeout integration QA', orgName: 'DriveOS Scan Analysis QA' } });
  client.setAuth(auth.tokens.token); tenantId = (await query('tenants', 'currentContext')).tenant.id;
  machine = await mutation('agentAuth', 'issueMachineToken', { machineName: 'Timeout-local-QA-' + Date.now() });
  const media = path.join(fixture, 'media');
  for (const [name, byte] of [['06_RENDERS_CACHE/a.dat', 1], ['06_RENDERS_CACHE/b.dat', 2], ['04_ASSETS/MUSIC/a.wav', 3], ['04_ASSETS/MUSIC/b.wav', 3], ['02_RAW/take.mov', 4], ['08_DELIVERY/master.mov', 5]]) {
    const file = path.join(media, name); fs.mkdirSync(path.dirname(file), { recursive: true }); const content = Buffer.alloc(1024 * 1024 + 17, byte); fs.writeFileSync(file, content); const old = new Date(Date.now() - 120000); fs.utimesSync(file, old, old); hashes.set(file, digest(content));
  }
  cli(['init', '--machine', machine.machineName, '--owner', email, '--convex', site, '--auth-token', machine.token, '--roots', media, '--full-hash', '--central-quarantine', '--quarantine', path.join(fixture, 'quarantine')], 'init');
  cli(['scan-now', '--full-hash'], 'small-scan'); await statusDone(); await scratchGone(); const small = await rawResults(); assert.ok(small.counts.duplicateClusters > 0 && small.counts.recommendations > 0);
  mark('real one-click agent scan automatically publishes initial duplicate and cleanup results under the invocation budget');
  if (!baseline) {
    await qa('timeoutStartNativeCancelProbe'); const native = await waitFor(() => qaQuery('timeoutNativeCancelProbeResult'), value => value?.done, 'native scheduler self-cancel negative control', 30000);
    assert.ok(['pending', 'inProgress'].includes(native.runningState), 'Capture the actual live state of the running scheduled mutation');
    if (process.env.DRIVEOS_TEST_NATIVE_SELF_CANCEL_EXPECTATION === 'reject') assert.equal(native.rejected, true, 'Selected strict SDK/backend must reject the native self-cancel negative control');
    observations.push({ kind: 'native-self-cancel-negative-control', ...native }); await qa('timeoutClearNativeCancelProbe');
    mark('native scheduler negative control records its actual live state independently of the strict analysis-worker guard');
  }
  // Small backend-only copy regression, before the trace feed grows large.
  const activityIds = await qa('timeoutActivityFixtures'); const activity = await query('audit', 'list');
  assert.equal(activity.find(row => row._id === activityIds[0]).message, baseline ? 'Queued scan for 0 file(s).' : 'Scan requested. File count is not known when queued.');
  assert.equal(activity.find(row => row._id === activityIds[1]).message, 'Scan completed: 0 files.'); assert.equal(activity.find(row => row._id === activityIds[2]).message, 'Queued quarantine for 2 file(s).');
  mark(baseline ? 'pre-fix legacy request wording, genuine zero-file completion and quarantine counts are reproduced unchanged' : 'legacy queued scan copy is projected honestly while genuine zero-file completion and quarantine counts remain exact');
  for (let offset = 0; offset < seededRows; offset += 32) {
    for (let attempt = 0; ; attempt++) { try { await qa('timeoutSeedPage', { offset, count: Math.min(32, seededRows - offset) }); break; } catch (error) { if (attempt >= 8 || !String(error).includes('"code":"TooManyWrites"')) throw error; await sleep(500); } }
    await sleep(25);
  }
  await expire(); const largeStarted = Date.now(); cli(['scan-now', '--full-hash'], 'large-catalog-scan');
  if (baseline) {
    const failed = await statusDone('failed'); assert.match(failed.error, /QA_INDIVIDUAL_INVOCATION_CALL_LIMIT/); assert.deepEqual(await rawResults(), small);
    const steps = await trace(); assert.ok(steps.some(step => step.name === 'duplicates.runDuplicateDetection' && step.calls > 16 && step.failed));
    observations.push({ kind: 'expected-baseline-failure', error: failed.error, maxCalls: Math.max(...steps.map(step => step.calls)) });
    for (const work of await qaQuery('timeoutWorkspaces')) await admin.mutation(anyApi.analysisWorkspace.discardWorkspace, { workspaceId: String(work._id) });
    await scratchGone(); await noCleanup(); mark('pre-fix main baseline exceeds the same deterministic per-invocation call budget on 4102 synthetic catalog records and preserves old published rows');
  } else {
    await statusDone('completed', scaleOnly ? 300000 : 180000); const largeElapsedMs = Date.now() - largeStarted; await scratchGone(); const large = await rawResults();
    if (!recoveryOnly) { assert.ok(large.counts.duplicateClusters > 500); const skewed = (await query('duplicates', 'list')).find(group => group.hashKey === 'timeout-giant-group'); assert.ok(skewed); assert.equal(skewed.fileCount, 512); assert.equal(skewed.fileIds.length, 512); assert.match(skewed.explanation, /512 more/); }
    else assert.ok(large.counts.duplicateClusters > 0 && large.counts.recommendations > 0);
    await noCleanup(); mark(recoveryOnly ? '518-row recovery catalog publishes real scan and analysis results across multiple page checkpoints' : '4102-row adversarial catalog completes through real scheduled pages:512 distinct projects,512 duplicate pairs,1024-member skewed hash group and1536 unique cache keys');
    const drive = (await query('drives', 'list'))[0]; const request = await mutation('drives', 'requestScan', { driveId: drive._id });
    const requested = (await query('audit', 'list')).find(row => row.entityId === request.jobIds[0] && row.action === 'job_approve'); assert.equal(requested.message, 'Scan requested. File count is not known when queued.');
    cli(['run-jobs'], 'web-request'); await statusDone(); await noCleanup(); mark('new dashboard scan request uses count-free copy and the real agent completion retains actual file counts');
    await qa('timeoutControl', { failFunction: 'duplicates.collectDuplicatePage' }); await startManual(); const injected = await statusDone('failed'); assert.match(injected.error, /QA_INJECTED_PAGE_FAILURE_AFTER_WRITES/);
    assert.deepEqual(await rawResults(), large); await qa('timeoutControl', { remove: true }); await scratchGone();
    mark('nested collection mutation failing after writes rolls back that page, settles the run and preserves previous published rows');
    if (!scaleOnly) {
    await startManual(); await statusDone(); await scratchGone(); const retry = await rawResults(); assert.equal(retry.counts.duplicateClusters, large.counts.duplicateClusters); await noCleanup();
    mark('retry after a failed page starts a fresh owner and publishes the full catalog successfully');
    await startManual(); await pendingCollection(); const beforeCancel = await rawResults(); await qa('timeoutCancelContinuation');
    assert.equal((await query('scans', 'analysisStatus')).status, 'failed'); assert.deepEqual(await rawResults(), beforeCancel);
    // The normal five-minute manual cooldown is allowed; the one-hour grace
    // intended for still-executing actions must not fence a canceled mutation.
    let retried = await mutation('scans', 'requestAnalysis');
    if (!retried.scheduled) { assert.match(retried.message, /five minutes/); await expire(); retried = await mutation('scans', 'requestAnalysis'); }
    assert.equal(retried.scheduled, true); await statusDone(); await scratchGone(); await noCleanup();
    mark('canceling a real pending continuation cannot publish and public retry recovers with only the existing manual cooldown');
    await startManual(); await pendingCollection(); const beforeStale = await rawResults(); const invalidated = await qa('timeoutInvalidate'); assert.ok(invalidated.sequence >= 2);
    await statusDone('failed'); assert.deepEqual(await rawResults(), beforeStale); await scratchGone(); await startManual(); await statusDone(); await scratchGone(); await noCleanup();
    mark('generation changes between pages fence the old checkpoint, preserve existing rows and permit a current-generation rebuild');
    }
    const steps = await trace(), continuations = steps.filter(step => step.name === 'analysisRunner.advance'); assert.ok(continuations.length > 100);
    assert.ok(steps.every(step => step.calls <= 16), 'Every registered invocation stays under the same deterministic service-call ceiling');
    const terminal = steps.filter(step => step.protectedExecutingOwner && step.terminalOutcome);
    assert.ok(terminal.some(step => step.terminalOutcome === 'success'), 'A real running scheduled worker must finish successfully');
    assert.ok(terminal.some(step => step.terminalOutcome === 'failure'), 'A real running scheduled worker must settle a page failure');
    const liveOwners = continuations.filter(step => step.protectedExecutingOwner), runningOwnerStates = [...new Set(liveOwners.map(step => step.ownerState))];
    assert.ok(liveOwners.length > 0 && runningOwnerStates.every(state => ['pending', 'inProgress'].includes(state)), 'Capture the actual running scheduled-mutation states without substituting a simulated state');
    assert.ok(terminal.every(step => step.schedulerCancelAttempts === 0 && step.selfCancelAttempts === 0), 'Success and failure finishers must never try to cancel their executing mutation');
    // Convex freezes the mutation clock within each transaction. The wrapper's
    // elapsedMs is NOT a wall-duration measurement for mutation continuations;
    // only the external Node clock measures total scan-to-analysis duration.
    observations.push({ kind: 'bounded-real-invocations', invocations: steps.length, continuations: continuations.length, maxCalls: Math.max(...steps.map(step => step.calls)), catalogRows, externalScanToAnalysisMs: largeElapsedMs,
      strictSelfCancel: { runningOwnerStates, runningPendingObserved: runningOwnerStates.includes('pending'), successes: terminal.filter(step => step.terminalOutcome === 'success').length, failures: terminal.filter(step => step.terminalOutcome === 'failure').length, schedulerCancelAttempts: terminal.reduce((n, step) => n + step.schedulerCancelAttempts, 0), selfCancelAttempts: terminal.reduce((n, step) => n + step.selfCancelAttempts, 0) },
      timingLimitation: 'Mutation Date.now is transaction-frozen; per-step elapsedMs is diagnostic only and is not used as a timing assertion. This gate bounds service calls, not the exact hosted wall-time threshold.' });
    mark('recorded real scheduled invocations stay individually bounded in service calls while full analysis spans many checkpoints');
  }
  await mutation('agentAuth', 'revokeMachineToken', { machineId: machine.machineId });
  fs.writeFileSync(path.join(fixture, 'summary.json'), JSON.stringify({ status: 'passed', baseline, scaleOnly, recoveryOnly, catalogRows, sourceProvenance: process.env.DRIVEOS_TEST_TIMEOUT_SOURCE, results, observations, fixture, scratch: await qaQuery('scratchCounts'), productionAccess: false, physicalFileHashesUnchanged: true }, null, 2) + '\n');
} catch (error) { let phase; try { const current = await qaQuery('state'), works = await qaQuery('timeoutWorkspaces'); phase = { status: current.state.analysisStatus, scheduled: current.scheduled?.state.kind, checkpointPurpose: current.state.analysisCheckpoint?.purpose, workspaces: works.map(work => ({ purpose: work.purpose, phase: work.phase, sequence: work.sequence, filesRead: work.filesRead, resultCount: work.resultCount })) }; } catch {} fs.writeFileSync(path.join(fixture, 'failure.json'), JSON.stringify({ error: String(error.stack || error), results, observations, catalogRows, recoveryOnly, phase }, null, 2) + '\n'); console.error(error); process.exitCode = 1; }
