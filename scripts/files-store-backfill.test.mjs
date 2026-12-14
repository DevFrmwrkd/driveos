import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { createFakeTurso } from "./lib/fake-turso.mjs";
import { createCtx, createDb, createLoader, root, seedCatalog, TURSO_ENV, withEnv } from "./lib/convex-harness.mjs";

// Backfill (= reconcile) and verify workers, run end to end against an
// in-memory Convex database and a fake Turso on node:sqlite.
const require = createRequire(import.meta.url);
const { fileRowFromSql, canonicalFileRow } = require(path.join(root, "packages/shared/dist/filesStore/index.js"));
const rateLimitsStub = { rateLimiter: { limit: async () => ({ ok: true }) } };

function setup({ filesPerDrive = 4 } = {}) {
  const restore = withEnv(TURSO_ENV);
  const loader = createLoader({ stubs: { "./rateLimits": rateLimitsStub } });
  const store = createDb();
  const catalog = seedCatalog(store, { filesPerDrive });
  const { ctx, scheduled, drain } = createCtx(store, loader);
  const turso = createFakeTurso();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = turso.fetch;
  const m = name => loader.module(name);
  const done = () => { restore(); globalThis.fetch = previousFetch; };
  async function run(kind, args = {}) {
    const started = kind === "backfill" ? await m("filesStore").startBackfill.handler(ctx, { dryRun: false, ...args })
      : await m("filesStore").startVerify.handler(ctx, args);
    await drain({ only: [`filesStoreJobs.${kind}`] });
    return await m("filesStore").runStatus.handler(ctx, { runId: started.runId });
  }
  const dbName = slug => `driveos-test-${catalog[slug].tenant._id}`;
  const tursoRows = slug => turso.query(dbName(slug), "SELECT * FROM files ORDER BY id").map(row => fileRowFromSql({ ...row }));
  const convexRows = slug => {
    const rows = m("filesStoreRows");
    const tenantId = catalog[slug].tenant._id;
    const driveIds = new Set(store.rows("drives").filter(d => d.tenantId === tenantId).map(d => d._id));
    return store.rows("files").filter(f => f.tenantId === tenantId || (!f.tenantId && driveIds.has(f.driveId)))
      .map(doc => rows.toFileRow(doc, 0)).sort((a, b) => a.id < b.id ? -1 : 1);
  };
  const same = slug => assert.deepEqual(tursoRows(slug).map(canonicalFileRow), convexRows(slug).map(canonicalFileRow));
  return { loader, store, catalog, ctx, scheduled, drain, turso, m, done, run, dbName, tursoRows, convexRows, same };
}

test("a dry run reads Convex only and reports counts per workspace", async t => {
  const s = setup();
  t.after(s.done);
  s.store.add("files", { ...s.catalog.alpha.files[0], tenantId: undefined, path: "D:/alpha/legacy.mov" });
  s.store.add("files", { ...s.catalog.alpha.files[0], tenantId: undefined, driveId: undefined, path: "/orphan.mov" });
  const restore = withEnv({ FILES_BACKEND: undefined });
  let status;
  try { status = await s.run("backfill", { dryRun: true }); } finally { restore(); }
  assert.equal(status.status, "completed");
  assert.equal(s.turso.databases.size, 0, "no databases are created");
  assert.deepEqual(s.turso.calls, [], "a dry run makes no Platform API or database call");
  assert.deepEqual(s.store.rows("filesStoreRuns").map(run => run.kind), ["backfill"], "it writes only its own run record");
  assert.equal(s.store.rows("filesStoreDatabases").length, 0);
  const alpha = status.report.tenants[s.catalog.alpha.tenant._id];
  assert.deepEqual({ rows: alpha.rows, active: alpha.active, deleted: alpha.deleted, drives: alpha.drives, legacyRouted: alpha.legacyRouted },
    { rows: 5, active: 4, deleted: 1, drives: 1, legacyRouted: 1 });
  assert.equal(alpha.estimatedRowsWritten, 5);
  assert.equal(status.report.legacy.orphans, 1);
  assert.equal(status.totals.estimatedRowsWritten, 9);
});

test("backfill copies every row, a second run writes nothing, and legacy rows route through their drive", async t => {
  const s = setup();
  t.after(s.done);
  const legacy = s.store.add("files", { ...s.catalog.alpha.files[1], tenantId: undefined, path: "D:/alpha/legacy.mov", metadata: { z: 1, a: [2, 1] } });
  const orphan = s.store.add("files", { ...s.catalog.alpha.files[1], tenantId: undefined, driveId: s.catalog.alpha.drive._id.replace(/.$/, "9"), path: "/orphan.mov" });
  const first = await s.run("backfill");
  assert.equal(first.status, "completed", JSON.stringify(first.error));
  s.same("alpha"); s.same("beta");
  assert.ok(s.tursoRows("alpha").some(row => row.id === legacy._id));
  assert.equal(first.report.legacy.orphans, 1);
  assert.deepEqual(first.report.legacy.orphanIds, [orphan._id]);
  const alphaTotals = first.totals.tenants[s.catalog.alpha.tenant._id];
  assert.equal(alphaTotals.read, 5);
  assert.equal(alphaTotals.upserted, 5);
  assert.equal(alphaTotals.legacyRouted, 1);
  const row = s.store.rows("filesStoreDatabases").find(r => r.tenantId === s.catalog.alpha.tenant._id);
  assert.equal(row.lastBackfillRunId, first.runId);
  assert.equal(row.backfillInProgressRunId, undefined);
  assert.equal(s.m("filesStore").needsBackfill(row), false);
  const second = await s.run("backfill");
  const again = second.totals.tenants[s.catalog.alpha.tenant._id];
  assert.equal(again.upserted, 0, "an unchanged catalog writes nothing");
  assert.equal(again.rowsWritten, 0);
  assert.equal(again.unchanged, 5);
});

test("allow and skip lists choose workspaces by id or slug, and skip wins", async t => {
  const s = setup();
  t.after(s.done);
  const status = await s.run("backfill", { tenants: ["alpha", s.catalog.beta.tenant._id], skipTenants: ["beta"] });
  assert.deepEqual(status.tenantIds, [s.catalog.alpha.tenant._id]);
  assert.deepEqual(status.skippedTenantIds, [s.catalog.beta.tenant._id]);
  assert.ok(s.turso.database(s.dbName("alpha")));
  assert.equal(s.turso.database(s.dbName("beta")), undefined);
  await assert.rejects(s.m("filesStore").startBackfill.handler(s.ctx, { dryRun: false, tenants: ["nope"] }), /Unknown workspace/);
  const restore = withEnv({ FILES_BACKEND: "convex" });
  try { await assert.rejects(s.m("filesStore").startBackfill.handler(s.ctx, { dryRun: false }), /FILES_BACKEND=dual/); } finally { restore(); }
});

test("a backfill killed at page N resumes from its saved position", async t => {
  const s = setup({ filesPerDrive: 12 });
  t.after(s.done);
  let pipelines = 0;
  s.turso.fault((url, init) => url.pathname === "/v2/pipeline" && init.body.includes("INSERT INTO files (id") && ++pipelines === 3,
    () => { throw new Error("connection reset"); });
  const started = await s.m("filesStore").startBackfill.handler(s.ctx, { dryRun: false, pageSize: 3 });
  await s.drain({ only: ["filesStoreJobs.backfill"] });
  const failed = await s.m("filesStore").runStatus.handler(s.ctx, { runId: started.runId });
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /connection reset/);
  assert.ok(s.tursoRows("alpha").length > 0 && s.tursoRows("alpha").length < 12, "it stopped part-way");
  const resumed = await s.m("filesStore").resumeRun.handler(s.ctx, { runId: started.runId });
  assert.deepEqual(resumed, { resumed: true });
  await s.drain({ only: ["filesStoreJobs.backfill"] });
  const done = await s.m("filesStore").runStatus.handler(s.ctx, { runId: started.runId });
  assert.equal(done.status, "completed", done.error);
  s.same("alpha"); s.same("beta");
  assert.equal(done.totals.tenants[s.catalog.alpha.tenant._id].read, 12, "no page is counted twice");
});

test("the sweep removes purged drives and rows Convex no longer has, but never rows written after the pass started", async t => {
  const s = setup();
  t.after(s.done);
  // A second alpha drive that will be purged.
  s.store.add("drives", { ...s.catalog.alpha.drive, volumeId: "win32:extra", mountPath: "E:/" });
  const purged = s.store.rows("drives").find(d => d.volumeId === "win32:extra");
  const purgedFile = s.store.add("files", { ...s.catalog.alpha.files[0], driveId: purged._id, path: "E:/a.mov" });
  await s.run("backfill");
  s.same("alpha");
  // Purge the drive in Convex, hard-delete one row elsewhere, and add a row an
  // agent mirrored after the next pass starts (synced in the future).
  await s.store.db.delete(purgedFile._id);
  await s.store.db.delete(purged._id);
  const gone = s.catalog.alpha.files[1];
  await s.store.db.delete(gone._id);
  s.turso.run(s.dbName("alpha"), `INSERT INTO files (id, drive_id, machine_id, project_id, source, path, name, extension, size_bytes, created_at_file, modified_at_file,
    last_seen_at, deleted_at, observation_revision, quick_hash, full_hash, classification, risk_level, storage_tier, is_generated, is_raw, is_final, is_project_file, metadata, synced_at)
    VALUES ('mirrorednewrow000000000000000001', ?, NULL, NULL, 'local', 'D:/alpha/late.mov', 'late.mov', 'mov', 5, 1, 1, 1, NULL, 1, NULL, NULL, 'RAW', 'red', 'hot', 0, 1, 0, 0, NULL, ?)`,
    s.catalog.alpha.drive._id, Date.now() + 3_600_000);
  const status = await s.run("backfill");
  const totals = status.totals.tenants[s.catalog.alpha.tenant._id];
  assert.equal(totals.swept, 2, "the purged drive's row and the hard-deleted row");
  const ids = s.tursoRows("alpha").map(row => row.id);
  assert.equal(ids.includes(purgedFile._id), false);
  assert.equal(ids.includes(gone._id), false);
  assert.ok(ids.includes("mirrorednewrow000000000000000001"), "rows mirrored after the pass started survive");
});

test("duplicate (drive, path) rows are reported as conflicts; stale Turso holders are healed", async t => {
  const s = setup();
  t.after(s.done);
  const original = s.catalog.alpha.files[0];
  const twin = s.store.add("files", { ...original, quickHash: "twin" });
  const status = await s.run("backfill");
  const totals = status.totals.tenants[s.catalog.alpha.tenant._id];
  assert.equal(totals.conflicts, 1);
  assert.deepEqual(status.report.tenants[s.catalog.alpha.tenant._id].conflictIds, [twin._id]);
  assert.equal(status.report.tenants[s.catalog.alpha.tenant._id].status, "completed_with_issues");
  // Resolve in Convex by deleting the row that reached Turso; the remaining
  // twin then collides with a stale Turso row, which the copy heals.
  await s.store.db.delete(original._id);
  const healed = await s.run("backfill");
  const after = healed.totals.tenants[s.catalog.alpha.tenant._id];
  assert.equal(after.conflicts, 0);
  assert.equal(after.healed, 1);
  s.same("alpha");
});

test("batched heal: 300 rows re-created under new Convex ids heal with a few Turso requests per 100-row chunk; a real conflict is still reported", async t => {
  const s = setup({ filesPerDrive: 300 });
  t.after(s.done);
  const alpha = s.catalog.alpha.tenant._id;
  assert.equal((await s.run("backfill")).status, "completed");
  // Re-create every alpha row under a new id (what a reverse run after a PR C purge does).
  for (const doc of s.store.rows("files").filter(f => f.tenantId === alpha)) {
    await s.store.db.delete(doc._id);
    s.store.add("files", { ...doc });
  }
  // A real duplicate (drive, path) in Convex.
  const twin = s.store.add("files", { ...s.store.rows("files").find(f => f.tenantId === alpha), quickHash: "twin" });
  const pipelines = () => s.turso.calls.filter(call => call.url.endsWith("/v2/pipeline")).length;
  const before = pipelines();
  const status = await s.run("backfill", { tenants: [alpha] });
  const used = pipelines() - before;
  assert.equal(status.status, "completed", status.error);
  const totals = status.totals.tenants[alpha];
  assert.deepEqual([totals.healed, totals.conflicts, totals.read], [300, 1, 301]);
  assert.deepEqual(status.report.tenants[alpha].conflictIds, [twin._id]);
  // 3 chunks x (holder lookup, delete, retry) + the shared upsert + the twin's row-by-row path + the sweep's counts.
  assert.ok(used <= 3 * 6 + 8, `Turso requests for 301 rows: ${used}`);
  await s.store.db.delete(twin._id);
  assert.equal((await s.run("backfill", { tenants: [alpha] })).totals.tenants[alpha].conflicts, 0);
  s.same("alpha");
});

test("verify passes on equal copies and names ids and fields for each kind of mismatch", async t => {
  const s = setup();
  t.after(s.done);
  await s.run("backfill");
  let verify = await s.run("verify");
  assert.equal(verify.status, "completed", verify.error);
  assert.equal(verify.report.verdict, "PASS", JSON.stringify(verify.report));
  const alphaReport = () => verify.report.tenants[s.catalog.alpha.tenant._id];
  assert.equal(alphaReport().sampleChecked, 4);
  assert.equal(s.store.rows("filesStoreDatabases").find(r => r.tenantId === s.catalog.alpha.tenant._id).lastVerify.verdict, "PASS");
  const db = s.dbName("alpha");
  const [changed, , dupe] = s.catalog.alpha.files;
  // Changed field (old sync time, so not explained by activity).
  s.turso.run(db, "UPDATE files SET size_bytes = size_bytes + 1, synced_at = 1 WHERE id = ?", changed._id);
  verify = await s.run("verify");
  assert.equal(verify.report.verdict, "FAIL");
  assert.deepEqual(alphaReport().sampleIssues, [{ id: changed._id, fields: ["sizeBytes"] }]);
  assert.equal(alphaReport().mismatchedDrives[0].reason, "checksum");
  s.turso.run(db, "UPDATE files SET size_bytes = size_bytes - 1 WHERE id = ?", changed._id);
  // Extra row.
  s.turso.run(db, "INSERT INTO files SELECT 'extrarow0000000000000000000000001', drive_id, machine_id, project_id, source, path || '.extra', name, extension, size_bytes, created_at_file, modified_at_file, last_seen_at, deleted_at, observation_revision, quick_hash, full_hash, classification, risk_level, storage_tier, is_generated, is_raw, is_final, is_project_file, metadata, 1 FROM files WHERE id = ?", changed._id);
  verify = await s.run("verify");
  assert.equal(verify.report.verdict, "FAIL");
  assert.deepEqual(alphaReport().mismatchedDrives.map(d => [d.reason, d.convex, d.turso]), [["count", 4, 5]]);
  s.turso.run(db, "DELETE FROM files WHERE id = 'extrarow0000000000000000000000001'");
  // Missing row.
  s.turso.run(db, "DELETE FROM files WHERE id = ?", changed._id);
  verify = await s.run("verify");
  assert.equal(verify.report.verdict, "FAIL");
  assert.deepEqual(alphaReport().sampleIssues, [{ id: changed._id, fields: ["<missing in Turso>"] }]);
  await s.run("backfill");
  // Mismatched duplicate group: in Turso only, this row joins clip-1's hash.
  s.turso.run(db, "UPDATE files SET quick_hash = 'q-alpha-1', synced_at = 1 WHERE id = ?", dupe._id);
  verify = await s.run("verify");
  assert.equal(verify.report.verdict, "FAIL");
  assert.deepEqual(alphaReport().duplicates.mismatchedKeys, ["likely:q-alpha-1"]);
  assert.deepEqual(alphaReport().sampleIssues, [{ id: dupe._id, fields: ["quickHash"] }]);
});

test("a backfill rewrites file times Turso holds as the neighbouring double (protocol 1 writes), and verify then passes", async t => {
  const s = setup();
  t.after(s.done);
  const [first, second] = s.catalog.alpha.files;
  await s.store.db.patch(first._id, { createdAtFile: 1797221013210.6707 });
  await s.store.db.patch(second._id, { modifiedAtFile: 1797221294227.3901 });
  assert.equal((await s.run("backfill")).status, "completed");
  s.same("alpha");
  // What dev workspace B holds after protocol 1 writes (an old sync time, so
  // verify does not put the difference down to activity).
  const db = s.dbName("alpha");
  s.turso.run(db, "UPDATE files SET created_at_file = ?, synced_at = 1 WHERE id = ?", 1797221013210.671, first._id);
  s.turso.run(db, "UPDATE files SET modified_at_file = ?, synced_at = 1 WHERE id = ?", 1797221294227.39, second._id);
  let verify = await s.run("verify");
  const alpha = () => verify.report.tenants[s.catalog.alpha.tenant._id];
  assert.equal(verify.report.verdict, "FAIL");
  assert.deepEqual([...alpha().sampleIssues].sort((a, b) => a.id < b.id ? -1 : 1),
    [{ id: first._id, fields: ["createdAtFile"] }, { id: second._id, fields: ["modifiedAtFile"] }].sort((a, b) => a.id < b.id ? -1 : 1));
  const backfill = await s.run("backfill");
  assert.equal(backfill.status, "completed");
  assert.equal(backfill.totals.tenants[s.catalog.alpha.tenant._id].upserted, 2, "both rows are rewritten, nothing else");
  s.same("alpha");
  verify = await s.run("verify");
  assert.equal(verify.report.verdict, "PASS", JSON.stringify(verify.report));
});

test("verify is INCONCLUSIVE when the mismatched drive had activity after verify started", async t => {
  const s = setup();
  t.after(s.done);
  await s.run("backfill");
  const db = s.dbName("alpha");
  const { tenant, machine, drive, files } = s.catalog.alpha;
  s.turso.run(db, "UPDATE files SET size_bytes = size_bytes + 1, synced_at = 1 WHERE id = ?", files[0]._id);
  s.store.add("scanSessions", { tenantId: tenant._id, machineId: machine._id, driveId: drive._id, rootPath: drive.mountPath, startedAt: Date.now() + 60_000,
    status: "running", filesScanned: 0, bytesScanned: 0, errorsCount: 0, agentVersion: "1.2.6" });
  const verify = await s.run("verify");
  assert.equal(verify.report.verdict, "INCONCLUSIVE", JSON.stringify(verify.report.tenants[tenant._id]));
  assert.equal(verify.report.tenants[s.catalog.beta.tenant._id].verdict, "PASS");
});

test("measureWrites schema-compare builds the shipped v1 and v2 schemas side by side, reports each step and drops both tables", async t => {
  const s = setup();
  t.after(s.done);
  t.after(withEnv({ CONVEX_CLOUD_URL: "http://127.0.0.1:3210" })); // measureWrites runs only on dev or a loopback backend
  assert.equal((await s.run("backfill")).status, "completed");
  const tenantId = s.catalog.alpha.tenant._id;
  const before = s.turso.query(s.dbName("alpha"), "SELECT * FROM files ORDER BY id");
  const jobs = s.m("filesStoreJobs");
  assert.deepEqual(jobs.measureTableStatements("measure_v1").map(sql => sql.split("(")[0].trim()), [
    "CREATE TABLE measure_v1", "CREATE UNIQUE INDEX measure_v1_drive_path ON measure_v1", "CREATE INDEX measure_v1_full_hash ON measure_v1",
    "CREATE INDEX measure_v1_quick_hash_size ON measure_v1", "CREATE INDEX measure_v1_project ON measure_v1",
    "CREATE INDEX measure_v1_classification ON measure_v1"]);
  assert.match(jobs.measureTableStatements("measure_v2")[0], /WITHOUT ROWID$/);
  const result = await jobs.measureWrites.handler(s.ctx, { tenantId, scenario: "schema-compare", rows: 40 });
  for (const table of ["measure_v1", "measure_v2"]) {
    assert.equal(result[table].indexes, table === "measure_v1" ? 5 : 4);
    assert.deepEqual(["insert", "resaveUnchanged", "hashChange", "softDelete"].map(step => result[table][step].affected), [40, 0, 40, 40], table);
    assert.equal(result[table].resaveUnchanged.rowsWritten, 0, "an unchanged re-save writes nothing");
  }
  assert.deepEqual(s.turso.query(s.dbName("alpha"), "SELECT name FROM sqlite_master WHERE name LIKE 'measure%'"), [], "both tables are dropped");
  assert.deepEqual(s.turso.query(s.dbName("alpha"), "SELECT * FROM files ORDER BY id"), before, "the files table is untouched");
  const restore = withEnv({ CONVEX_CLOUD_URL: "https://determined-anaconda-827.convex.cloud" });
  try { await assert.rejects(jobs.measureWrites.handler(s.ctx, { tenantId, scenario: "schema-compare" }), /dev-only/); } finally { restore(); }
});
