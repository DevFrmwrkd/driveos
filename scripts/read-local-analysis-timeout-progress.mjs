// Read-only diagnostics for this gate's owned anonymous loopback deployment.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ConvexHttpClient } from 'convex/browser';
import { anyApi } from 'convex/server';
const app = fs.realpathSync(process.argv[2]), fixture = fs.realpathSync(process.argv[3]), area = path.dirname(app);
assert.equal(path.basename(app), 'app'); assert.match(path.basename(area), /^driveos-scan-analysis-e2e-[A-Za-z0-9]+$/);
assert.equal(path.dirname(fixture), path.join(area, 'data')); assert.match(path.basename(fixture), /^driveos-analysis-timeout-[A-Za-z0-9]+$/);
const config = JSON.parse(fs.readFileSync(path.join(app, '.convex/local/default/config.json'), 'utf8'));
assert.equal(config.deploymentName, 'anonymous-agent'); assert.equal(config.ports.cloud, 3260); assert.equal(config.ports.site, 3261);
const agent = JSON.parse(fs.readFileSync(path.join(fixture, 'agent-home/driveos-config.json'), 'utf8'));
assert.equal(agent.convexUrl, 'http://127.0.0.1:3261');
const identity = await fetch(agent.convexUrl + '/api/agentIdentity', { method: 'POST', headers: { Authorization: 'Bearer ' + agent.authToken, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10000), redirect: 'error' });
assert.equal(identity.status, 200); const { tenantId } = await identity.json();
const admin = new ConvexHttpClient('http://127.0.0.1:3260', { logger: false }); admin.setAdminAuth(config.adminKey);
const current = await admin.query(anyApi.qaScanAnalysisReview.state, { tenantId });
const workspaces = await admin.query(anyApi.qaScanAnalysisReview.timeoutWorkspaces, { tenantId });
let cursor = null; const trace = [];
do { const page = await admin.query(anyApi.qaScanAnalysisReview.timeoutTracePage, { tenantId, cursor }); trace.push(...page.page.filter(row => row.action === 'qa_timeout_step').map(row => row.metadata)); cursor = page.isDone ? null : page.continueCursor; } while (cursor);
const summary = { at: new Date().toISOString(), analysisStatus: current.state.analysisStatus, scheduled: current.scheduled?.state?.kind ?? null,
  checkpoint: current.state.analysisCheckpoint ? { purpose: current.state.analysisCheckpoint.purpose, generation: current.state.analysisCheckpoint.generation, deadline: current.state.analysisCheckpoint.deadline } : null,
  workspaces: workspaces.map(work => ({ purpose: work.purpose, phase: work.phase, sequence: work.sequence, filesRead: work.filesRead, resultCount: work.resultCount, status: work.status })),
  invocationCount: trace.length, continuationCount: trace.filter(row => row.name === 'analysisRunner.advance').length, maxServiceCalls: Math.max(0, ...trace.map(row => row.calls)),
  lastInvocations: trace.slice(-5).map(row => ({ name: row.name, calls: row.calls, failed: row.failed })) };
fs.writeFileSync(path.join(fixture, 'phase-progress.json'), JSON.stringify(summary, null, 2) + '\n'); console.log(JSON.stringify(summary));
