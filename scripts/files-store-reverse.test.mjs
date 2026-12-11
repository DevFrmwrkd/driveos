import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { root, withEnv } from "./lib/convex-harness.mjs";
import { agent, DEPLOYMENT, jobRoute, media, openSession, setup, signIn } from "./lib/turso-fixture.mjs";
import { planDeployment } from "./files-store-run.mjs";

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
  void withEnv;
});
