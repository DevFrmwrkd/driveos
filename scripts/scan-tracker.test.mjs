import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(repository, "apps/web/src/lib/scan-tracker.ts"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const exports = {};
new Function("exports", code)(exports);
const { makeScanTracker, safeTrackerFailureReason } = exports;
const NOW = Date.parse("2026-12-04T05:00:00Z");
const TENANT = "workspace-a";
const idle = { status: "idle", catalogCurrent: false, lastRunAt: null, completedAt: null, error: null };
const verified = { status: "completed", catalogCurrent: true, lastRunAt: NOW - 50_000, completedAt: NOW - 10_000, validatedAt: NOW - 10_000, error: null };

test("tracker redaction matches Activity for credentials, signed URLs and truncated input", () => {
  const activity = {};
  const activityCode = ts.transpileModule(fs.readFileSync(path.join(repository, "convex/activityFailure.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function("exports", activityCode)(activity);
  const cases = [
    "Bearer synthetic-bearer claim_token=synthetic-claim https://example.invalid/file?signature=synthetic-signature",
    'EACCES: authorization="Basic synthetic-basic" api_key=synthetic-api Convex synthetic-convex',
    "-----BEGIN PRIVATE KEY-----\nsynthetic-key\n-----END PRIVATE KEY-----",
    "ghp_syntheticgithubtoken github_pat_syntheticfinegrained " + "a".repeat(64),
    "https://user:synthetic-password@example.invalid/file?custom_secret=synthetic-query",
    "Error " + "eyJ" + "A".repeat(20_000) + ".payload.signature",
    "Error eyJheader." + "B".repeat(20_000) + ".signature",
    "Error " + "x".repeat(30_000),
  ];
  for (const value of cases) {
    const result = safeTrackerFailureReason(value);
    assert.equal(result, activity.safeFailureReason(value));
    assert.ok(result.length <= 2000);
    assert.doesNotMatch(result, /synthetic-(?:bearer|claim|signature|basic|api|convex|key|password|query)|eyJ|AAAA|BBBB/);
  }
  assert.equal(safeTrackerFailureReason(null, "No saved reason"), "No saved reason");
  assert.equal(safeTrackerFailureReason("\u0000", "No saved reason"), "No saved reason");
});

test("current and historical job reasons are redacted without changing stored error evidence", () => {
  const raw = "Bearer synthetic-bearer claim_token=synthetic-claim https://example.invalid/file?signature=synthetic-signature";
  const input = fixture({ jobs: [job({ status: "failed", result: { driveId: "drive-a", analyzeAfterScan: true, error: raw } }),
    job({ _id: "older-job", scanBatchId: "older-batch", createdAt: NOW - 360_000, status: "failed", result: { driveId: "drive-a", analyzeAfterScan: true, error: raw } })] });
  const before = structuredClone(input);
  const model = makeScanTracker(input);
  assert.match(model.current.rows[0].detail, /\[redacted\]/);
  assert.match(model.history[0].rows[0].detail, /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(model), /synthetic-(?:bearer|claim|signature)/);
  assert.deepEqual(input, before);
});

test("analysis reasons are bounded and redacted with and without a current scan", () => {
  const raw = "Bearer synthetic-bearer claim_token=synthetic-claim https://example.invalid/file?signature=synthetic-signature " + "x".repeat(30_000);
  for (const input of [completeFixture({ analysis: { ...idle, status: "failed", error: raw } }),
    fixture({ jobs: [], analysis: { ...idle, status: "failed", error: raw } })]) {
    const before = structuredClone(input), model = makeScanTracker(input);
    assert.ok(model.detail.length <= 2000);
    assert.ok(model.analysis.error.length <= 2000);
    assert.doesNotMatch(JSON.stringify(model), /synthetic-(?:bearer|claim|signature)/);
    assert.deepEqual(input, before);
  }
});

function job(overrides = {}) {
  return { _id: "job-a", tenantId: TENANT, action: "scan", status: "approved", machineId: "machine-a",
    createdAt: NOW - 180_000, updatedAt: NOW - 180_000, scanBatchId: "batch-a", scanBatchSize: 1,
    result: { driveId: "drive-a", analyzeAfterScan: true }, ...overrides };
}
function scan(overrides = {}) {
  return { _id: "session-a", tenantId: TENANT, machineId: "machine-a", driveId: "drive-a",
    startedAt: NOW - 120_000, completedAt: NOW - 60_000, status: "completed", filesScanned: 1234, errorsCount: 0,
    agentVersion: "1.2.5", ...overrides };
}
function fixture(overrides = {}) {
  return { tenantId: TENANT, now: NOW, jobs: [job()], scans: [],
    drives: [{ _id: "drive-a", tenantId: TENANT, label: "Media A", machineId: "machine-a" },
      { _id: "drive-b", tenantId: TENANT, label: "Media B", machineId: "machine-b" }],
    agents: [{ _id: "machine-a", tenantId: TENANT, name: "Mac Mini M6", agentVersion: "1.2.3", platform: "darwin", status: "online", lastSeenAt: NOW - 1_000 },
      { _id: "machine-b", tenantId: TENANT, name: "Office PC", agentVersion: "1.2.5", platform: "win32", status: "online", lastSeenAt: NOW - 1_000 }],
    analysis: idle, windows: { jobsLimited: false, scansLimited: false }, ...overrides };
}
function completeFixture(overrides = {}) {
  return fixture({ jobs: [job({ status: "completed", updatedAt: NOW - 55_000,
    result: { driveId: "drive-a", analyzeAfterScan: true, sessionId: "session-a" } })], scans: [scan()], analysis: verified, ...overrides });
}

test("a queued attempt shows its owning machine/version and never invents scan progress", () => {
  const model = makeScanTracker(fixture());
  assert.equal(model.status, "waiting");
  assert.equal(model.current.source, "web");
  assert.equal(model.current.grouping, "batch");
  assert.equal(model.totalDrives, 1);
  assert.equal(model.current.rows[0].label, "Waiting");
  assert.equal(model.current.rows[0].machineName, "Mac Mini M6");
  assert.equal(model.current.rows[0].agentVersion, "1.2.3");
  assert.equal(model.current.rows[0].updateRequired, true);
  assert.equal(model.current.rows[0].filesScanned, null);
  assert.equal(model.current.verifiedAt, null);
});

test("only a fresh, leased job proves a scan request is running", () => {
  const running = job({ status: "running", updatedAt: NOW - 1_000, leaseRequired: true, attempts: 1, leaseExpiresAt: NOW + 60_000 });
  const model = makeScanTracker(fixture({ jobs: [running] }));
  assert.equal(model.status, "scanning");
  assert.equal(model.current.rows[0].evidence, "lease");
  assert.equal(model.current.rows[0].filesScanned, null);
  assert.equal(model.stages[1].status, "active");
  for (const change of [{ leaseExpiresAt: NOW }, { updatedAt: NOW - 121_000 }, { leaseRequired: false }, { attempts: 0 }, { updatedAt: NOW + 1 }]) {
    const expired = makeScanTracker(fixture({ jobs: [{ ...running, ...change }] }));
    assert.equal(expired.status, "needs-attention");
    assert.equal(expired.current.rows[0].status, "unconfirmed");
  }
});

test("an open zero-count receipt is unconfirmed even when the agent was just seen", () => {
  const model = makeScanTracker(fixture({ jobs: [], scans: [scan({ status: "running", completedAt: undefined, filesScanned: 0 })] }));
  assert.equal(model.current, null);
  assert.equal(model.agentReports.length, 1);
  assert.equal(model.agentReports[0].status, "unconfirmed");
  assert.equal(model.agentReports[0].filesScanned, null);
  assert.match(model.agentReports[0].detail, /does not confirm that scanning is still active/);
});

test("a clean linked scan and later current analysis verify success", () => {
  const model = makeScanTracker(completeFixture());
  assert.equal(model.status, "ready");
  assert.equal(model.completedDrives, 1);
  assert.equal(model.current.rows[0].filesScanned, 1234);
  assert.equal(model.current.rows[0].scanCompleted, true);
  assert.equal(model.current.verifiedAt, verified.validatedAt);
  assert.ok(model.stages.every(stage => stage.status === "done"));
});

test("scanning and analysis have separate states and validation must follow the scan", () => {
  const running = makeScanTracker(completeFixture({ analysis: { ...idle, status: "running" } }));
  assert.equal(running.status, "analyzing");
  assert.equal(running.stages[1].status, "done");
  assert.equal(running.stages[2].status, "active");
  assert.equal(running.stages[3].status, "waiting");
  for (const analysis of [{ ...verified, catalogCurrent: false }, { ...verified, validatedAt: NOW - 90_000 },
    { ...verified, validatedAt: NOW + 1 }, { ...verified, validatedAt: Number.NaN },
    { ...verified, validatedAt: null, completedAt: null }, { ...verified, status: "failed", error: "Analysis exceeded its budget." }]) {
    const model = makeScanTracker(completeFixture({ analysis }));
    assert.notEqual(model.status, "ready");
    assert.equal(model.current.verifiedAt, null);
  }
  const olderBackend = makeScanTracker(completeFixture({ analysis: { ...verified, validatedAt: undefined } }));
  assert.equal(olderBackend.status, "ready", "A real completion receipt supports older analysis backends.");
});

test("missing or foreign completion receipts cannot turn a completed job green", () => {
  const mutations = [
    input => { input.scans = []; },
    input => { input.scans[0].tenantId = "other-workspace"; },
    input => { input.scans[0].machineId = "machine-b"; },
    input => { input.scans[0].driveId = "drive-b"; },
    input => { input.scans[0].startedAt = NOW - 200_000; },
    input => { input.scans[0].completedAt = NOW - 130_000; },
    input => { input.scans[0].completedAt = NOW + 1; },
    input => { input.scans[0].errorsCount = undefined; },
    input => { input.jobs[0].result.scanSessionId = "different-session"; },
    input => { input.drives[0].machineId = "machine-b"; },
    input => { input.drives = []; },
  ];
  for (const mutate of mutations) {
    const input = completeFixture(); mutate(input);
    const model = makeScanTracker(input);
    assert.equal(model.status, "needs-attention");
    assert.equal(model.current.rows[0].status, "unconfirmed");
  }
});

test("partial receipts, contradictory partial results and cancellations are not success", () => {
  for (const mutate of [
    input => { input.scans[0].status = "partial"; input.scans[0].errorsCount = 1; },
    input => { input.scans[0].errorsCount = 2; },
    input => { input.jobs[0].result.partial = true; },
    input => { input.jobs[0].result.errorsCount = 1; },
    input => { input.jobs[0].status = "cancelled"; },
  ]) {
    const input = completeFixture(); mutate(input);
    assert.equal(makeScanTracker(input).status, "needs-attention");
  }
});

test("a failed post-scan request can retain the clean filesystem scan receipt", () => {
  const input = completeFixture({ analysis: { ...idle, status: "failed", error: "Analyzer could not finish." } });
  input.jobs[0].status = "failed";
  input.jobs[0].result.error = "Could not request analysis.";
  const model = makeScanTracker(input);
  assert.equal(model.status, "needs-attention");
  assert.equal(model.current.rows[0].scanCompleted, true);
  assert.equal(model.current.rows[0].label, "Scan finished; follow-up failed");
  assert.equal(model.current.rows[0].filesScanned, 1234);
  assert.equal(model.stages[3].status, "waiting");
});

test("a declared batch cannot succeed with missing members or inconsistent sizes", () => {
  for (const size of [2, undefined, 0, -1, 1.5, Number.NaN]) {
    const input = completeFixture(); input.jobs[0].scanBatchSize = size;
    const model = makeScanTracker(input);
    assert.equal(model.status, "needs-attention");
    assert.equal(model.current.completeWindow, false);
  }
  const explicit = makeScanTracker(completeFixture({ windows: { jobsLimited: true, scansLimited: true } }));
  assert.equal(explicit.status, "ready", "A complete explicitly sized batch remains verifiable in a bounded history window.");
  assert.equal(explicit.windows.jobsLimited, true);
});

test("legacy grouping is marked as inferred and fails closed at the job window limit", () => {
  const input = completeFixture(); delete input.jobs[0].scanBatchId; delete input.jobs[0].scanBatchSize;
  const model = makeScanTracker(input);
  assert.equal(model.status, "ready");
  assert.equal(model.current.grouping, "legacy");
  assert.match(model.detail, /visible scan requests/);
  assert.equal(model.current.expectedDrives, null);
  input.windows.jobsLimited = true;
  assert.equal(makeScanTracker(input).status, "needs-attention");
});

test("explicit batch identities stay separate even when request timestamps coincide", () => {
  const input = fixture({ jobs: [job(), job({ _id: "job-b", scanBatchId: "batch-b", machineId: "machine-b", result: { driveId: "drive-b", analyzeAfterScan: true } })] });
  const model = makeScanTracker(input);
  assert.equal(model.current.rows.length, 1);
  assert.equal(model.history.length, 1);
  assert.notEqual(model.current.id, model.history[0].id);
  assert.equal(model.otherOpenRequests.length, 1);
});

test("tenant switches/loading cannot retain a previous workspace's rows or analysis", () => {
  const input = completeFixture();
  for (const tenantId of [null, undefined, "other-workspace"]) {
    const model = makeScanTracker({ ...input, tenantId });
    assert.equal(model.current, null);
    assert.deepEqual(model.history, []);
    assert.deepEqual(model.agentReports, []);
    assert.notEqual(model.status, "ready");
  }
  const loading = makeScanTracker({ ...input, loading: true });
  assert.equal(loading.status, "loading");
  assert.equal(loading.analysisCurrent, false);
  assert.equal(loading.analysis, undefined);
  assert.equal(loading.current, null);
});

test("foreign tenant rows and nonexplicit/background jobs are excluded", () => {
  const input = fixture({ jobs: [job({ tenantId: "other-workspace" }), job({ _id: "background", result: { driveId: "drive-a" } }), job({ _id: "cleanup", action: "quarantine" })],
    scans: [scan({ tenantId: "other-workspace", analysisRequested: true })] });
  const model = makeScanTracker(input);
  assert.equal(model.current, null);
  assert.deepEqual(model.agentReports, []);
  assert.deepEqual(model.otherOpenRequests, []);
});

test("unlinked background scans cannot replace or clear a failed current request", () => {
  const failed = job({ status: "failed", updatedAt: NOW - 100_000, result: { driveId: "drive-a", analyzeAfterScan: true, error: "Another scan is running." } });
  const model = makeScanTracker(fixture({ jobs: [failed], scans: [scan({ startedAt: NOW - 90_000 })], analysis: verified }));
  assert.equal(model.current.source, "web");
  assert.equal(model.status, "needs-attention");
  assert.equal(model.current.rows[0].scanCompleted, false);
  assert.equal(model.current.rows[0].recovered, false);
  assert.equal(model.agentReports[0].status, "completed");
});

test("a newer explicit desktop scan is a single-drive attempt, never an invented cycle", () => {
  const failed = job({ status: "failed", updatedAt: NOW - 100_000, result: { driveId: "drive-a", analyzeAfterScan: true, error: "Another scan is running." } });
  const model = makeScanTracker(fixture({ jobs: [failed], scans: [scan({ startedAt: NOW - 90_000, analysisRequested: true })], analysis: verified }));
  assert.equal(model.current.source, "desktop");
  assert.equal(model.current.grouping, "desktop");
  assert.equal(model.totalDrives, 1);
  assert.equal(model.status, "ready");
  assert.equal(model.history[0].recovered, true);
  assert.equal(model.history[0].rows[0].status, "failed", "History preserves the actual failed request.");
  assert.equal(model.history[0].rows[0].recovered, true);
  assert.equal(model.otherAttentionRequests.length, 0);
});

test("a desktop success cannot hide another owning machine's failed request", () => {
  const failed = job({ status: "failed", updatedAt: NOW - 100_000, result: { driveId: "drive-a", analyzeAfterScan: true, error: "Another scan is running." } });
  const model = makeScanTracker(fixture({ jobs: [failed], scans: [scan({ _id: "session-b", machineId: "machine-b", driveId: "drive-b", startedAt: NOW - 90_000, analysisRequested: true })], analysis: verified }));
  assert.equal(model.current.status, "ready");
  assert.equal(model.status, "needs-attention");
  assert.equal(model.otherAttentionRequests.length, 1);
  assert.equal(model.otherAttentionRequests[0].driveName, "Media A");
  assert.equal(model.history[0].recovered, false);
});

test("earlier live requests remain visible and block an overall success banner", () => {
  const input = completeFixture();
  input.jobs.push(job({ _id: "earlier-b", createdAt: NOW - 200_000, updatedAt: NOW - 200_000, scanBatchId: "earlier", machineId: "machine-b", result: { driveId: "drive-b", analyzeAfterScan: true } }));
  const model = makeScanTracker(input);
  assert.equal(model.current.status, "ready");
  assert.equal(model.status, "waiting");
  assert.equal(model.otherOpenRequests.length, 1);
  assert.match(model.title, /Earlier scan requests/);
});

test("historical recovery requires the latest same-owner clean scan and a later validation", () => {
  const failed = job({ status: "failed", updatedAt: NOW - 100_000, result: { driveId: "drive-a", analyzeAfterScan: true, error: "Busy" } });
  const latestJob = job({ _id: "job-b", status: "approved", machineId: "machine-b", createdAt: NOW - 40_000, updatedAt: NOW - 40_000, scanBatchId: "newer", result: { driveId: "drive-b", analyzeAfterScan: true } });
  const baseline = fixture({ jobs: [failed, latestJob], scans: [scan({ startedAt: NOW - 90_000 })], analysis: verified });
  assert.equal(makeScanTracker(baseline).history[0].recovered, true);
  for (const change of [
    input => { input.scans.push(scan({ _id: "later-partial", status: "partial", errorsCount: 1, startedAt: NOW - 30_000, completedAt: NOW - 20_000 })); },
    input => { input.scans.push(scan({ _id: "tied-partial", status: "partial", errorsCount: 1, startedAt: NOW - 90_000 })); },
    input => { input.scans[0].machineId = "machine-b"; },
    input => { input.scans[0].driveId = "drive-b"; },
    input => { input.analysis = { ...verified, validatedAt: NOW - 80_000 }; },
    input => { input.jobs[0].updatedAt = undefined; },
  ]) {
    const input = structuredClone(baseline); change(input);
    assert.equal(makeScanTracker(input).history[0].recovered, false);
  }
});

test("a linked desktop receipt remains part of its web request", () => {
  const input = completeFixture(); input.scans[0].analysisRequested = true;
  const model = makeScanTracker(input);
  assert.equal(model.current.source, "web");
  assert.equal(model.history.length, 0);
});

test("unlinked desktop reports are owner-scoped and tied running receipts remain unconfirmed", () => {
  const input = fixture({ jobs: [], scans: [scan({ _id: "a" }), scan({ _id: "b", status: "running", completedAt: undefined }), scan({ _id: "foreign-drive", driveId: "drive-b" })] });
  const model = makeScanTracker(input);
  assert.equal(model.agentReports.length, 1);
  assert.equal(model.agentReports[0].status, "unconfirmed");
  assert.equal(model.agentReports[0].scanCompleted, false);
});

test("invalid request times fail closed rather than silently selecting a green older attempt", () => {
  for (const createdAt of [undefined, Number.NaN, NOW + 1, -1, Number.POSITIVE_INFINITY]) {
    const input = completeFixture();
    input.jobs.push(job({ _id: "unknown-time", createdAt, scanBatchId: "unknown", result: { driveId: "drive-b", analyzeAfterScan: true } }));
    const model = makeScanTracker(input);
    assert.equal(model.status, "needs-attention");
    assert.equal(model.current.createdAt, null);
  }
});

test("empty history explains stale or current analysis without inventing a scan attempt", () => {
  const stale = makeScanTracker(fixture({ jobs: [], scans: [], analysis: { ...verified, status: "stale", catalogCurrent: false } }));
  assert.equal(stale.current, null);
  assert.equal(stale.status, "needs-attention");
  assert.match(stale.detail, /catalog has changed/);
  const current = makeScanTracker(fixture({ jobs: [], analysis: verified }));
  assert.equal(current.current, null);
  assert.equal(current.status, "idle");
  assert.match(current.detail, /latest catalog analysis is current/);
});

test("unknown versions remain unknown and prereleases do not satisfy the stable update", () => {
  for (const [version, updateRequired] of [[undefined, false], ["unknown", false], ["1.2.3", true], ["v1.2.5", false], ["1.2.5-beta.1", true], ["1.2.5+build", false], ["1.2.6", false], ["2.0.0", false]]) {
    const input = fixture(); input.agents[0].agentVersion = version;
    const row = makeScanTracker(input).current.rows[0];
    assert.equal(row.updateRequired, updateRequired, String(version));
    assert.equal(row.agentVersion, version || null);
  }
});

test("the adapter does not mutate subscribed data", () => {
  const input = completeFixture(); const original = structuredClone(input);
  makeScanTracker(input); assert.deepEqual(input, original);
});

test("malformed legacy job error values remain safe display text", () => {
  const model = makeScanTracker(fixture({ jobs: [job({ status: "failed", result: { driveId: "drive-a", analyzeAfterScan: true, error: { nested: "not display text" } } })] }));
  assert.equal(typeof model.current.rows[0].detail, "string");
  assert.match(model.current.rows[0].detail, /reported that this scan request failed/);
});

test("an explicit desktop receipt cannot turn green beside a tied running or partial receipt", () => {
  for (const status of ["running", "partial", "completed"]) {
    const receipt = scan({ analysisRequested: true });
    const tied = scan({ _id: "other-at-same-time", status,
      completedAt: status === "running" ? undefined : receipt.completedAt,
      errorsCount: status === "partial" ? 1 : 0 });
    const model = makeScanTracker(fixture({ jobs: [], scans: [receipt, tied], analysis: verified }));
    assert.equal(model.current.source, "desktop");
    assert.equal(model.status, "needs-attention");
    assert.equal(model.current.completeWindow, false);
    assert.equal(model.agentReports[0].status, "unconfirmed");
    assert.equal(model.agentReports[0].filesScanned, null);
  }
});

test("batch size cannot be satisfied by repeating a job or the same owning drive", () => {
  const input = completeFixture();
  input.jobs[0].scanBatchSize = 2;
  for (const duplicate of [structuredClone(input.jobs[0]), { ...structuredClone(input.jobs[0]), _id: "second-job-same-drive" }]) {
    const model = makeScanTracker({ ...input, jobs: [input.jobs[0], duplicate] });
    assert.equal(model.status, "needs-attention");
    assert.equal(model.current.completeWindow, false);
    assert.ok(model.stages.some(stage => stage.status !== "done"));
  }
});

test("a job must report completion after its scan receipt before it can be verified", () => {
  for (const updatedAt of [undefined, NOW - 190_000, NOW - 70_000, NOW + 1, Number.NaN]) {
    const input = completeFixture(); input.jobs[0].updatedAt = updatedAt;
    const model = makeScanTracker(input);
    assert.equal(model.status, "needs-attention");
    assert.equal(model.current.rows[0].status, "unconfirmed");
    assert.equal(model.current.rows[0].scanCompleted, false);
  }
});

test("a clean linked scan can wait for manual analysis without requiring another disk scan", () => {
  for (const status of ["queued", "running"]) {
    const input = completeFixture({ analysis: { ...idle, status } });
    input.jobs[0].status = "failed";
    input.jobs[0].result.error = "The analysis handoff failed.";
    const model = makeScanTracker(input);
    assert.equal(model.status, "analyzing");
    assert.equal(model.completedDrives, 1);
    assert.equal(model.current.rows[0].status, "failed");
    assert.equal(model.current.rows[0].recovered, false);
    assert.equal(model.stages[1].status, "done");
    assert.equal(model.stages[2].status, "active");
  }
});

test("manual analysis recovers only an exact clean linked receipt after the request failed", () => {
  for (const analysisRequested of [true, false, undefined]) {
    const input = completeFixture();
    input.jobs[0].status = "failed";
    input.jobs[0].updatedAt = NOW - 30_000;
    input.jobs[0].result.error = "The analysis handoff failed.";
    input.scans[0].analysisRequested = analysisRequested;
    const model = makeScanTracker(input);
    assert.equal(model.status, "ready");
    assert.equal(model.current.rows[0].recovered, true);
    assert.equal(model.current.rows[0].label, "Request error recovered");
    assert.match(model.current.rows[0].detail, /Original request error: The analysis handoff failed/);
    assert.equal(input.jobs[0].status, "failed", "The original backend job is never rewritten.");
    const tooEarly = makeScanTracker({ ...input, analysis: { ...verified, validatedAt: NOW - 40_000 } });
    assert.equal(tooEarly.status, "needs-attention", "Analysis after the scan but before the handoff failure is not a verified recovery.");
    assert.equal(tooEarly.current.rows[0].recovered, false);
  }
});

test("manual recovery cannot promote partial scans, missing links, or invalid failure times", () => {
  for (const change of [
    input => { input.jobs[0].result.partial = true; },
    input => { input.jobs[0].result.errorsCount = 1; },
    input => { delete input.jobs[0].result.sessionId; },
    input => { input.jobs[0].updatedAt = undefined; },
    input => { input.jobs[0].updatedAt = NOW - 90_000; },
    input => { input.scans[0].status = "partial"; input.scans[0].errorsCount = 1; },
  ]) {
    const input = completeFixture(); input.jobs[0].status = "failed";
    input.jobs[0].result.error = "Follow-up failed."; change(input);
    const model = makeScanTracker(input);
    assert.equal(model.status, "needs-attention");
    assert.equal(model.current.rows[0].recovered, false);
  }
});
