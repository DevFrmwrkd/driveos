import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

// Run the actual queue/read/receipt handlers with a small tenant-isolated
// metadata fixture. No deployment, catalog export or file-corpus read.
const root = process.env.DRIVEOS_TEST_BACKEND_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url), modules = new Map();
const ref = parts => new Proxy(() => {}, { get: (_target, key) => key === Symbol.toPrimitive ? () => parts.join(".") : ref([...parts, key]) });
function load(filename) {
  filename = path.resolve(filename);
  if (modules.has(filename)) return modules.get(filename);
  const exports = {}; modules.set(filename, exports);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const require = name => {
    if (name === "./_generated/server") return Object.fromEntries(["query", "mutation", "internalQuery", "internalMutation", "internalAction"].map(name => [name, definition => definition]));
    if (name === "./_generated/api") return { internal: ref([]) };
    if (name.startsWith(".")) return load(path.resolve(path.dirname(filename), name + ".ts"));
    return nodeRequire(name);
  };
  new Function("require", "exports", code)(require, exports);
  return exports;
}
const drives = load(path.join(root, "convex/drives.ts"));
const cleanup = load(path.join(root, "convex/cleanup.ts"));
const scans = load(path.join(root, "convex/scans.ts"));
const { insertApprovedJob } = load(path.join(root, "convex/jobUtils.ts"));

function fixture({ role = "admin", signedIn = true } = {}) {
  let serial = 0;
  const tables = new Map(), docs = new Map(), reads = [];
  const add = (table, value) => {
    const row = { ...structuredClone(value), _id: `${table}:${++serial}`, _creationTime: serial };
    if (!tables.has(table)) tables.set(table, []);
    tables.get(table).push(row); docs.set(row._id, row); return row;
  };
  const db = {
    normalizeId: (table, id) => typeof id === "string" && id.startsWith(`${table}:`) ? id : null,
    get: async id => structuredClone(docs.get(id) ?? null),
    insert: async (table, value) => add(table, value)._id,
    patch: async (id, patch) => {
      const row = docs.get(id); assert.ok(row);
      for (const [key, value] of Object.entries(patch)) if (value === undefined) delete row[key]; else row[key] = structuredClone(value);
    },
    query(table) {
      assert.notEqual(table, "files", "Scan tracking must not read the file corpus.");
      const filters = [], read = { table, index: null, limit: null, collected: false };
      reads.push(read); let descending = false;
      const selected = () => (tables.get(table) ?? []).filter(row => filters.every(predicate => predicate(row)))
        .sort((a, b) => descending ? b._creationTime - a._creationTime : a._creationTime - b._creationTime);
      const chain = {
        withIndex(index, configure) {
          read.index = index;
          const q = { eq(field, expected) { filters.push(row => row[field] === expected); return q; } };
          configure(q); return chain;
        },
        order(value) { descending = value === "desc"; return chain; },
        async take(count) { read.limit = count; return structuredClone(selected().slice(0, count)); },
        async first() { return (await chain.take(1))[0] ?? null; },
        async collect() { read.collected = true; return structuredClone(selected()); },
      };
      return chain;
    },
  };
  const tenantId = "tenants:own", email = "scan-tracker@driveos.test";
  const member = add("teamMembers", { tenantId, email, name: "Synthetic Admin", role });
  const user = add("users", { tenantId, email, teamMemberId: member._id });
  const ctx = { db, auth: { getUserIdentity: async () => signedIn ? { subject: user._id + "|synthetic-session" } : null } };
  const machine = add("machines", { tenantId, name: "Synthetic Mac", platform: "darwin", agentVersion: "1.2.5" });
  const drive = (extra = {}) => add("drives", { tenantId, machineId: machine._id, label: "Synthetic Drive", mountPath: "/synthetic", tier: "hot", ...extra });
  const jobs = () => tables.get("cleanupJobs") ?? [];
  return { tenantId, ctx, add, machine, drive, jobs, reads, get: id => docs.get(id), queue: args => drives.requestScan.handler(ctx, args ?? {}), list: () => cleanup.listJobs.handler(ctx, {}) };
}

test("one Scan & Analyze request stamps every eligible drive with one server batch and its actual size", async () => {
  const f = fixture(), first = f.drive(), secondMachine = f.add("machines", { tenantId: f.tenantId });
  const second = f.drive({ machineId: secondMachine._id, label: "Another owner" });
  f.drive({ tier: "cloud" }); f.drive({ machineId: undefined });
  f.drive({ machineId: f.add("machines", { tenantId: "tenants:foreign" })._id });
  f.drive({ tenantId: "tenants:foreign" });
  const result = await f.queue();
  assert.equal(result.queued, 2); assert.equal(result.scanBatchSize, 2);
  assert.equal(typeof result.scanBatchId, "string"); assert.ok(result.scanBatchId.length > 20);
  assert.equal(f.jobs().length, 2);
  assert.deepEqual(new Set(f.jobs().map(job => job.result.driveId)), new Set([first._id, second._id]));
  for (const job of f.jobs()) {
    assert.equal(job.tenantId, f.tenantId); assert.equal(job.scanBatchId, result.scanBatchId);
    assert.equal(job.scanBatchSize, 2); assert.equal(job.result.analyzeAfterScan, true);
    assert.deepEqual(job.affectedFileIds, []); assert.equal(job.status, "approved");
  }
  assert.ok(f.reads.every(read => read.index === "by_tenant"));
  assert.equal(f.reads.find(read => read.table === "cleanupJobs").limit, 200);
});

test("same-timestamp requests get distinct batches and caller-supplied batch metadata is ignored", async () => {
  const f = fixture(), a = f.drive(), b = f.drive(), realNow = Date.now;
  Date.now = () => 1_800_000_000_000;
  try {
    const first = await f.queue({ driveId: a._id, scanBatchId: "forged", scanBatchSize: 999 });
    const second = await f.queue({ driveId: b._id, scanBatchId: first.scanBatchId, scanBatchSize: 999 });
    assert.notEqual(first.scanBatchId, "forged"); assert.notEqual(first.scanBatchId, second.scanBatchId);
    assert.equal(first.scanBatchSize, 1); assert.equal(second.scanBatchSize, 1);
    assert.equal(f.jobs()[0].createdAt, f.jobs()[1].createdAt);
    // The actual public Convex validator also rejects these extra arguments.
    assert.deepEqual(Object.keys(drives.requestScan.args), ["driveId", "driveIds"]);
  } finally { Date.now = realNow; }
});

test("a repeated click preserves live jobs and does not invent or reassign an attempt", async () => {
  const f = fixture(); f.drive(); f.drive();
  const first = await f.queue(), before = structuredClone(f.jobs());
  assert.deepEqual(await f.queue(), { queued: 0, jobIds: [] });
  assert.deepEqual(f.jobs(), before);
  assert.ok(f.jobs().every(job => job.scanBatchId === first.scanBatchId));
  const third = f.drive({ label: "Newly tracked" });
  const next = await f.queue();
  assert.equal(next.queued, 1); assert.equal(next.scanBatchSize, 1); assert.notEqual(next.scanBatchId, first.scanBatchId);
  assert.equal(f.get(next.jobIds[0]).result.driveId, third._id);
  assert.deepEqual(f.jobs().slice(0, 2), before);
});

test("existing legacy requests stay legacy and excluded drives do not inflate the new batch size", async () => {
  const f = fixture(), pendingDrive = f.drive(), newDrive = f.drive();
  const old = f.add("cleanupJobs", { tenantId: f.tenantId, machineId: f.machine._id, action: "scan", status: "running", result: { driveId: pendingDrive._id }, createdAt: 1, updatedAt: 2 });
  const before = structuredClone(old), result = await f.queue();
  assert.equal(result.scanBatchSize, 1); assert.equal(result.queued, 1);
  assert.equal(f.get(result.jobIds[0]).result.driveId, newDrive._id);
  assert.deepEqual(old, before); assert.equal("scanBatchId" in old, false);
});

test("unknown drives, foreign drives and unauthorized callers cannot create scan batches", async () => {
  for (const options of [{ signedIn: false }, { role: "viewer" }]) {
    const f = fixture(options); f.drive();
    await assert.rejects(f.queue(), /workspace|requires one of/); assert.equal(f.jobs().length, 0);
  }
  const f = fixture(), foreign = f.drive({ tenantId: "tenants:foreign" });
  await assert.rejects(f.queue({ driveId: foreign._id }), /Unknown drive/);
  await assert.rejects(f.queue({ driveId: "drives:missing" }), /Unknown drive/);
  assert.equal(f.jobs().length, 0);
  await assert.rejects(f.queue(), /No connected local drive/);
});

test("tracking metadata survives claims, heartbeats and completion without exposing claim secrets", async () => {
  const f = fixture(); f.drive();
  const batch = await f.queue(), jobId = batch.jobIds[0], claimToken = "synthetic_scan_tracker_claim_12345";
  const update = (status, result) => cleanup.updateJobStatus.handler(f.ctx, { jobId, tenantId: f.tenantId, machineId: f.machine._id, claimToken, status, result });
  assert.equal((await update("running")).claimed, true);
  assert.equal((await update("running", { scanBatchId: "forged-heartbeat" })).claimed, true);
  assert.equal((await update("completed", { sessionId: "scanSessions:synthetic", scanBatchId: "forged-report", scanBatchSize: 999 })).claimed, true);
  const [visible] = await f.list();
  assert.equal(visible.scanBatchId, batch.scanBatchId); assert.equal(visible.scanBatchSize, 1);
  assert.equal(visible.result.sessionId, "scanSessions:synthetic"); assert.equal(visible.status, "completed");
  assert.equal("claimToken" in visible, false);
  const read = f.reads.at(-1); assert.equal(read.table, "cleanupJobs"); assert.equal(read.index, "by_tenant"); assert.equal(read.limit, 200);
});

test("the bounded tracker feed is tenant-scoped and permits read-only workspace members", async () => {
  const f = fixture({ role: "viewer" });
  for (let i = 0; i < 205; i++) f.add("cleanupJobs", { tenantId: f.tenantId, action: "scan", status: "completed", claimToken: "never-visible", scanBatchId: "own-" + i, scanBatchSize: 1 });
  f.add("cleanupJobs", { tenantId: "tenants:foreign", action: "scan", scanBatchId: "foreign", claimToken: "foreign-secret" });
  const jobs = await f.list(); assert.equal(jobs.length, 200);
  assert.ok(jobs.every(job => job.tenantId === f.tenantId && !Object.hasOwn(job, "claimToken")));
  assert.equal(jobs[0].scanBatchId, "own-204");
  const unsigned = fixture({ signedIn: false });
  await assert.rejects(unsigned.list(), /workspace/); assert.deepEqual(unsigned.reads, []);
});

test("non-scan jobs and existing legacy jobs do not gain scan-batch metadata", async () => {
  const f = fixture(), result = await insertApprovedJob(f.ctx, { tenantId: f.tenantId, machineId: f.machine._id, requestedBy: "synthetic", action: "mark_ignored", scanBatchId: "not-a-scan", scanBatchSize: 3 });
  assert.equal("scanBatchId" in f.get(result), false); assert.equal("scanBatchSize" in f.get(result), false);
});

test("a selected set queues exactly one complete batch without scanning unselected drives", async () => {
  const f = fixture(), a = f.drive(), b = f.drive(), c = f.drive();
  const result = await f.queue({ driveIds: [a._id, c._id] });
  assert.equal(result.queued, 2); assert.equal(result.scanBatchSize, 2);
  assert.deepEqual(new Set(f.jobs().map(job => job.result.driveId)), new Set([a._id, c._id]));
  assert.ok(f.jobs().every(job => job.scanBatchId === result.scanBatchId));
  assert.ok(f.jobs().every(job => job.result.driveId !== b._id));
  assert.deepEqual(await f.queue({ driveIds: [a._id, c._id] }), { queued: 0, jobIds: [] });
});

test("selected sets reject duplicates, empty and oversized input, and conflicting argument forms", async () => {
  const f = fixture(), a = f.drive();
  for (const [args, message] of [
    [{ driveIds: [] }, /between 1 and 100/],
    [{ driveIds: [a._id, a._id] }, /only once/],
    [{ driveIds: Array.from({ length: 101 }, (_, i) => "drives:" + i) }, /between 1 and 100/],
    [{ driveId: a._id, driveIds: [a._id] }, /either one drive/],
  ]) {
    await assert.rejects(f.queue(args), message); assert.equal(f.jobs().length, 0);
  }
  const hundred = Array.from({ length: 99 }, () => f.drive());
  const result = await f.queue({ driveIds: [a._id, ...hundred.map(drive => drive._id)] });
  assert.equal(result.queued, 100); assert.equal(result.scanBatchSize, 100);
  assert.ok(f.jobs().every(job => job.scanBatchSize === 100 && job.scanBatchId === result.scanBatchId));
});

test("all-drive requests enforce the 100-drive batch limit before writing anything", async () => {
  for (const count of [101, 201]) {
    const f = fixture();
    for (let i = 0; i < count; i++) f.drive();
    await assert.rejects(f.queue(), /up to 100 local drives/);
    assert.deepEqual(f.jobs(), [], `${count} drives must not create a partial batch`);
    assert.deepEqual(await f.ctx.db.query("auditLogs").collect(), [], "rejection must not insert audit records");
  }
  const boundary = fixture();
  for (let i = 0; i < 100; i++) boundary.drive();
  boundary.drive({ tier: "cloud" });
  boundary.drive({ machineId: undefined });
  const result = await boundary.queue();
  assert.equal(result.queued, 100);
  assert.equal(result.scanBatchSize, 100);
  assert.equal(boundary.jobs().length, 100);
  assert.ok(boundary.jobs().every(job => job.scanBatchId === result.scanBatchId && job.scanBatchSize === 100));
});

test("a single-drive request stays scoped in a workspace above the all-drive batch limit", async () => {
  const f = fixture();
  const selected = f.drive();
  for (let i = 0; i < 200; i++) f.drive();
  const result = await f.queue({ driveId: selected._id });
  assert.equal(result.queued, 1); assert.equal(result.scanBatchSize, 1);
  assert.equal(f.jobs()[0].result.driveId, selected._id);
});

test("selected sets validate every drive and owner before creating any jobs", async () => {
  for (const invalid of ["missing", "foreign-drive", "cloud", "unassigned", "foreign-machine", "missing-machine"]) {
    const f = fixture(), a = f.drive();
    const foreignMachine = f.add("machines", { tenantId: "tenants:foreign" });
    const bad = invalid === "missing" ? { _id: "drives:missing" } : f.drive({
      ...(invalid === "foreign-drive" ? { tenantId: "tenants:foreign" } : {}),
      ...(invalid === "cloud" ? { tier: "cloud" } : {}),
      ...(invalid === "unassigned" ? { machineId: undefined } : {}),
      ...(invalid === "foreign-machine" ? { machineId: foreignMachine._id } : {}),
      ...(invalid === "missing-machine" ? { machineId: "machines:missing" } : {}),
    });
    await assert.rejects(f.queue({ driveIds: [a._id, bad._id] }), /selected drive|Every selected drive/);
    assert.equal(f.jobs().length, 0, `${invalid} must not queue a valid earlier drive`);
  }
});

test("tracker retrieves a whole selected batch even when receipts are older than the recent-scan window", async () => {
  const f = fixture({ role: "viewer" }), drive = f.drive();
  const oldReceipts = [], jobs = [];
  for (let i = 0; i < 100; i++) {
    const receipt = f.add("scanSessions", { tenantId: f.tenantId, machineId: f.machine._id, driveId: drive._id, startedAt: 20 + i,
      completedAt: 30 + i, status: "completed", filesScanned: i, errorsCount: 0, agentVersion: "1.2.5", rootPath: "/private/path" });
    oldReceipts.push(receipt);
    jobs.push(f.add("cleanupJobs", { tenantId: f.tenantId, machineId: f.machine._id, action: "scan", createdAt: 10,
      claimToken: "never-returned", result: { driveId: drive._id, sessionId: receipt._id } }));
  }
  for (let i = 0; i < 60; i++) f.add("scanSessions", { tenantId: f.tenantId, machineId: f.machine._id, driveId: drive._id, startedAt: 500 + i });
  const result = await scans.receiptsForJobs.handler(f.ctx, { jobIds: jobs.map(job => job._id) });
  assert.equal(result.length, 100);
  assert.deepEqual(result.map(scan => scan._id), oldReceipts.map(scan => scan._id));
  assert.ok(result.every(scan => !Object.hasOwn(scan, "rootPath") && !Object.hasOwn(scan, "claimToken")));
  assert.equal(f.reads.length, 0, "Receipt verification uses bounded point reads, not catalog queries.");
  assert.equal((await scans.receiptsForJobs.handler(f.ctx, { jobIds: [jobs[0]._id, jobs[0]._id] })).length, 1);
});

test("tracker receipt lookups require membership and reject oversized requests before looking up any jobs", async () => {
  const unsigned = fixture({ signedIn: false });
  await assert.rejects(scans.receiptsForJobs.handler(unsigned.ctx, { jobIds: [] }), /workspace/);
  const f = fixture({ role: "viewer" });
  await assert.rejects(scans.receiptsForJobs.handler(f.ctx, { jobIds: Array(201).fill("cleanupJobs:unknown") }), /up to 200/);
  assert.deepEqual(await scans.receiptsForJobs.handler(f.ctx, { jobIds: [] }), []);
});

test("tracker receipt lookups never follow foreign, conflicting or incorrectly owned scan links", async () => {
  const f = fixture(), drive = f.drive();
  const own = f.add("scanSessions", { tenantId: f.tenantId, machineId: f.machine._id, driveId: drive._id,
    startedAt: 20, completedAt: 30, status: "completed", filesScanned: 3, errorsCount: 0, agentVersion: "1.2.5" });
  const foreign = f.add("scanSessions", { ...own, tenantId: "tenants:foreign" });
  const wrongMachine = f.add("scanSessions", { ...own, machineId: "machines:other" });
  const wrongDrive = f.add("scanSessions", { ...own, driveId: "drives:other" });
  const tooOld = f.add("scanSessions", { ...own, startedAt: 1 });
  const base = { tenantId: f.tenantId, machineId: f.machine._id, action: "scan", createdAt: 10, result: { driveId: drive._id, sessionId: own._id } };
  const bad = [
    f.add("cleanupJobs", { ...base, tenantId: "tenants:foreign" }),
    f.add("cleanupJobs", { ...base, action: "quarantine" }),
    f.add("cleanupJobs", { ...base, result: { ...base.result, sessionId: foreign._id } }),
    f.add("cleanupJobs", { ...base, result: { ...base.result, sessionId: wrongMachine._id } }),
    f.add("cleanupJobs", { ...base, result: { ...base.result, sessionId: wrongDrive._id } }),
    f.add("cleanupJobs", { ...base, result: { ...base.result, sessionId: tooOld._id } }),
    f.add("cleanupJobs", { ...base, result: { ...base.result, scanSessionId: foreign._id } }),
  ];
  assert.deepEqual(await scans.receiptsForJobs.handler(f.ctx, { jobIds: [...bad.map(job => job._id), "invalid", "cleanupJobs:missing", own._id] }), []);
});
