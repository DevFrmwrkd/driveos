import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

// Exercise the actual pure adapter. No backend, credentials or production
// functions are loaded by these model regressions.
const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const source = fs.readFileSync(
  path.join(repository, "apps/web/src/app/v2/live-model.ts"),
  "utf8",
);
const code = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const exports = {};
new Function("exports", code)(exports);
const { makeDashboardModel, isAgentConnected } = exports;

const NOW = Date.parse("2026-12-03T09:00:00Z");
const TB = 1024 ** 4;
function fixture() {
  const input = {
    now: NOW,
    context: {
      tenant: { id: "tenant-a", name: "Workspace A" },
      member: { name: "Editor A", email: "editor@example.test", role: "admin" },
    },
    drives: [
      {
        _id: "drive-a",
        tenantId: "tenant-a",
        label: "Media A",
        machineId: "agent-a",
        mountPath: "/media/a",
        usedBytes: 0.9 * TB,
        capacityBytes: TB,
        freeBytes: 0.1 * TB,
      },
    ],
    agents: [
      {
        _id: "agent-a",
        tenantId: "tenant-a",
        name: "Agent A",
        platform: "darwin",
        agentVersion: "1.2.4",
        status: "online",
        lastSeenAt: NOW - 60_000,
      },
    ],
    scans: [],
    jobs: [],
    audit: [],
    analysis: {
      status: "idle",
      catalogCurrent: false,
      lastRunAt: null,
      completedAt: null,
      error: null,
      maxFiles: 250000,
    },
  };
  const scan = (patch = {}) => ({
    _id: "scan-a",
    tenantId: "tenant-a",
    machineId: "agent-a",
    driveId: "drive-a",
    rootPath: "/media/a",
    startedAt: NOW - 2 * 60_000,
    status: "running",
    filesScanned: 0,
    errorsCount: 0,
    ...patch,
  });
  const job = (patch = {}) => ({
    _id: "job-a",
    tenantId: "tenant-a",
    machineId: "agent-a",
    action: "scan",
    status: "approved",
    createdAt: NOW - 4 * 60_000,
    updatedAt: NOW - 4 * 60_000,
    leaseRequired: true,
    result: {
      driveId: "drive-a",
      rootPath: "/media/a",
      analyzeAfterScan: true,
    },
    ...patch,
  });
  return { input, scan, job, model: () => makeDashboardModel(input) };
}

test("empty, signed-out and transitioning workspaces retain no previous data", () => {
  const f = fixture();
  assert.equal(f.model().drives.length, 1);
  for (const context of [null, undefined, { tenant: null, member: {} }]) {
    const model = makeDashboardModel({ ...f.input, context });
    assert.deepEqual(model.drives, []);
    assert.deepEqual(model.agents, []);
    assert.deepEqual(model.queue, []);
    assert.deepEqual(model.activity, []);
    assert.equal(model.member.canScan, false);
    assert.equal(model.analysis.status, "idle");
  }
});

test("explicit foreign and missing tenant rows never enter any collection", () => {
  const f = fixture();
  const foreignDrive = {
    ...f.input.drives[0],
    _id: "drive-foreign",
    tenantId: "tenant-b",
  };
  f.input.drives.push(foreignDrive, {
    ...foreignDrive,
    _id: "drive-unscoped",
    tenantId: undefined,
  });
  f.input.agents.push({
    ...f.input.agents[0],
    _id: "agent-foreign",
    tenantId: "tenant-b",
  });
  f.input.scans.push(f.scan({ tenantId: "tenant-b" }));
  f.input.jobs.push(f.job({ tenantId: "tenant-b", status: "cancelled" }));
  f.input.audit.push({
    _id: "audit-foreign",
    tenantId: "tenant-b",
    action: "scan_start",
    createdAt: NOW,
    message: "Foreign message",
  });
  const model = f.model();
  assert.equal(model.drives.length, 1);
  assert.equal(model.agents.length, 1);
  assert.equal(model.drives[0].scanStatus, "idle");
  assert.deepEqual(model.history, []);
  assert.deepEqual(model.activity, []);
});

test("agent connectivity uses heartbeat age and rejects future, offline and pending records", () => {
  const f = fixture(),
    agent = f.input.agents[0];
  assert.equal(isAgentConnected(agent, NOW), true);
  assert.equal(
    isAgentConnected({ ...agent, lastSeenAt: NOW - 300_000 }, NOW),
    true,
  );
  for (const patch of [
    { lastSeenAt: NOW - 300_001 },
    { lastSeenAt: NOW + 1 },
    { lastSeenAt: 0 },
    { status: "offline" },
    { platform: "pending" },
  ]) {
    assert.equal(
      isAgentConnected({ ...agent, ...patch }, NOW),
      false,
      JSON.stringify(patch),
    );
  }
});

test("scan eligibility excludes cloud and unowned drives without blocking stale registered agents", () => {
  const f = fixture();
  f.input.agents[0].lastSeenAt = NOW - 86_400_000;
  assert.equal(f.model().drives[0].scannable, true);
  assert.equal(f.model().agents[0].connected, false);
  f.input.drives[0].tier = "cloud";
  assert.equal(f.model().drives[0].scannable, false);
  f.input.drives[0].tier = "working";
  f.input.drives[0].machineId = undefined;
  assert.equal(f.model().drives[0].scannable, false);
  f.input.drives[0].machineId = "foreign-agent";
  f.input.agents.push({ ...f.input.agents[0], _id: "foreign-agent", tenantId: "tenant-b" });
  assert.equal(f.model().drives[0].scannable, false);
});

test("all full drive byte totals are used and known zero space stays zero", () => {
  const f = fixture();
  f.input.drives[0].freeBytes = 0;
  f.input.drives.push({
    ...f.input.drives[0],
    _id: "drive-b",
    usedBytes: 2 * TB,
    capacityBytes: 3 * TB,
    freeBytes: TB,
  });
  const model = f.model();
  assert.equal(model.drives[0].freeTB, 0);
  assert.equal(
    model.drives.reduce((sum, drive) => sum + drive.usedTB, 0),
    2.9,
  );
  assert.equal(
    model.drives.reduce((sum, drive) => sum + drive.capacityTB, 0),
    4,
  );
  assert.equal(model.drives[0].fileCount, null);
});

test("approved and queued requests remain waiting with no claimed start time", () => {
  const f = fixture();
  f.input.jobs.push(f.job(), f.job({ _id: "job-b", status: "queued" }));
  const model = f.model();
  assert.deepEqual(
    model.queue.map((job) => job.status),
    ["queued", "queued"],
  );
  assert.equal(model.drives[0].scanStatus, "queued");
  assert.ok(model.queue.every((job) => job.startedAt === null));
  assert.match(model.queue[0].reason, /Waiting/);
});

test("a running job needs an unexpired lease and current heartbeat, without exposing a token", () => {
  const f = fixture();
  f.input.jobs.push(
    f.job({
      status: "running",
      attempts: 1,
      leaseExpiresAt: NOW + 100_000,
      updatedAt: NOW - 20_000,
    }),
  );
  const model = f.model();
  assert.equal(model.queue[0].status, "running");
  assert.equal(
    model.queue[0].startedAt,
    null,
    "A heartbeat is not a start time",
  );
  assert.equal(model.drives[0].scanStatus, "scanning");
  assert.equal(model.drives[0].scanningEvidence, "leased");
  assert.equal("claimToken" in model.queue[0], false);
});

test("expired leases, missing attempts and stale heartbeats report unconfirmed execution", () => {
  for (const patch of [
    { leaseExpiresAt: NOW },
    { leaseExpiresAt: undefined },
    { attempts: 0 },
    { leaseRequired: undefined },
    { updatedAt: NOW - 120_001 },
    { updatedAt: NOW + 1 },
  ]) {
    const f = fixture();
    f.input.jobs.push(
      f.job({
        status: "running",
        attempts: 1,
        leaseRequired: true,
        updatedAt: NOW - 10_000,
        leaseExpiresAt: NOW + 60_000,
        ...patch,
      }),
    );
    const model = f.model();
    assert.equal(model.queue[0].status, "unconfirmed", JSON.stringify(patch));
    assert.equal(model.drives[0].scanStatus, "unconfirmed");
    assert.equal(model.drives[0].scanningEvidence, null);
  }
});

test("fresh latest background sessions are reported evidence, never leased confirmation", () => {
  const f = fixture();
  f.input.scans.push(f.scan());
  const model = f.model();
  assert.equal(model.drives[0].scanStatus, "scanning");
  assert.equal(model.drives[0].scanningEvidence, "recent-session");
  assert.equal(
    model.drives[0].currentScanStartedAt,
    new Date(NOW - 120_000).toISOString(),
  );
  assert.deepEqual(model.queue, []);
  assert.equal(
    model.drives[0].fileCount,
    null,
    "An unfinished session is not a catalog count",
  );
});

test("registration immediately before session creation counts only as recent reported evidence", () => {
  const f = fixture();
  const session = f.scan();
  f.input.scans.push(session);
  f.input.agents[0].lastSeenAt = session.startedAt - 1000;
  assert.equal(f.model().drives[0].scanStatus, "scanning");
  assert.equal(f.model().drives[0].scanningEvidence, "recent-session");
  f.input.agents[0].lastSeenAt = session.startedAt - 120_001;
  assert.equal(f.model().agents[0].connected, true, "Registration is recent but too early for this session");
  assert.equal(f.model().drives[0].scanStatus, "unconfirmed");
});

test("old, future or unheartbeated background sessions never look currently active", () => {
  for (const patch of [{ startedAt: NOW - 600_001 }, { startedAt: NOW + 1 }]) {
    const f = fixture();
    f.input.scans.push(f.scan(patch));
    assert.notEqual(f.model().drives[0].scanStatus, "scanning");
  }
  const f = fixture();
  f.input.scans.push(f.scan());
  f.input.agents[0].lastSeenAt = NOW - 500_000;
  assert.equal(f.model().drives[0].scanStatus, "unconfirmed");
});

test("a newer completed, removed-drive or tied session prevents an old running session from claiming machine activity", () => {
  for (const next of [
    {
      _id: "next",
      status: "completed",
      startedAt: NOW - 30_000,
      completedAt: NOW - 10_000,
    },
    { _id: "next", driveId: "removed-drive", startedAt: NOW - 30_000 },
    { _id: "next" },
  ]) {
    const f = fixture();
    f.input.scans.push(f.scan(), f.scan(next));
    assert.notEqual(
      f.model().drives[0].scanningEvidence,
      "recent-session",
      JSON.stringify(next),
    );
  }
});

test("scan records cannot claim another machine's drive", () => {
  const f = fixture();
  f.input.scans.push(f.scan({ machineId: "other-machine" }));
  f.input.jobs.push(
    f.job({
      machineId: "other-machine",
      status: "running",
      attempts: 1,
      leaseExpiresAt: NOW + 60_000,
      updatedAt: NOW - 1000,
    }),
  );
  const model = f.model();
  assert.notEqual(model.drives[0].scanStatus, "scanning");
  assert.equal(model.queue[0].obsoleteDrive, true);
  assert.equal(model.queue[0].status, "unconfirmed");
});

test("removed-drive requests remain reviewable queue records rather than manufactured success", () => {
  const f = fixture();
  f.input.jobs.push(
    f.job({ result: { driveId: "removed-drive", rootPath: "/old/root" } }),
  );
  const model = f.model();
  assert.equal(model.queue[0].status, "queued");
  assert.equal(model.queue[0].obsoleteDrive, true);
  assert.match(model.queue[0].reason, /no longer present/);
  assert.equal(model.drives[0].scanStatus, "idle");
});

test("partial history and pending work coexist while finished file counts are explicitly scan-scoped", () => {
  const f = fixture();
  f.input.scans.push(
    f.scan({
      status: "partial",
      completedAt: NOW - 60_000,
      filesScanned: 1234,
      errorsCount: 1,
    }),
  );
  f.input.jobs.push(f.job());
  const drive = f.model().drives[0];
  assert.equal(drive.scanStatus, "queued");
  assert.equal(drive.errorsCount, 1);
  assert.equal(drive.fileCount, 1234);
  assert.equal(drive.fileCountSource, "last-scan");
});

test("analysis distinguishes old failures, in-flight attempts and verified current results", () => {
  const f = fixture();
  f.input.analysis = {
    status: "failed",
    catalogCurrent: false,
    lastRunAt: NOW - 500_000,
    completedAt: NOW - 480_000,
    error: "Memory limit",
    maxFiles: 250000,
  };
  let analysis = f.model().analysis;
  assert.equal(analysis.lastCompletedAt, null);
  assert.equal(analysis.lastFailedAt, new Date(NOW - 480_000).toISOString());
  assert.equal(analysis.resultsCurrent, false);
  f.input.analysis = {
    ...f.input.analysis,
    status: "running",
    error: "Historical error",
  };
  analysis = f.model().analysis;
  assert.equal(analysis.status, "running");
  assert.equal(analysis.error, null);
  assert.equal(analysis.lastFailedAt, null);
  f.input.analysis = {
    ...f.input.analysis,
    status: "completed",
    catalogCurrent: false,
  };
  assert.equal(f.model().analysis.status, "stale");
  assert.equal(f.model().analysis.resultsCurrent, false);
  f.input.analysis = { ...f.input.analysis, catalogCurrent: true };
  analysis = f.model().analysis;
  assert.equal(analysis.status, "completed");
  assert.equal(analysis.resultsCurrent, true);
  assert.equal(analysis.error, null);
});

test("actual history and partial activity preserve outcomes and scope instead of fixed counts", () => {
  const f = fixture();
  const scan = f.scan({
    status: "partial",
    completedAt: NOW - 30_000,
    errorsCount: 1,
  });
  f.input.scans.push(scan);
  f.input.jobs.push(
    f.job({ status: "cancelled" }),
    f.job({
      _id: "failed",
      status: "failed",
      result: { driveId: "drive-a", error: "Disk error" },
    }),
  );
  f.input.audit.push({
    _id: "audit",
    tenantId: "tenant-a",
    action: "scan_complete",
    createdAt: NOW - 30_000,
    message: "Completed scan with status partial",
    entityType: "scanSession",
    entityId: scan._id,
    machineId: "agent-a",
  });
  const model = f.model();
  assert.deepEqual(
    model.history.map((item) => item.status),
    ["cancelled", "failed"],
  );
  assert.equal(
    model.history.find((item) => item.id === "failed").detail,
    "Disk error",
  );
  assert.equal(model.activity[0].kind, "scan_partial");
  assert.deepEqual(model.queue, []);
});

test("bounded source windows expose their limits and viewer roles cannot request scans", () => {
  const f = fixture();
  f.input.context.member.role = "viewer";
  f.input.jobs = Array.from({ length: 200 }, (_, index) =>
    f.job({ _id: "j" + index, status: "completed" }),
  );
  f.input.scans = Array.from({ length: 50 }, (_, index) =>
    f.scan({ _id: "s" + index, status: "completed" }),
  );
  f.input.audit = Array.from({ length: 100 }, (_, index) => ({
    _id: "a" + index,
    tenantId: "tenant-a",
    action: "drive_update",
    createdAt: NOW,
    message: "Drive updated",
  }));
  const model = f.model();
  assert.deepEqual(model.windows, {
    jobsLimited: true,
    scansLimited: true,
    auditLimited: true,
  });
  assert.equal(model.member.canScan, false);
  assert.equal(model.member.canAnalyze, false);
});
