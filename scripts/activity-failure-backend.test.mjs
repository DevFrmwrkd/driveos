import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

// Execute the actual metadata handlers against a small tenant-scoped database.
// These tests cannot read the file catalog or access a deployment.
const root = process.env.DRIVEOS_TEST_BACKEND_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url), modules = new Map();
const ref = parts => new Proxy(() => {}, { get: (_target, key) => key === Symbol.toPrimitive ? () => parts.join(".") : ref([...parts, key]) });
function load(filename) {
  filename = path.resolve(filename);
  if (modules.has(filename)) return modules.get(filename);
  const exports = {}; modules.set(filename, exports);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const require = name => {
    if (name === "./_generated/server") return Object.fromEntries(["query", "mutation", "internalQuery", "internalMutation", "internalAction"].map(key => [key, value => value]));
    if (name === "./_generated/api") return { internal: ref([]) };
    if (name.startsWith(".")) return load(path.resolve(path.dirname(filename), name + ".ts"));
    return nodeRequire(name);
  };
  new Function("require", "exports", code)(require, exports);
  return exports;
}
const audit = load(path.join(root, "convex/audit.ts"));
const cleanup = load(path.join(root, "convex/cleanup.ts"));
const { insertApprovedJob } = load(path.join(root, "convex/jobUtils.ts"));
const { safeFailureReason, makeActivityFailureSnapshot } = load(path.join(root, "convex/activityFailure.ts"));

function fixture({ signedIn = true, role = "viewer" } = {}) {
  let serial = 0;
  const docs = new Map(), tables = new Map(), reads = [], pointReads = [];
  function add(table, value) {
    const row = { ...structuredClone(value), _id: `${table}:${++serial}`, _creationTime: serial };
    docs.set(row._id, row); if (!tables.has(table)) tables.set(table, []); tables.get(table).push(row); return row;
  }
  const db = {
    normalizeId: (table, id) => typeof id === "string" && id.startsWith(table + ":") ? id : null,
    async get(id) { pointReads.push(id); return structuredClone(docs.get(id) ?? null); },
    async insert(table, value) { return add(table, value)._id; },
    async patch(id, patch) { const row = docs.get(id); assert.ok(row); for (const [key, value] of Object.entries(patch)) if (value === undefined) delete row[key]; else row[key] = structuredClone(value); },
    query(table) {
      assert.notEqual(table, "files", "Failure details must not read the file corpus.");
      const filters = [], read = { table, index: null, options: null }; reads.push(read); let desc = false;
      const selected = () => (tables.get(table) || []).filter(row => filters.every(fn => fn(row))).sort((a, b) => desc ? b._creationTime - a._creationTime : a._creationTime - b._creationTime);
      const chain = {
        withIndex(index, build) { read.index = index; const q = { eq(key, value) { filters.push(row => row[key] === value); return q; } }; build(q); return chain; },
        order(value) { desc = value === "desc"; return chain; },
        async first() { return structuredClone(selected()[0] ?? null); },
        async take(count) { return structuredClone(selected().slice(0, count)); },
        async collect() { return structuredClone(selected()); },
        async paginate(options) { read.options = options; return { page: structuredClone(selected().slice(0, options.numItems)), isDone: selected().length <= options.numItems }; },
      }; return chain;
    },
  };
  const tenantId = "tenants:own", email = "failure-viewer@driveos.test", now = 1_800_000_000_000;
  const member = add("teamMembers", { tenantId, email, role, name: "Synthetic member" });
  const user = add("users", { tenantId, email, teamMemberId: member._id });
  const ctx = { db, auth: { getUserIdentity: async () => signedIn ? { subject: user._id + "|local-test" } : null } };
  const machineId = "machines:own", driveId = "drives:own";
  const job = (patch = {}) => add("cleanupJobs", { tenantId, machineId, action: "scan", status: "failed", createdAt: now - 100, updatedAt: now, result: { driveId, error: "Another scan is running. Retry when it finishes." }, ...patch });
  const event = (j, patch = {}) => add("auditLogs", { tenantId, machineId, action: "job_failed", entityType: "cleanupJob", entityId: j._id, message: `Agent ${j.action} job failed.`, createdAt: now, ...patch });
  return { ctx, docs, add, tenantId, machineId, driveId, now, job, event, reads, pointReads,
    list: () => audit.list.handler(ctx, {}), details: id => audit.failureDetails.handler(ctx, { eventId: id }) };
}

test("legacy failures expose their exact reason and operation without changing the audit record", async () => {
  const f = fixture(), j = f.job(), event = f.event(j), before = structuredClone(event);
  const [visible] = await f.list();
  assert.deepEqual(visible.failure, { operation: "scan", reason: j.result.error, source: "job", driveId: f.driveId, machineId: f.machineId, jobId: j._id });
  assert.equal(visible.message, "Agent scan job failed."); assert.deepEqual(event, before);
  assert.equal(f.reads[0].table, "auditLogs"); assert.equal(f.reads[0].index, "by_tenant_createdAt");
  assert.deepEqual(f.reads[0].options, { numItems: 100, cursor: null, maximumRowsRead: 100, maximumBytesRead: 1_048_576 });
});

test("new scan queue events never treat affected-file inputs as discovered scan counts", async () => {
  for (const fileIds of [undefined, [], ["files:one", "files:two"]]) {
    const f = fixture();
    const jobId = await insertApprovedJob(f.ctx, { tenantId: f.tenantId, machineId: f.machineId,
      requestedBy: "synthetic@driveos.test", action: "scan", fileIds, result: { driveId: f.driveId } });
    const [visible] = await f.list();
    assert.equal(visible.entityId, jobId);
    assert.equal(visible.message, "Scan requested. File count is not known when queued.");
    assert.equal(f.docs.get(visible._id).message, visible.message);
    assert.deepEqual(f.docs.get(jobId).affectedFileIds, fileIds ?? []);
  }
});

test("legacy scan queue wording is corrected only in the read projection without fetching jobs or changing history", async () => {
  const f = fixture();
  const rows = [0, 12].map(count => f.add("auditLogs", { tenantId: f.tenantId, action: "job_approve", entityType: "cleanupJob",
    entityId: "cleanupJobs:expired", machineId: f.machineId, message: `Queued scan for ${count} file(s).`, createdAt: f.now }));
  const before = structuredClone(rows), visible = await f.list();
  assert.ok(visible.every(event => event.message === "Scan requested. File count is not known when queued."));
  assert.deepEqual(rows, before);
  assert.equal(f.pointReads.some(id => id.startsWith("cleanupJobs:")), false);
  assert.deepEqual(f.reads.filter(read => read.table === "auditLogs").map(read => read.options),
    [{ numItems: 100, cursor: null, maximumRowsRead: 100, maximumBytesRead: 1_048_576 }]);
});

test("real zero-file completions, file-operation counts and unrelated queue messages remain unchanged", async () => {
  const f = fixture();
  const cases = [
    { action: "scan_completed", entityType: "scanSession", message: "Scan completed: 0 files." },
    { action: "job_completed", entityType: "cleanupJob", message: "Queued scan for 0 file(s)." },
    { action: "job_approve", entityType: "other", message: "Queued scan for 0 file(s)." },
    { action: "job_approve", entityType: "cleanupJob", message: "Queued quarantine for 2 file(s)." },
    { action: "job_approve", entityType: "cleanupJob", message: "Queued purge for 0 file(s)." },
    { action: "job_approve", entityType: "cleanupJob", message: "Custom scan request for 0 files." },
  ].map(value => f.add("auditLogs", { ...value, tenantId: f.tenantId, createdAt: f.now }));
  const visible = new Map((await f.list()).map(event => [event._id, event]));
  for (const original of cases) assert.equal(visible.get(original._id).message, original.message);
  for (const [action, fileIds] of [["quarantine", ["files:one", "files:two"]], ["restore", ["files:one"]], ["purge", []]]) {
    const jobId = await insertApprovedJob(f.ctx, { tenantId: f.tenantId, machineId: f.machineId, requestedBy: "synthetic@driveos.test", action, fileIds });
    assert.equal((await f.list()).find(event => event.entityId === jobId).message, `Queued ${action} for ${fileIds.length} file(s).`);
  }
});

test("legacy enrichment requires exact tenant, machine, failure state, and event-time identity", async () => {
  for (const change of [
    j => { j.tenantId = "tenants:foreign"; }, j => { j.machineId = "machines:other"; },
    j => { j.status = "completed"; }, j => { j.updatedAt++; }, j => { j.updatedAt--; },
  ]) {
    const f = fixture(), j = f.job(), event = f.event(j); change(j);
    const [visible] = await f.list(); assert.equal(visible.failure.source, "unavailable"); assert.equal(visible.failure.reason, null);
    assert.equal((await f.details(event._id)).reason, null);
  }
});

test("future terminal failures snapshot only bounded safe details and survive later job changes", async () => {
  const f = fixture(), claimToken = "synthetic_claim_for_activity_12345";
  const j = f.job({ status: "approved", leaseRequired: true, affectedFileIds: [], affectedBytes: 0,
    result: { driveId: f.driveId, rootPath: "/private/root", authorization: "never-copy-this-result", stderr: "never-copy-stderr" } });
  const update = (status, result) => cleanup.updateJobStatus.handler(f.ctx, { tenantId: f.tenantId, machineId: f.machineId, jobId: j._id, claimToken, status, result });
  assert.equal((await update("running")).claimed, true);
  assert.equal((await update("failed", { error: "HTTP 401: Bearer machine-secret; password=private-password", driveId: "drives:forged", claimToken })).claimed, true);
  const events = await f.list(), failed = events.find(row => row.action === "job_failed");
  assert.ok(failed); assert.equal(failed.failure.source, "snapshot"); assert.equal(failed.failure.driveId, f.driveId);
  assert.match(failed.failure.reason, /\[redacted\]/); assert.doesNotMatch(JSON.stringify(failed.failure), /machine-secret|private-password|rootPath|stderr|claimToken|never-copy/);
  assert.deepEqual(Object.keys(failed.failure).sort(), ["driveId", "jobId", "machineId", "operation", "reason", "source"]);
  const stored = f.docs.get(failed._id); assert.equal("source" in stored.failure, false);
  const snapshot = structuredClone(stored.failure); j.updatedAt += 1000; j.result.error = "A different later error";
  assert.equal((await f.details(failed._id)).reason, snapshot.reason);
  assert.deepEqual(f.docs.get(failed._id).failure, snapshot);
  assert.ok(events.filter(row => row.action !== "job_failed").every(row => !Object.hasOwn(row, "failure")));
});

test("only authoritative top-level snapshots are trusted; public metadata cannot forge a reason", async () => {
  const f = fixture(), j = f.job(), forged = { operation: "purge", reason: "Forged reason", machineId: f.machineId, jobId: j._id };
  const event = f.event(j, { metadata: { failure: forged } });
  assert.equal((await f.details(event._id)).reason, j.result.error);
  event.failure = { ...forged, jobId: "cleanupJobs:different" };
  assert.equal((await f.details(event._id)).source, "job");
  event.failure = { ...forged, operation: "purge" };
  assert.equal((await f.details(event._id)).source, "job", "A snapshot must match its event's reported operation.");
  j.updatedAt++;
  assert.equal((await f.details(event._id)).source, "unavailable");
  // The real public validator does not accept the server-owned field, and the
  // handler cannot be tricked into copying it when directly tested either.
  assert.equal(Object.hasOwn(audit.add.args, "failure"), false);
  const id = await audit.add.handler(f.ctx, { action: "job_failed", entityType: "cleanupJob", entityId: j._id, machineId: f.machineId,
    message: "Agent scan job failed.", failure: forged, metadata: { failure: forged } });
  assert.equal(f.docs.get(id).failure, undefined);
});

test("feed enrichment is deduplicated and bounded; older omitted reasons load on demand", async () => {
  const f = fixture(), pairs = [];
  for (let i = 0; i < 110; i++) { const j = f.job({ result: { driveId: f.driveId, error: "Failure " + i } }); pairs.push({ j, event: f.event(j) }); }
  const events = await f.list(); assert.equal(events.length, 100);
  const feedJobReads = f.pointReads.filter(id => id.startsWith("cleanupJobs:")); assert.equal(feedJobReads.length, 8);
  assert.equal(events.filter(row => row.failure.source === "job").length, 8);
  const omitted = pairs[0]; const pointStart = f.pointReads.length;
  const detail = await f.details(omitted.event._id);
  assert.equal(detail.reason, "Failure 0"); assert.equal(detail.source, "job");
  assert.deepEqual(f.pointReads.slice(pointStart).filter(id => id.startsWith("auditLogs:") || id.startsWith("cleanupJobs:")), [omitted.event._id, omitted.j._id]);
  const duplicate = fixture(), j = duplicate.job(); for (let i = 0; i < 30; i++) duplicate.event(j);
  assert.equal((await duplicate.list()).length, 30);
  assert.equal(duplicate.pointReads.filter(id => id.startsWith("cleanupJobs:")).length, 1);
});

test("snapshot reads avoid job fan-out and no-reason records are honest", async () => {
  const f = fixture(), j = f.job(), event = f.event(j, { failure: makeActivityFailureSnapshot(j, j.result) });
  f.docs.delete(j._id);
  assert.equal((await f.list())[0].failure.source, "snapshot");
  assert.equal((await f.details(event._id)).source, "snapshot");
  assert.equal(f.pointReads.some(id => id.startsWith("cleanupJobs:")), false);
  const missing = f.event({ _id: "cleanupJobs:missing", action: "scan" });
  const detail = await f.details(missing._id); assert.equal(detail.reason, null); assert.equal(detail.source, "unavailable");
  const malformed = f.job({ result: { error: { token: "never-stringify-this" } } });
  assert.equal((await f.details(f.event(malformed)._id)).reason, null);
});

test("read-only members can inspect own failures while foreign events and unsigned callers are rejected", async () => {
  const f = fixture({ role: "viewer" }), j = f.job(), own = f.event(j), foreign = f.event(j, { tenantId: "tenants:foreign" });
  assert.equal((await f.list()).length, 1); assert.ok(await f.details(own._id));
  assert.equal(await f.details(foreign._id), null); assert.equal(await f.details("invalid"), null);
  assert.equal(await f.details("auditLogs:missing"), null);
  const unsigned = fixture({ signedIn: false });
  await assert.rejects(unsigned.list(), /workspace/); await assert.rejects(unsigned.details("auditLogs:missing"), /workspace/);
  assert.deepEqual(unsigned.reads, []); assert.deepEqual(unsigned.pointReads, []);
});

test("other job operations remain distinct, and unrelated audit events trigger no job lookup", async () => {
  const f = fixture();
  for (const action of ["quarantine", "restore", "purge", "generate_manifest"]) {
    const j = f.job({ action }), event = f.event(j);
    assert.equal((await f.details(event._id)).operation, action);
  }
  const event = f.add("auditLogs", { tenantId: f.tenantId, action: "analysis_failed", entityType: "analysis", message: "Analysis failed.", createdAt: f.now });
  const start = f.pointReads.length; assert.equal(await f.details(event._id), null);
  assert.equal(f.pointReads.slice(start).filter(id => id.startsWith("cleanupJobs:")).length, 0);
});

test("reason normalization redacts secrets, keeps ordinary error context, and bounds malformed values", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature-value";
  const raw = `EACCES /Volumes/Drive/file.mov; Authorization: Bearer secret-token; Basic c2VjcmV0; Convex prod:deploy|secret-key; password="private-pass" access_token=access-secret ${jwt} ${"a".repeat(64)} https://user:pass@example.test/path?custom=secret&token=another-secret`;
  const reason = safeFailureReason(raw);
  assert.match(reason, /EACCES \/Volumes\/Drive\/file.mov/);
  for (const secret of ["secret-token", "c2VjcmV0", "prod:deploy|secret-key", "private-pass", "access-secret", jwt, "a".repeat(64), "user:pass", "another-secret"]) assert.equal(reason.includes(secret), false, secret);
  assert.equal(reason.includes("custom=secret"), false);
  assert.equal(safeFailureReason("x".repeat(20_000)).length, 2000);
  for (const value of [null, undefined, {}, [], 17, "   "]) assert.equal(safeFailureReason(value), null);
  assert.equal(safeFailureReason("Another scan is running. Retry when it finishes."), "Another scan is running. Retry when it finishes.");
  assert.equal(safeFailureReason('client_secret="OAuth client secret" Cookie: session-secret'), 'client_secret=[redacted] Cookie: [redacted]');
  assert.equal(safeFailureReason('-----BEGIN RSA PRIVATE KEY-----\nprivate-key-bytes\n-----END RSA PRIVATE KEY-----'), '[redacted private key]');
});

test("reason redaction removes JWT-like values even when the input cap cuts their segments", () => {
  for (const value of [
    "eyJhbGciOiJIUzI1NiJ9." + "A".repeat(17_000) + ".signature",
    "eyJ" + "B".repeat(17_000) + ".payload.signature",
  ]) {
    const reason = safeFailureReason("Connection refused: " + value);
    assert.equal(reason, "Connection refused: [redacted]");
    assert.equal(reason.includes("eyJ"), false);
    assert.equal(reason.includes("AAAA"), false);
    assert.equal(reason.includes("BBBB"), false);
  }
});
