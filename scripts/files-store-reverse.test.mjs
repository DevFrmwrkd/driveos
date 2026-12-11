import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { root, withEnv } from "./lib/convex-harness.mjs";
import { agent, DEPLOYMENT, jobRoute, media, openSession, setup, signIn, TURSO_MODE_ENV } from "./lib/turso-fixture.mjs";
import { planDeployment, printReverse, rotationSummary } from "./files-store-run.mjs";

// The reverse run (PR B, D9) and the run script's production guard (§2.12).
const { fileRowFromSql, canonicalFileRow } = createRequire(import.meta.url)(path.join(root, "packages/shared/dist/filesStore/index.js"));
const HASH = "c".repeat(64);
const CLAIM = "claim-token-0123456789-abcdef";

async function runReverse(s, dryRun = false) {
  const fs = s.m("filesStore");
  const started = await fs.startReverse.handler(s.ctx, { tenantId: s.tenantId("alpha"), confirm: s.confirm("alpha"), dryRun });
  assert.equal(started.ok, true, JSON.stringify(started));
  return started;
}

async function finishReverseRun(s, runId) {
  // The grace period for in-flight writes: let it pass, then run every slice.
  const run = s.store.rows("filesStoreRuns").find(row => row._id === runId);
  await s.store.db.patch(runId, { position: { ...run.position, graceUntil: Date.now() - 1 } });
  await s.drain({ only: ["filesStoreJobs.reverse"] });
  return await s.m("filesStore").runStatus.handler(s.ctx, { runId });
}

test("the reverse run refuses without a Turso workspace, the confirm string, an idle workspace and an empty outbox", async t => {
  const s = setup();
  t.after(s.done);
  await s.prepare();
  const fs = s.m("filesStore");
  const refuse = async args => (await fs.startReverse.handler(s.ctx, { tenantId: s.tenantId("alpha"), confirm: s.confirm("alpha"), dryRun: false, ...args })).failures ?? [];
  assert.match((await refuse({})).join(" "), /not on Turso/);
  assert.equal((await s.cutover()).ok, true);
  assert.match((await refuse({ confirm: `${DEPLOYMENT}:${s.tenantId("beta")}` })).join(" "), /--confirm/);
  const job = s.store.add("cleanupJobs", { tenantId: s.tenantId("alpha"), machineId: s.catalog.alpha.machine._id, requestedBy: "u", approvedBy: "u",
    action: "scan", status: "running", affectedFileIds: [], affectedBytes: 0, createdAt: 1, updatedAt: 1 });
  assert.match((await refuse({})).join(" "), /cleanup job .* is running/);
  await s.store.db.patch(job._id, { status: "completed" });
  const entry = s.store.add("catalogOutbox", { tenantId: s.tenantId("alpha"), op: "cloudUpsert", payload: { rows: [] }, createdAt: 1, attempts: 0 });
  assert.match((await refuse({})).join(" "), /outbox/);
  await s.store.db.delete(entry._id);
  assert.equal(s.registry("alpha").writeFreeze, undefined, "a refused run freezes nothing");
  assert.equal(s.store.rows("filesStoreRuns").filter(run => run.kind === "reverse").length, 0);
});

test("reverse copies Turso back to Convex (new ids for Turso rows), remaps quarantine items, returns to dual; backfill and verify pass after", async t => {
  const s = setup();
  t.after(s.done);
  const { tenant, machine, drive } = s.catalog.alpha;
  const dup = name => s.store.add("files", { tenantId: tenant._id, driveId: drive._id, machineId: machine._id, source: "local", path: `D:/alpha/dup/${name}.mov`,
    name: `${name}.mov`, extension: "mov", sizeBytes: 5_000_000, createdAtFile: 1, modifiedAtFile: 2, lastSeenAt: 3, observationRevision: 1,
    quickHash: "dq", fullHash: HASH, classification: "UNKNOWN", riskLevel: "green", storageTier: "hot", isGenerated: false, isRaw: false, isFinal: false, isProjectFile: false });
  const keep = dup("keep");
  await s.prepare();
  assert.equal((await s.cutover()).ok, true);
  const state = s.store.rows("analysisState").find(row => row.tenantId === tenant._id);
  await s.store.db.patch(state._id, { scheduled: false, analysisFunctionId: undefined, resultBuildRunId: undefined });
  // Turso-period changes: new files (Turso ids), a changed file, a deletion, a cloud upload.
  const sessionId = openSession(s);
  const up = files => agent(s, "uploadBatch", "alpha", { scanSessionId: sessionId, driveId: drive._id, catalogReceiptProtocol: 1, files });
  const copy = { ...media(1), path: "D:/alpha/dup/copy.mov", name: "copy.mov", sizeBytes: 5_000_000, fullHash: HASH, quickHash: "dq", classification: "UNKNOWN", riskLevel: "green", isRaw: false };
  assert.equal((await up([media(2), copy])).status, 200);
  const seeded = s.catalog.alpha.files[1];
  assert.equal((await up([{ ...media(9), path: seeded.path, name: seeded.name, sizeBytes: 8_888_888 }])).status, 200);
  const gone = s.catalog.alpha.files[2];
  const deleted = await agent(s, "reportMissingFiles", "alpha", { scanSessionId: sessionId, driveId: drive._id, files: [{ path: gone.path, sizeBytes: gone.sizeBytes,
    modifiedAtFile: gone.modifiedAtFile, quickHash: gone.quickHash, fileId: gone._id, catalogVersion: gone.observationRevision }] });
  assert.deepEqual(deleted.body.receipts.map(r => r.status), ["deleted"]);
  signIn(s, "alpha", "admin");
  const connection = s.store.add("cloudConnections", { tenantId: tenant._id, provider: "google_drive", accountEmail: "c@driveos.test", status: "connected",
    quotaBytesTotal: 1, quotaBytesUsed: 0, lastSyncAt: 0, createdAt: 1 });
  await s.m("cloud").uploadCloudFileBatch.handler(s.ctx, { connectionId: connection._id, files: [{ providerFileId: "p1", name: "c.mov", path: "/c.mov",
    parentId: "root", sizeBytes: 1, mimeType: "video/mp4", modifiedTime: 1.5, classification: "RAW" }] });
  await s.drain({ only: ["catalogOutbox.drain"] });
  // Quarantine the Turso-created copy (its quarantine item names a Turso id).
  const copyId = s.turso.query(s.dbName("alpha"), "SELECT id FROM files WHERE path = 'D:/alpha/dup/copy.mov'")[0].id;
  s.store.add("duplicateClusters", { tenantId: tenant._id, hashKey: HASH, type: "exact", fileIds: [keep._id, copyId], fileCount: 2, totalBytes: 1, wastedBytes: 1,
    recommendedKeepFileId: keep._id, projectIds: [], riskLevel: "green", explanation: "x", status: "open", createdAt: 1, updatedAt: 1 });
  await s.m("cleanupActions").queueQuarantine.handler(s.ctx, { fileIds: [copyId] });
  const job = s.store.rows("cleanupJobs").at(-1);
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: job._id, status: "running", claimToken: CLAIM, keepCopyProtocol: 1 });
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: job._id, status: "completed", claimToken: CLAIM, keepCopyProtocol: 1, result: {},
    quarantineFiles: [{ fileId: copyId, originalPath: "D:/alpha/dup/copy.mov", quarantinePath: "D:/q/copy.mov", sizeBytes: 5_000_000 }] });
  await s.drain({ only: ["catalogOutbox.drain"] });
  const tursoRows = () => s.turso.query(s.dbName("alpha"), "SELECT * FROM files ORDER BY path").map(raw => fileRowFromSql({ ...raw }));
  const tursoBefore = tursoRows();

  // Dry run: counts only, nothing frozen, nothing written.
  const convexBefore = JSON.stringify(s.store.rows("files"));
  const dry = await runReverse(s, true);
  await s.drain({ only: ["filesStoreJobs.reverse"] });
  const dryStatus = await s.m("filesStore").runStatus.handler(s.ctx, { runId: dry.runId });
  assert.equal(dryStatus.status, "completed");
  // Two Turso-created rows (new-2 and the quarantined copy), two changed rows (the rescan and the deletion), one cloud row.
  assert.deepEqual([dryStatus.totals.inserted, dryStatus.totals.patched, dryStatus.totals.swept, dryStatus.totals.cloudInserted], [2, 2, 0, 1]);
  assert.equal(JSON.stringify(s.store.rows("files")), convexBefore);
  assert.equal(s.registry("alpha").writeFreeze, undefined);

  // The real run: writes pause at once.
  const started = await runReverse(s);
  assert.equal(s.registry("alpha").writeFreeze.reason, "reverse");
  const frozenUpload = await up([media(5)]);
  assert.deepEqual([frozenUpload.status, frozenUpload.retryAfter], [503, "300"]);
  await assert.rejects(s.m("cleanupActions").queueQuarantine.handler(s.ctx, { fileIds: [keep._id] }), /paused for maintenance/);
  await assert.rejects(s.m("drives").remove.handler(s.ctx, { driveId: drive._id }), /paused for maintenance/);
  const status = await finishReverseRun(s, started.runId);
  assert.equal(status.status, "completed", JSON.stringify(status.error));
  assert.equal(status.report.status, "returned_to_dual");
  assert.deepEqual([status.totals.inserted, status.totals.patched, status.totals.cloudInserted, status.totals.remapped], [2, 2, 1, 1]);

  const row = s.registry("alpha");
  assert.deepEqual([row.primary, row.writeFreeze, row.mirrorDirtyReason], [undefined, undefined, "reverse"]);
  assert.equal(await s.m("filesBackend").tenantFilesMode(s.ctx, tenant._id), "dual");
  assert.ok(s.scheduled.some(call => call.name === "scans.runManualAnalysis"), "an analysis on Convex rows is queued");
  assert.ok(s.scheduled.some(call => call.name === "filesStoreActions.rotateTenantCredentials"));
  // Convex now holds every Turso row (Turso-created rows under new ids).
  const rows = s.m("filesStoreRows");
  const convexRows = s.store.rows("files").filter(f => f.tenantId === tenant._id).map(doc => rows.toFileRow(doc, 0)).sort((a, b) => a.path < b.path ? -1 : 1);
  const strip = list => list.map(r => canonicalFileRow({ ...r, id: r.id.startsWith("t") && r.id.length === 32 ? "<turso>" : r.id }));
  const relabel = list => list.map(r => canonicalFileRow({ ...r, id: s.store.rows("files").some(f => f._id === r.id && s.catalog.alpha.files.concat([keep]).some(seed => seed._id === r.id)) ? r.id : "<turso>" }));
  assert.deepEqual(relabel(convexRows), strip(tursoBefore));
  assert.equal(s.store.rows("files").find(f => f._id === seeded._id).sizeBytes, 8_888_888, "a changed row is patched in place");
  assert.equal(typeof s.store.rows("files").find(f => f._id === gone._id).deletedAt, "number");
  assert.equal(s.store.rows("cloudFiles").filter(c => c.tenantId === tenant._id).length, 1);
  const item = s.store.rows("quarantineItems").at(-1);
  const remapped = s.store.rows("files").find(f => f._id === item.fileId);
  assert.equal(remapped?.path, "D:/alpha/dup/copy.mov", "the quarantine item points at the new Convex row");
  assert.equal(item.keepCopyProof.fileId, item.fileId);

  // Back in dual: backfill reconciles Turso to Convex (Turso-only ids are healed or swept), verify passes.
  const backfill = await s.run("backfill", { tenants: [tenant._id] });
  assert.equal(backfill.status, "completed", JSON.stringify(backfill.error));
  const verify = await s.run("verify", { tenants: [tenant._id] });
  assert.equal(verify.report.verdict, "PASS", JSON.stringify(verify.report.tenants[tenant._id]));
});

test("cancelling a reverse run lifts its freeze and leaves the workspace on Turso", async t => {
  const s = setup();
  t.after(s.done);
  await s.prepare();
  assert.equal((await s.cutover()).ok, true);
  const started = await runReverse(s);
  assert.equal(s.registry("alpha").writeFreeze.runId, String(started.runId));
  assert.deepEqual(await s.m("filesStore").cancelRun.handler(s.ctx, { runId: started.runId }), { cancelled: true });
  assert.equal(s.registry("alpha").writeFreeze, undefined);
  assert.equal(s.registry("alpha").primary, "turso");
});

test("the run script guard: dev and local run everything; other deployments only status and backfill --dry-run without --allow-write", () => {
  const dev = { CONVEX_DEPLOYMENT: "dev:nautical-giraffe-891" };
  const prodEnv = { CONVEX_DEPLOYMENT: "dev:nautical-giraffe-891" };
  const nowhere = path.join(root, "scripts", "lib"); // no .env.local here
  assert.equal(planDeployment("reverse", {}, dev, nowhere).ok, true);
  assert.equal(planDeployment("cutover", {}, { CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210" }, nowhere).ok, true);
  assert.equal(planDeployment("status", {}, { CONVEX_SELF_HOSTED_URL: "http://10.0.0.5:3210" }, nowhere).ok, false);
  const prod = { deployment: "prod:determined-anaconda-827" };
  const ok = planDeployment("status", prod, prodEnv, nowhere);
  assert.deepEqual([ok.ok, ok.prod, ok.target.name], [true, true, "determined-anaconda-827"]);
  assert.equal(planDeployment("backfill", { ...prod, dryRun: true }, prodEnv, nowhere).ok, true);
  for (const command of ["backfill", "verify", "cutover", "reverse", "resume", "cancel"])
    assert.match(planDeployment(command, prod, prodEnv, nowhere).error, /only status and backfill --dry-run/, command);
  assert.match(planDeployment("cutover", { ...prod, "allow-write": "prod:other" }, prodEnv, nowhere).error, /--allow-write prod:determined-anaconda-827/);
  assert.equal(planDeployment("cutover", { ...prod, "allow-write": "prod:determined-anaconda-827" }, prodEnv, nowhere).ok, true);
  assert.match(planDeployment("status", { deployment: "dev:other-deployment" }, dev, nowhere).error, /does not match/);
  assert.match(planDeployment("status", { deployment: "PROD" }, dev, nowhere).error, /<type>:<name>/);
  assert.match(planDeployment("status", {}, {}, nowhere).error, /No deployment configured/);
  // PR C: purge is never read-only (even a dry run mints a Turso token); a real purge outside dev and local also needs --backup-ref.
  const allow = { ...prod, "allow-write": "prod:determined-anaconda-827" };
  assert.equal(planDeployment("purge", {}, dev, nowhere).ok, true);
  assert.equal(planDeployment("purge", {}, { CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210" }, nowhere).ok, true);
  assert.match(planDeployment("purge", { ...prod, dryRun: true }, prodEnv, nowhere).error, /only status and backfill --dry-run/);
  assert.equal(planDeployment("purge", { ...allow, dryRun: true }, prodEnv, nowhere).ok, true);
  assert.match(planDeployment("purge", allow, prodEnv, nowhere).error, /without --backup-ref/);
  assert.equal(planDeployment("purge", { ...allow, "backup-ref": "convex-export-2026-12-11" }, prodEnv, nowhere).ok, true);
  // rotate changes data: it runs on dev and local, elsewhere only with --allow-write naming the deployment.
  assert.equal(planDeployment("rotate", {}, dev, nowhere).ok, true);
  assert.equal(planDeployment("rotate", {}, { CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210" }, nowhere).ok, true);
  assert.match(planDeployment("rotate", prod, prodEnv, nowhere).error, /Refusing rotate on prod:determined-anaconda-827: only status and backfill --dry-run/);
  assert.match(planDeployment("rotate", { ...prod, "allow-write": "prod:other" }, prodEnv, nowhere).error, /--allow-write prod:determined-anaconda-827/);
  assert.equal(planDeployment("rotate", allow, prodEnv, nowhere).ok, true);
  assert.match(planDeployment("rotate", {}, { CONVEX_SELF_HOSTED_URL: "http://10.0.0.5:3210" }, nowhere).error, /only loopback/);
  assert.deepEqual(rotationSummary({ status: "failed", attempt: 0, startedAt: Date.UTC(2026, 11, 11, 10), error: "PlatformError: x", retryScheduled: true }),
    { status: "failed", attempt: 0, startedAt: "2026-12-11T10:00:00.000Z", retryScheduled: true, error: "PlatformError: x" });
  assert.deepEqual(rotationSummary({ status: "no_database" }), { status: "no_database" });
  void withEnv;
});

// ---- PR C: the reverse run after a purge, legacy rows, retried pages ---------

const PURGE_ENV = { ...TURSO_MODE_ENV, FILES_STORE_PURGE_MIN_DAYS: "0" };

/** Convex rows of a workspace per (drive, path); every count must be 1. */
function rowsPerKey(s, slug) {
  const counts = new Map();
  for (const f of s.store.rows("files").filter(f => f.tenantId === s.tenantId(slug))) counts.set(`${f.driveId}|${f.path}`, (counts.get(`${f.driveId}|${f.path}`) ?? 0) + 1);
  return counts;
}

test("reverse after a purge: every row comes back once under a new id, quarantine items and keep proofs are remapped, backfill heals every row and verify passes", async t => {
  const s = setup({ env: PURGE_ENV });
  t.after(s.done);
  const { tenant, machine, drive } = s.catalog.alpha;
  const dup = name => s.store.add("files", { tenantId: tenant._id, driveId: drive._id, machineId: machine._id, source: "local", path: `D:/alpha/dup/${name}.mov`,
    name: `${name}.mov`, extension: "mov", sizeBytes: 5_000_000, createdAtFile: 1, modifiedAtFile: 2, lastSeenAt: 3, observationRevision: 1,
    quickHash: "dq", fullHash: HASH, classification: "UNKNOWN", riskLevel: "green", storageTier: "hot", isGenerated: false, isRaw: false, isFinal: false, isProjectFile: false });
  const keep = dup("keep"), extra = dup("extra");
  const connection = s.store.add("cloudConnections", { tenantId: tenant._id, provider: "google_drive", accountEmail: "c@driveos.test", status: "connected",
    quotaBytesTotal: 1, quotaBytesUsed: 0, lastSyncAt: 0, createdAt: 1 });
  const cloud = s.store.add("cloudFiles", { tenantId: tenant._id, provider: "google_drive", providerFileId: "p1", cloudConnectionId: connection._id, name: "c.mov",
    path: "/c.mov", parentId: "root", sizeBytes: 1, mimeType: "video/mp4", modifiedTime: 1.5, trashed: false, classification: "RAW" });
  const cluster = s.store.add("duplicateClusters", { tenantId: tenant._id, hashKey: HASH, type: "exact", fileIds: [keep._id, extra._id], fileCount: 2, totalBytes: 1,
    wastedBytes: 1, recommendedKeepFileId: keep._id, projectIds: [], riskLevel: "green", explanation: "x", status: "open", createdAt: 1, updatedAt: 1 });
  await s.prepare();
  assert.equal((await s.cutover()).ok, true);
  const state = s.store.rows("analysisState").find(row => row.tenantId === tenant._id);
  await s.store.db.patch(state._id, { scheduled: false, analysisFunctionId: undefined, resultBuildRunId: undefined });
  // Quarantine a copy from before the switch: the item and its keep proof name original Convex ids.
  signIn(s, "alpha", "admin");
  await s.m("cleanupActions").queueQuarantine.handler(s.ctx, { fileIds: [extra._id], clusterId: cluster._id });
  const job = s.store.rows("cleanupJobs").at(-1);
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: job._id, status: "running", claimToken: CLAIM, keepCopyProtocol: 1 });
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: job._id, status: "completed", claimToken: CLAIM, keepCopyProtocol: 1, result: {},
    quarantineFiles: [{ fileId: extra._id, originalPath: "D:/alpha/dup/extra.mov", quarantinePath: "D:/q/extra.mov", sizeBytes: 5_000_000 }] });
  await s.drain({ only: ["catalogOutbox.drain", "filesStoreActions.rotateTenantCredentials"] });
  const quarantined = s.store.rows("quarantineItems").at(-1);
  assert.deepEqual([quarantined.fileId, quarantined.keepCopyProof.fileId, quarantined.keepCopyProof.keepFileId], [extra._id, extra._id, keep._id]);
  // A Turso-period upload (a Turso id).
  const sessionId = openSession(s);
  assert.equal((await agent(s, "uploadBatch", "alpha", { scanSessionId: sessionId, driveId: drive._id, catalogReceiptProtocol: 1, files: [media(3)] })).status, 200);

  const purge = await s.m("filesStorePurge").startPurge.handler(s.ctx, { tenantId: tenant._id, confirm: s.confirm("alpha"), dryRun: false });
  assert.equal(purge.ok, true, JSON.stringify(purge));
  await s.drain({ only: ["filesStoreJobs.purge"] });
  assert.equal((await s.m("filesStore").runStatus.handler(s.ctx, { runId: purge.runId })).report.status, "purged");
  assert.deepEqual(await s.m("filesStore").tenantFileCounts.handler(s.ctx, { tenantId: tenant._id }), { hasFiles: false, hasCloudFiles: false });
  assert.equal(typeof s.registry("alpha").convexPurge.completedAt, "number");
  assert.equal(typeof s.store.raw(drive._id).tursoCatalogAt, "number");

  const tursoFiles = s.turso.query(s.dbName("alpha"), "SELECT COUNT(*) AS n FROM files")[0].n;
  const started = await runReverse(s);
  const status = await finishReverseRun(s, started.runId);
  assert.equal(status.status, "completed", JSON.stringify(status.error));
  assert.equal(status.report.status, "returned_to_dual");
  assert.deepEqual([status.totals.inserted, status.totals.patched, status.totals.cloudInserted, status.totals.remapped, status.totals.unmapped], [tursoFiles, 0, 1, 1, 0]);
  const counts = rowsPerKey(s, "alpha");
  assert.equal(counts.size, tursoFiles);
  assert.ok([...counts.values()].every(n => n === 1), "each drive and path has exactly one Convex row");
  assert.equal(s.store.rows("files").some(f => f._id === extra._id || f._id === keep._id), false, "Convex never reuses the original ids");
  const item = s.store.rows("quarantineItems").find(row => row._id === quarantined._id);
  const byId = id => s.store.rows("files").find(f => f._id === id);
  assert.equal(byId(item.fileId)?.path, "D:/alpha/dup/extra.mov", "the quarantine item points at the live row with the same path");
  assert.equal(item.keepCopyProof.fileId, item.fileId);
  assert.equal(byId(item.keepCopyProof.keepFileId)?.path, "D:/alpha/dup/keep.mov");
  assert.equal(s.store.rows("cloudFiles").filter(c => c.tenantId === tenant._id && c.providerFileId === "p1").length, 1);
  assert.equal(s.store.rows("cloudFiles").some(c => c._id === cloud._id), false);
  assert.deepEqual([s.registry("alpha").convexPurge, s.store.raw(drive._id).tursoCatalogAt], [undefined, undefined], "the purge marker and drive markers are cleared");

  const backfill = await s.run("backfill", { tenants: [tenant._id] });
  assert.equal(backfill.status, "completed", JSON.stringify(backfill.error));
  const totals = backfill.totals.tenants[tenant._id];
  assert.deepEqual([totals.conflicts, totals.healed], [0, tursoFiles], "every row is healed (its Turso row holds the old id)");
  const verify = await s.run("verify", { tenants: [tenant._id] });
  assert.equal(verify.report.verdict, "PASS", JSON.stringify(verify.report.tenants[tenant._id]));
  const runs = await s.m("filesStore").status.handler(s.ctx, {});
  assert.equal(runs.databases.find(db => db.tenantId === tenant._id).convexPurge, null, "status no longer shows the purge marker");
});

test("a reverse with legacy rows (no tenantId) and no purge stamps them instead of inserting duplicates; backfill and verify pass", async t => {
  const s = setup();
  t.after(s.done);
  const legacy = s.store.add("files", { ...s.catalog.alpha.files[1], tenantId: undefined, path: "D:/alpha/legacy.mov" });
  await s.prepare();
  assert.equal((await s.cutover()).ok, true);
  const status = await finishReverseRun(s, (await runReverse(s)).runId);
  assert.equal(status.status, "completed", JSON.stringify(status.error));
  assert.equal(status.totals.inserted, 0, "no Turso row is copied in as a new Convex row");
  const atPath = s.store.rows("files").filter(f => f.path === "D:/alpha/legacy.mov");
  assert.deepEqual(atPath.map(f => [f._id, f.tenantId]), [[legacy._id, s.tenantId("alpha")]], "the legacy row is stamped in place");
  assert.ok([...rowsPerKey(s, "alpha").values()].every(n => n === 1));
  const backfill = await s.run("backfill", { tenants: [s.tenantId("alpha")] });
  assert.equal(backfill.totals.tenants[s.tenantId("alpha")].conflicts, 0);
  const verify = await s.run("verify", { tenants: [s.tenantId("alpha")] });
  assert.equal(verify.report.verdict, "PASS", JSON.stringify(verify.report.tenants[s.tenantId("alpha")]));
});

test("reverseApplyRows applied twice to the same page creates no duplicates", async t => {
  const s = setup();
  t.after(s.done);
  const { drive } = s.catalog.alpha;
  await s.prepare();
  assert.equal((await s.cutover()).ok, true);
  const sessionId = openSession(s);
  assert.equal((await agent(s, "uploadBatch", "alpha", { scanSessionId: sessionId, driveId: drive._id, catalogReceiptProtocol: 1, files: [media(1), media(2)] })).status, 200);
  const fs = s.m("filesStore");
  const started = await runReverse(s);
  const { lease } = await fs.claimRunLease.handler(s.ctx, { runId: started.runId });
  const rows = s.turso.query(s.dbName("alpha"), "SELECT * FROM files ORDER BY id").map(raw => fileRowFromSql({ ...raw }));
  const apply = () => fs.reverseApplyRows.handler(s.ctx, { runId: started.runId, lease, tenantId: s.tenantId("alpha"), table: "files", rows, dryRun: false });
  const first = await apply();
  assert.deepEqual([first.ok, first.inserted, first.patched, first.unchanged], [true, 2, 0, rows.length - 2]);
  const second = await apply();
  assert.deepEqual([second.ok, second.inserted, second.patched, second.unchanged], [true, 0, 0, rows.length], "a retried page finds the rows it inserted by drive and path");
  assert.equal(rowsPerKey(s, "alpha").size, rows.length);
  assert.ok([...rowsPerKey(s, "alpha").values()].every(n => n === 1));
  await fs.cancelRun.handler(s.ctx, { runId: started.runId });
});

test("the reverse copy skips and counts Turso rows on another workspace's drive or connection, before update and insert, dry runs included; a gone drive is copied as before", async t => {
  const s = setup();
  t.after(s.done);
  const alpha = s.tenantId("alpha"), beta = s.tenantId("beta");
  const alphaDrive = s.catalog.alpha.drive, betaDrive = s.catalog.beta.drive;
  const betaConnection = s.store.add("cloudConnections", { tenantId: beta, provider: "google_drive", accountEmail: "beta@driveos.test", status: "connected",
    quotaBytesTotal: 1, quotaBytesUsed: 0, lastSyncAt: 0, createdAt: 1 });
  const noWorkspaceDrive = s.store.add("drives", { label: "no workspace", volumeId: "vol-none", capacityBytes: 0, freeBytes: 0, usedBytes: 0,
    mountPath: "E:/", tier: "hot", status: "offline", lastSeenAt: 1, firstSeenAt: 1 });
  const goneDrive = s.store.add("drives", { tenantId: alpha, label: "gone", volumeId: "vol-gone", capacityBytes: 0, freeBytes: 0, usedBytes: 0,
    mountPath: "F:/", tier: "hot", status: "offline", lastSeenAt: 1, firstSeenAt: 1 });
  await s.store.db.delete(goneDrive._id);
  await s.prepare();
  assert.equal((await s.cutover()).ok, true);
  const db = s.dbName("alpha");
  const [template] = s.turso.query(db, "SELECT * FROM files WHERE drive_id = ? ORDER BY id LIMIT 1", alphaDrive._id);
  const insertFile = (id, driveId, path) => {
    const row = { ...template, id, drive_id: driveId, path };
    const columns = Object.keys(row);
    s.turso.run(db, `INSERT INTO files (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...columns.map(column => row[column]));
  };
  // (1) One of alpha's own rows, moved onto beta's drive in Turso: the copy must not patch it there.
  s.turso.run(db, "UPDATE files SET drive_id = ? WHERE id = ?", betaDrive._id, template.id);
  // (2) Turso-created rows on beta's drive and on a drive of no workspace: the copy must not insert them.
  insertFile(`t${"b".repeat(31)}`, betaDrive._id, "D:/beta/planted.mov");
  insertFile(`t${"c".repeat(31)}`, noWorkspaceDrive._id, "E:/planted.mov");
  // (3) A Turso-created row on a drive that no longer exists: copied as before.
  insertFile(`t${"d".repeat(31)}`, goneDrive._id, "F:/kept.mov");
  // (4) A cloud row on beta's connection.
  s.turso.run(db, `INSERT INTO cloud_files (id, provider, provider_file_id, cloud_connection_id, name, path, parent_id, size_bytes, mime_type, md5_checksum,
    modified_time, trashed, project_id, classification, metadata, synced_at) VALUES (?, 'google_drive', 'planted-cloud', ?, 'p.mov', '/p.mov', 'root', 1, 'video/mp4',
    NULL, 1.5, 0, NULL, 'RAW', NULL, 1)`, `t${"e".repeat(31)}`, betaConnection._id);
  const betaBefore = JSON.stringify([s.store.rows("files").filter(f => f.tenantId === beta), s.store.rows("cloudFiles").filter(c => c.tenantId === beta)]);
  const alphaRowBefore = JSON.stringify(s.store.raw(template.id));

  const expected = { skippedForeign: 3, cloudSkippedForeign: 1, inserted: 1, patched: 0, cloudInserted: 0, cloudPatched: 0 };
  const pick = totals => Object.fromEntries(Object.keys(expected).map(key => [key, totals[key]]));
  const dry = await finishReverseRun(s, (await runReverse(s, true)).runId);
  assert.equal(dry.status, "completed", JSON.stringify(dry.error));
  assert.deepEqual(pick(dry.totals), expected, "a dry run counts the same skips");
  assert.equal(JSON.stringify(s.store.raw(template.id)), alphaRowBefore);

  const real = await finishReverseRun(s, (await runReverse(s)).runId);
  assert.equal(real.status, "completed", JSON.stringify(real.error));
  assert.deepEqual(pick(real.totals), expected);
  assert.equal(s.registry("alpha").primary, undefined, "the workspace is back in dual");
  assert.equal(s.store.raw(template.id).driveId, alphaDrive._id, "alpha's row stays on alpha's drive");
  assert.equal(JSON.stringify(s.store.raw(template.id)), alphaRowBefore);
  const alphaFiles = s.store.rows("files").filter(f => f.tenantId === alpha);
  assert.equal(alphaFiles.some(f => f.driveId === betaDrive._id || f.driveId === noWorkspaceDrive._id), false, "nothing of alpha's lands on another drive");
  assert.equal(s.store.rows("files").some(f => f.path === "D:/beta/planted.mov" || f.path === "E:/planted.mov"), false);
  assert.deepEqual(alphaFiles.filter(f => f.driveId === goneDrive._id).map(f => f.path), ["F:/kept.mov"], "a gone drive's row is copied as before");
  assert.equal(s.store.rows("cloudFiles").some(c => c.providerFileId === "planted-cloud"), false);
  assert.equal(JSON.stringify([s.store.rows("files").filter(f => f.tenantId === beta), s.store.rows("cloudFiles").filter(c => c.tenantId === beta)]), betaBefore,
    "beta's rows are untouched");
  // The CLI prints the totals (with both counts) and a line naming the skips.
  const lines = [];
  printReverse(real, (...parts) => lines.push(parts.join(" ")));
  assert.match(lines[0], /^Reverse: .*"skippedForeign":3.*"cloudSkippedForeign":1/);
  assert.equal(lines[1], "Skipped 3 file row(s) and 1 cloud row(s) on another workspace's drive or connection (not copied).");
  const quiet = [];
  printReverse({ dryRun: false, totals: { skippedForeign: 0, cloudSkippedForeign: 0 }, report: {} }, (...parts) => quiet.push(parts.join(" ")));
  assert.equal(quiet.length, 1);
  // The backfill after the reverse run sweeps the skipped rows from Turso.
  const backfill = await s.run("backfill", { tenants: [alpha] });
  assert.equal(backfill.status, "completed", JSON.stringify(backfill.error));
  assert.deepEqual(s.turso.query(db, "SELECT id FROM files WHERE drive_id IN (?, ?)", betaDrive._id, noWorkspaceDrive._id), []);
  assert.deepEqual(s.turso.query(db, "SELECT id FROM cloud_files WHERE cloud_connection_id = ?", betaConnection._id), []);
});

test("the reverse copy clears a project that is missing or another workspace's, before update and insert, dry runs included; beta's project lists none of alpha's rows", async t => {
  // Security regression (PR #88 re-audit): an agent holding alpha's Turso token could name beta's project on alpha's rows,
  // and the reverse copy wrote that projectId into Convex, so beta's files.list({ projectId }) showed alpha's files.
  const s = setup();
  t.after(s.done);
  const alpha = s.tenantId("alpha"), beta = s.tenantId("beta");
  const alphaDrive = s.catalog.alpha.drive;
  const [renamed, pointedOnly, ownLinked] = s.catalog.alpha.files;
  const project = (tenantId, slug) => s.store.add("projects", { tenantId, name: slug, client: "client", slug, ownerId: "x", status: "active", tier: "hot", createdAt: 1 });
  const betaProject = project(beta, "beta-private"), alphaProject = project(alpha, "alpha-own"), goneProject = project(alpha, "alpha-gone");
  await s.store.db.delete(goneProject._id);
  const alphaConnection = s.store.add("cloudConnections", { tenantId: alpha, provider: "google_drive", accountEmail: "alpha@driveos.test", status: "connected",
    quotaBytesTotal: 1, quotaBytesUsed: 0, lastSyncAt: 0, createdAt: 1 });
  await s.prepare();
  assert.equal((await s.cutover()).ok, true);
  const db = s.dbName("alpha");
  const [template] = s.turso.query(db, "SELECT * FROM files WHERE id = ?", renamed._id);
  const insertFile = (id, path, projectId) => {
    const row = { ...template, id, drive_id: alphaDrive._id, path, name: path.split("/").pop(), project_id: projectId };
    const columns = Object.keys(row);
    s.turso.run(db, `INSERT INTO files (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...columns.map(column => row[column]));
  };
  const insertCloud = (id, providerFileId, projectId) => s.turso.run(db, `INSERT INTO cloud_files (id, provider, provider_file_id, cloud_connection_id, name, path,
    parent_id, size_bytes, mime_type, md5_checksum, modified_time, trashed, project_id, classification, metadata, synced_at) VALUES (?, 'google_drive', ?, ?, 'c.mov',
    '/c.mov', 'root', 1, 'video/mp4', NULL, 1.5, 0, ?, 'RAW', NULL, 1)`, id, providerFileId, alphaConnection._id, projectId);
  // Patch path: alpha's rows re-pointed at beta's project, one with another change (patched) and one without (nothing else to write).
  s.turso.run(db, "UPDATE files SET project_id = ?, name = 'renamed.mov' WHERE id = ?", betaProject._id, renamed._id);
  s.turso.run(db, "UPDATE files SET project_id = ? WHERE id = ?", betaProject._id, pointedOnly._id);
  // Control: a row linked to alpha's own project keeps the link.
  s.turso.run(db, "UPDATE files SET project_id = ? WHERE id = ?", alphaProject._id, ownLinked._id);
  // Insert path: Turso-created rows on alpha's own drive naming beta's project, a malformed id and a deleted project.
  insertFile(`t${"f".repeat(31)}`, "D:/alpha/planted-into-beta-project.mov", betaProject._id);
  insertFile(`t${"g".repeat(31)}`, "D:/alpha/malformed-project.mov", "not-a-project");
  insertFile(`t${"h".repeat(31)}`, "D:/alpha/gone-project.mov", goneProject._id);
  // Cloud rows on alpha's own connection: beta's project is cleared, alpha's is kept.
  insertCloud(`t${"i".repeat(31)}`, "cloud-beta-project", betaProject._id);
  insertCloud(`t${"j".repeat(31)}`, "cloud-alpha-project", alphaProject._id);
  const convexBefore = JSON.stringify([s.store.rows("files"), s.store.rows("cloudFiles")]);
  const pointedOnlyBefore = JSON.stringify(s.store.raw(pointedOnly._id));

  const dry = await finishReverseRun(s, (await runReverse(s, true)).runId);
  assert.equal(dry.status, "completed", JSON.stringify(dry.error));
  assert.equal(JSON.stringify([s.store.rows("files"), s.store.rows("cloudFiles")]), convexBefore, "a dry run writes nothing");
  const real = await finishReverseRun(s, (await runReverse(s)).runId);
  assert.equal(real.status, "completed", JSON.stringify(real.error));
  const foreign = new Set([betaProject._id, goneProject._id, "not-a-project"]);
  assert.deepEqual([...s.store.rows("files"), ...s.store.rows("cloudFiles")].filter(row => foreign.has(row.projectId)).map(row => row.path), [],
    "no Convex row names beta's project, a deleted project or a malformed one");
  signIn(s, "beta", "viewer");
  assert.deepEqual((await s.m("files").list.handler(s.ctx, { projectId: betaProject._id })).map(f => f.path), [], "beta's project lists none of alpha's rows");

  // unchanged: the re-pointed row with nothing else to write, plus the seed row this test leaves alone.
  const expected = { clearedForeignProject: 5, cloudClearedForeignProject: 1, patched: 2, unchanged: 2, inserted: 3, cloudInserted: 2, skippedForeign: 0 };
  const pick = totals => Object.fromEntries(Object.keys(expected).map(key => [key, totals[key]]));
  assert.deepEqual(pick(dry.totals), expected, "a dry run counts the same clears");
  assert.deepEqual(pick(real.totals), expected);
  assert.equal(s.registry("alpha").primary, undefined, "the workspace is back in dual");
  assert.deepEqual([s.store.raw(renamed._id).name, s.store.raw(renamed._id).projectId], ["renamed.mov", undefined], "the patch keeps the other changes, without the project");
  assert.equal(JSON.stringify(s.store.raw(pointedOnly._id)), pointedOnlyBefore, "nothing else changed: no write");
  assert.equal(s.store.raw(ownLinked._id).projectId, alphaProject._id, "alpha's own project is kept");
  const alphaFile = path => s.store.rows("files").find(f => f.tenantId === alpha && f.path === path);
  for (const path of ["D:/alpha/planted-into-beta-project.mov", "D:/alpha/malformed-project.mov", "D:/alpha/gone-project.mov"])
    assert.deepEqual([Boolean(alphaFile(path)), alphaFile(path)?.projectId], [true, undefined], `${path} is copied without the project`);
  const cloud = providerFileId => s.store.rows("cloudFiles").find(c => c.tenantId === alpha && c.providerFileId === providerFileId);
  assert.deepEqual([cloud("cloud-beta-project")?.projectId, cloud("cloud-alpha-project")?.projectId], [undefined, alphaProject._id]);
  signIn(s, "alpha", "viewer");
  assert.deepEqual((await s.m("files").list.handler(s.ctx, { projectId: alphaProject._id })).map(f => f.path), [ownLinked.path]);
  // The CLI prints both counts and a line naming the clears.
  const lines = [];
  printReverse(real, (...parts) => lines.push(parts.join(" ")));
  assert.match(lines[0], /^Reverse: .*"clearedForeignProject":5.*"cloudClearedForeignProject":1/);
  assert.equal(lines[1], "Cleared the project on 5 file row(s) and 1 cloud row(s) whose project is missing or another workspace's (copied without it).");
  // The backfill after the reverse run clears the projects in Turso too; verify passes.
  const backfill = await s.run("backfill", { tenants: [alpha] });
  assert.equal(backfill.status, "completed", JSON.stringify(backfill.error));
  const ids = [...foreign];
  assert.deepEqual(s.turso.query(db, `SELECT id FROM files WHERE project_id IN (${ids.map(() => "?").join(", ")})`, ...ids), []);
  assert.deepEqual(s.turso.query(db, `SELECT id FROM cloud_files WHERE project_id IN (${ids.map(() => "?").join(", ")})`, ...ids), []);
  const verify = await s.run("verify", { tenants: [alpha] });
  assert.equal(verify.report.verdict, "PASS", JSON.stringify(verify.report.tenants[alpha]));
});

test("files.list for a project never lists a row stamped with another workspace; the project's own and legacy rows stay listed", async t => {
  const s = setup();
  t.after(s.done);
  const alpha = s.tenantId("alpha"), beta = s.tenantId("beta");
  const betaProject = s.store.add("projects", { tenantId: beta, name: "Beta", client: "client", slug: "beta", ownerId: "x", status: "active", tier: "hot", createdAt: 1 });
  const [alphaFile] = s.catalog.alpha.files, [betaFile, legacyFile] = s.catalog.beta.files;
  await s.store.db.patch(alphaFile._id, { projectId: betaProject._id });
  await s.store.db.patch(betaFile._id, { projectId: betaProject._id });
  await s.store.db.patch(legacyFile._id, { projectId: betaProject._id, tenantId: undefined });
  signIn(s, "beta", "viewer");
  const listed = await s.m("files").list.handler(s.ctx, { projectId: betaProject._id });
  assert.deepEqual(listed.map(f => f.path).sort(), [betaFile.path, legacyFile.path].sort());
  assert.equal(listed.some(f => f.tenantId === alpha), false);
});
