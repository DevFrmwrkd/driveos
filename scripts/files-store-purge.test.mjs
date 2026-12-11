import assert from "node:assert/strict";
import test from "node:test";
import { TURSO_ENV, withEnv } from "./lib/convex-harness.mjs";
import { agent, DEPLOYMENT, jobRoute, media, openSession, setup, signIn, TURSO_MODE_ENV } from "./lib/turso-fixture.mjs";

// PR C: the gated purge of a switched workspace's old Convex file rows
// (convex/filesStorePurge.ts, filesStoreJobs.purge), against real Convex
// handlers on an in-memory database and a fake Turso on node:sqlite.
const PURGE_ENV = { ...TURSO_MODE_ENV, FILES_STORE_PURGE_MIN_DAYS: "0" };
const PROD = "determined-anaconda-827";
const DAY = 86_400_000;
const HASH = "d".repeat(64);
const CLAIM = "claim-token-0123456789-abcdef";
const numbers = result => [...new Set((result.failures ?? []).map(text => text.split(":")[0]))].sort();

/** Switches workspaces and runs the token reset each switch schedules (purge check 7 needs it). */
async function switchToTurso(s, slugs = ["alpha"]) {
  await s.prepare();
  for (const slug of slugs) assert.equal((await s.cutover(slug)).ok, true, slug);
  const resets = await s.drain({ only: ["filesStoreActions.rotateTenantCredentials"] });
  assert.ok(resets.length >= slugs.length && resets.every(reset => reset.result.status === "rotated"), JSON.stringify(resets));
}

const purgeArgs = (s, slug = "alpha", extra = {}) => ({ tenantId: s.tenantId(slug), confirm: s.confirm(slug), dryRun: false, ...extra });

async function runPurge(s, slug = "alpha", extra = {}) {
  const started = await s.m("filesStorePurge").startPurge.handler(s.ctx, purgeArgs(s, slug, extra));
  assert.equal(started.ok, true, JSON.stringify(started));
  await s.drain({ only: ["filesStoreJobs.purge"] });
  return { runId: started.runId, status: await s.m("filesStore").runStatus.handler(s.ctx, { runId: started.runId }) };
}

/** Every Convex file and cloud-file row of a workspace, legacy rows included. */
function tenantRows(s, slug) {
  const tenantId = s.tenantId(slug);
  const drives = new Set(s.store.rows("drives").filter(d => d.tenantId === tenantId).map(d => d._id));
  const connections = new Set(s.store.rows("cloudConnections").filter(c => c.tenantId === tenantId).map(c => c._id));
  return JSON.stringify({
    files: s.store.rows("files").filter(f => f.tenantId === tenantId || (f.tenantId === undefined && drives.has(f.driveId))),
    cloud: s.store.rows("cloudFiles").filter(c => c.tenantId === tenantId || (c.tenantId === undefined && connections.has(c.cloudConnectionId))),
  });
}
const tursoDump = (s, slug) => JSON.stringify([s.turso.query(s.dbName(slug), "SELECT * FROM files ORDER BY id"), s.turso.query(s.dbName(slug), "SELECT * FROM cloud_files ORDER BY id")]);

function connectionFor(s, slug) {
  return s.store.add("cloudConnections", { tenantId: s.tenantId(slug), provider: "google_drive", accountEmail: `${slug}@driveos.test`, status: "connected",
    quotaBytesTotal: 1, quotaBytesUsed: 0, lastSyncAt: 0, createdAt: 1 });
}
function cloudFile(s, tenantId, connection, providerFileId) {
  return s.store.add("cloudFiles", { ...(tenantId ? { tenantId } : {}), provider: "google_drive", providerFileId, cloudConnectionId: connection._id, name: `${providerFileId}.mov`,
    path: `/${providerFileId}.mov`, parentId: "root", sizeBytes: 1, mimeType: "video/mp4", modifiedTime: 1.5, trashed: false, classification: "RAW" });
}

test("every purge check refuses and is listed; a refused purge writes nothing", async t => {
  const s = setup();
  t.after(s.done);
  const purge = s.m("filesStorePurge");
  const alpha = s.tenantId("alpha"), beta = s.tenantId("beta");
  const start = (extra = {}) => purge.startPurge.handler(s.ctx, purgeArgs(s, "alpha", extra));
  // 2, alone: only a switched workspace.
  assert.deepEqual((await start()).failures, ["2: this workspace is not on Turso; only a switched workspace's Convex rows can be purged."]);
  await switchToTurso(s);
  const convexBefore = JSON.stringify([s.store.rows("files"), s.store.rows("cloudFiles"), s.store.rows("drives")]);
  // 6: the default minimum is 7 days.
  let result = await start();
  assert.deepEqual(numbers(result), ["6"]);
  assert.match(result.failures[0], /less than 7 day/);
  const row = s.registry("alpha");
  await s.store.db.patch(row._id, { cutoverAt: Date.now() - 8 * DAY });
  assert.deepEqual(await purge.purgeFailures(s.ctx, alpha, { stage: "start", confirm: s.confirm("alpha"), dryRun: false }), []);
  // 1: Turso configured, token key valid.
  for (const env of [{ TURSO_API_TOKEN: undefined }, { FILES_STORE_TOKEN_KEY: "short" }, { FILES_STORE_TOKEN_KEY: undefined }]) {
    const restore = withEnv(env);
    try { assert.deepEqual(numbers(await start()), ["1"], JSON.stringify(env)); } finally { restore(); }
  }
  // 2: database at the latest schema.
  await s.store.db.patch(row._id, { schemaVersion: 1 });
  assert.deepEqual(numbers(await start()), ["2"]);
  await s.store.db.patch(row._id, { schemaVersion: row.schemaVersion });
  // 3: a write freeze, a reverse run for this workspace, a purge run anywhere.
  await s.store.db.patch(row._id, { writeFreeze: { at: 1, reason: "reverse" } });
  assert.deepEqual(numbers(await start()), ["3"]);
  await s.store.db.patch(row._id, { writeFreeze: undefined });
  const run = (kind, tenantId) => s.store.add("filesStoreRuns", { kind, status: "running", dryRun: true, tenantIds: [tenantId], skippedTenantIds: [],
    position: {}, startedAt: 1, updatedAt: 1, leaseExpiresAt: 0, totals: {}, report: {} });
  for (const other of [run("reverse", alpha), run("purge", beta)]) {
    assert.deepEqual(numbers(await start()), ["3"], other.kind);
    await s.store.db.patch(other._id, { status: "completed" });
  }
  // 4: the outbox, stuck changes included.
  const entry = s.store.add("catalogOutbox", { tenantId: alpha, op: "cloudUpsert", payload: { rows: [] }, createdAt: 1, attempts: 10, stuckAt: 1 });
  assert.deepEqual(numbers(await start()), ["4"]);
  await s.store.db.delete(entry._id);
  // 5: an active cleanup job.
  const job = s.store.add("cleanupJobs", { tenantId: alpha, machineId: s.catalog.alpha.machine._id, requestedBy: "u", approvedBy: "u",
    action: "quarantine", status: "approved", affectedFileIds: [], affectedBytes: 0, createdAt: 1, updatedAt: 1 });
  assert.deepEqual(numbers(await start()), ["5"]);
  await s.store.db.patch(job._id, { status: "completed" });
  // 8: the confirm string names this deployment and this workspace.
  assert.deepEqual(numbers(await start({ confirm: `${DEPLOYMENT}:${beta}` })), ["8"]);
  assert.deepEqual(numbers(await start({ confirm: `${PROD}:${alpha}` })), ["8"]);
  // 9: a malformed backup reference, on any deployment.
  for (const backupRef of ["x", "bad;ref", " leading-space", "a".repeat(121)]) assert.deepEqual(numbers(await start({ backupRef })), ["9"], backupRef);
  // Production: 7 days whatever the setting, and a real run needs a backup reference.
  const restore = withEnv({ CONVEX_CLOUD_URL: `https://${PROD}.convex.cloud`, FILES_STORE_PURGE_MIN_DAYS: "0" });
  try {
    const prod = { confirm: `${PROD}:${alpha}` };
    await s.store.db.patch(row._id, { cutoverAt: Date.now() - 2 * DAY });
    assert.deepEqual(numbers(await start(prod)), ["6", "9"]);
    assert.deepEqual(numbers(await start({ ...prod, dryRun: true })), ["6"]);
    await s.store.db.patch(row._id, { cutoverAt: Date.now() - 8 * DAY });
    assert.deepEqual(numbers(await start(prod)), ["9"]);
    assert.deepEqual(await purge.purgeFailures(s.ctx, alpha, { stage: "start", ...prod, dryRun: false, backupRef: "convex-export 2026-12-11T10:00Z" }), []);
    assert.deepEqual(numbers(await start()), ["8", "9"]);
  } finally { restore(); }
  // Dev may lower the minimum; an invalid setting means 7 days.
  await s.store.db.patch(row._id, { cutoverAt: Date.now() - 1000 });
  for (const [value, failing] of [["0", []], ["abc", ["6"]], ["-1", ["6"]], ["2.5", ["6"]], ["400", ["6"]]]) {
    const restoreDays = withEnv({ FILES_STORE_PURGE_MIN_DAYS: value });
    try {
      const failures = await purge.purgeFailures(s.ctx, alpha, { stage: "start", confirm: s.confirm("alpha"), dryRun: false });
      assert.deepEqual(numbers({ failures }), failing, value);
    } finally { restoreDays(); }
  }
  const config = s.m("filesStoreConfig");
  const devUrl = { CONVEX_CLOUD_URL: `https://${DEPLOYMENT}.convex.cloud` }, prodUrl = { CONVEX_CLOUD_URL: `https://${PROD}.convex.cloud` };
  assert.deepEqual([config.purgeMinDays({ ...devUrl, FILES_STORE_PURGE_MIN_DAYS: "3" }), config.purgeMinDays(devUrl),
    config.purgeMinDays({ ...prodUrl, FILES_STORE_PURGE_MIN_DAYS: "0" }), config.purgeMinDays({ ...prodUrl, FILES_STORE_PURGE_MIN_DAYS: "30" })], [3, 7, 7, 30]);
  // Nothing was written by any refusal.
  assert.equal(s.store.rows("filesStoreRuns").filter(r => r.kind === "purge" && r.tenantIds[0] === alpha).length, 0);
  assert.equal(s.store.rows("auditLogs").filter(e => e.action.startsWith("files_store_purge")).length, 0);
  assert.equal(JSON.stringify([s.store.rows("files"), s.store.rows("cloudFiles"), s.store.rows("drives")]), convexBefore);
  assert.equal(s.registry("alpha").convexPurge, undefined);
});

test("a real purge drains this workspace's expired analysis scratch rows; an active one fails the run until it expires, then resume completes it", async t => {
  const s = setup({ env: PURGE_ENV });
  t.after(s.done);
  await switchToTurso(s);
  const alpha = s.tenantId("alpha"), beta = s.tenantId("beta");
  const work = (tenantId, patch = {}) => {
    const row = s.store.add("analysisWorkspaces", { tenantId, purpose: "duplicates", generation: 1, owned: false, maxFiles: 1, cursor: null, sequence: 0,
      filesRead: 0, stageBytes: 1, entryCount: 2, phase: "collect", status: "active", deadline: Date.now() - 1, expiresAt: Date.now() - 1, ...patch });
    for (const key of ["a", "b"]) s.store.add("analysisEntries", { workspaceId: row._id, tenantId, kind: "k", key, value: 1, bytes: 1 });
    return row;
  };
  work(alpha);
  work(alpha, { purpose: "recommendations", status: "completed" });
  const live = work(alpha, { deadline: Date.now() + 600_000, expiresAt: Date.now() + 900_000 });
  const betaWork = work(beta);
  const convexBefore = JSON.stringify(s.store.rows("files"));
  // A dry run reports the leftovers and drains nothing.
  const dry = await runPurge(s, "alpha", { dryRun: true });
  assert.deepEqual([dry.status.status, dry.status.report.verdict, dry.status.report.status], ["completed", "PASS", "checked"]);
  assert.deepEqual(dry.status.report.leftovers, { workspaces: 3, active: 1, more: false });
  assert.equal(s.store.rows("analysisWorkspaces").length, 4);
  assert.equal(dry.status.totals.files.checked, 4);
  assert.equal(s.store.rows("auditLogs").filter(e => e.action.startsWith("files_store_purge")).length, 0, "a dry run writes no audit entry");

  const { runId, status } = await runPurge(s);
  assert.equal(status.status, "failed");
  assert.match(status.error, /1 analysis workspace\(s\) still active; resume after they expire/);
  assert.deepEqual(s.store.rows("analysisWorkspaces").map(w => w._id).sort(), [live._id, betaWork._id].sort());
  assert.deepEqual([...new Set(s.store.rows("analysisEntries").map(e => e.workspaceId))].sort(), [live._id, betaWork._id].sort());
  assert.equal(JSON.stringify(s.store.rows("files")), convexBefore, "nothing was deleted");
  assert.equal(s.registry("alpha").convexPurge, undefined, "the gate never ran");

  await s.store.db.patch(live._id, { deadline: Date.now() - 1, expiresAt: Date.now() - 1 });
  assert.deepEqual(await s.m("filesStore").resumeRun.handler(s.ctx, { runId }), { resumed: true });
  await s.drain({ only: ["filesStoreJobs.purge"] });
  const done = await s.m("filesStore").runStatus.handler(s.ctx, { runId });
  assert.equal(done.status, "completed", done.error);
  assert.equal(done.report.status, "purged");
  assert.deepEqual(s.store.rows("analysisWorkspaces").map(w => w._id), [betaWork._id], "the tables stay; only this workspace's leftovers go");
  assert.equal(s.store.rows("analysisEntries").length, 2);
  assert.ok(done.totals.drainCalls >= 4);
});

test("the backup check refuses rows Turso cannot account for, deletes nothing, lists the ids and audits the refusal", async t => {
  const s = setup({ env: PURGE_ENV });
  t.after(s.done);
  const alpha = s.tenantId("alpha");
  const { machine } = s.catalog.alpha;
  const connection = connectionFor(s, "alpha");
  const cloud = cloudFile(s, alpha, connection, "p1");
  const extra = s.store.add("drives", { ...s.catalog.alpha.drive, label: "extra", volumeId: "vol-extra", mountPath: "E:/", machineId: machine._id });
  const extraFiles = [0, 1].map(i => s.store.add("files", { ...s.catalog.alpha.files[0], driveId: extra._id, path: `E:/x-${i}.mov` }));
  await switchToTurso(s);
  const db = s.dbName("alpha");
  const [deleted, moved] = s.catalog.alpha.files;
  s.turso.run(db, "DELETE FROM files WHERE id = ?", deleted._id);
  s.turso.run(db, "UPDATE files SET path = path || '.moved' WHERE id = ?", moved._id);
  s.turso.run(db, "DELETE FROM cloud_files WHERE id = ?", cloud._id);
  // A drive that belongs to another workspace explains nothing.
  const foreign = s.store.add("files", { ...s.catalog.alpha.files[0], driveId: s.catalog.beta.drive._id, path: "D:/beta/odd.mov" });
  // A removed drive whose Turso rows are still there explains nothing either.
  await s.store.db.delete(extra._id);
  s.turso.run(db, "DELETE FROM files WHERE id = ?", extraFiles[0]._id);
  const before = JSON.stringify([s.store.rows("files"), s.store.rows("cloudFiles")]);

  const dry = await runPurge(s, "alpha", { dryRun: true });
  assert.equal(dry.status.report.verdict, "REFUSED");
  const { runId, status } = await runPurge(s);
  assert.equal(status.status, "completed", status.error);
  assert.deepEqual([status.report.verdict, status.report.status], ["REFUSED", "refused"]);
  assert.deepEqual([...status.report.unexplainedIds].sort(), [deleted._id, cloud._id, foreign._id, extraFiles[0]._id].sort());
  assert.deepEqual(status.report.mismatchIds, [moved._id]);
  assert.deepEqual(status.report.removedDriveIds, []);
  assert.deepEqual([status.totals.files.unexplained, status.totals.files.mismatch, status.totals.files.present, status.totals.cloud.unexplained], [3, 1, 3, 1]);
  assert.equal(JSON.stringify([s.store.rows("files"), s.store.rows("cloudFiles")]), before, "nothing was deleted");
  assert.equal(s.registry("alpha").convexPurge, undefined);
  assert.equal(s.store.raw(s.catalog.alpha.drive._id).tursoCatalogAt, undefined, "no drive is marked");
  const audits = s.store.rows("auditLogs").filter(e => e.action.startsWith("files_store_purge"));
  assert.deepEqual(audits.map(e => e.action), ["files_store_purge_start", "files_store_purge_refused"]);
  assert.equal(audits[1].entityId, runId);
  const runRow = s.store.rows("filesStoreRuns").find(r => r._id === runId);
  assert.equal(JSON.stringify([runRow, audits]).includes(":/"), false, "no path in run state or audit text");
});

test("rows of a removed drive are explained once its Turso rows are gone; while that outbox change is pending the purge refuses", async t => {
  const s = setup({ env: PURGE_ENV });
  t.after(s.done);
  const { machine } = s.catalog.alpha;
  const extra = s.store.add("drives", { ...s.catalog.alpha.drive, label: "extra", volumeId: "vol-extra", mountPath: "E:/", machineId: machine._id });
  const extraFiles = [0, 1].map(i => s.store.add("files", { ...s.catalog.alpha.files[0], driveId: extra._id, path: `E:/x-${i}.mov` }));
  await switchToTurso(s);
  signIn(s, "alpha", "admin");
  await s.m("drives").remove.handler(s.ctx, { driveId: extra._id });
  assert.equal(s.store.raw(extra._id), undefined);
  assert.equal(s.store.rows("files").filter(f => f.driveId === extra._id).length, 2, "the switch keeps Convex rows as they were");
  assert.deepEqual(numbers(await s.m("filesStorePurge").startPurge.handler(s.ctx, purgeArgs(s))), ["4"]);
  await s.drain({ only: ["catalogOutbox.drain"] });
  assert.equal(s.turso.query(s.dbName("alpha"), "SELECT COUNT(*) AS n FROM files WHERE drive_id = ?", extra._id)[0].n, 0);
  const { status } = await runPurge(s);
  assert.equal(status.status, "completed", status.error);
  assert.deepEqual([status.report.verdict, status.report.status], ["PASS", "purged"]);
  assert.equal(status.totals.files.removedDrive, 2);
  assert.deepEqual([...status.report.removedDriveIds].sort(), extraFiles.map(f => f._id).sort());
  assert.equal(status.totals.files.deleted, 6);
  assert.equal(s.store.rows("files").length, 4, "only beta's rows are left");
});

test("isolation: only the target workspace's rows go; dual and other Turso workspaces, foreign legacy rows and orphans stay byte-identical", async t => {
  const s = setup({ env: PURGE_ENV, tenants: ["alpha", "beta", "gamma"] });
  t.after(s.done);
  const alpha = s.tenantId("alpha");
  const legacy = slug => s.store.add("files", { ...s.catalog[slug].files[1], tenantId: undefined, path: `D:/${slug}/legacy.mov` });
  const alphaLegacy = legacy("alpha"), betaLegacy = legacy("beta");
  const orphan = s.store.add("files", { ...s.catalog.alpha.files[1], tenantId: undefined, driveId: undefined, path: "/orphan.mov" });
  const alphaConnection = connectionFor(s, "alpha"), betaConnection = connectionFor(s, "beta");
  const alphaCloud = cloudFile(s, alpha, alphaConnection, "a-stamped");
  const alphaLegacyCloud = cloudFile(s, undefined, alphaConnection, "a-legacy");
  const betaLegacyCloud = cloudFile(s, undefined, betaConnection, "b-legacy");
  await switchToTurso(s, ["alpha", "gamma"]);
  const snapshot = () => JSON.stringify({ beta: tenantRows(s, "beta"), gamma: tenantRows(s, "gamma"), orphan: s.store.rows("files").find(f => f._id === orphan._id),
    betaTurso: tursoDump(s, "beta"), gammaTurso: tursoDump(s, "gamma"), registries: [s.registry("beta"), s.registry("gamma")],
    drives: s.store.rows("drives").filter(d => d.tenantId !== alpha) });
  const before = snapshot();

  // Given other workspaces' ids, purgeDeleteRows deletes nothing, even past the gate with a valid lease.
  const purge = s.m("filesStorePurge"), fs = s.m("filesStore");
  const started = await purge.startPurge.handler(s.ctx, purgeArgs(s));
  const claim = await fs.claimRunLease.handler(s.ctx, { runId: started.runId });
  await s.store.db.patch(started.runId, { position: { ...s.store.raw(started.runId).position, gateAt: Date.now() } });
  const del = (segment, ids, lease = claim.lease) => purge.purgeDeleteRows.handler(s.ctx, { runId: started.runId, lease, tenantId: alpha, segment, ids });
  assert.match((await del("files", [s.catalog.alpha.files[0]._id])).reason, /purge gate is no longer current/, "the registry must name this run's gate");
  await s.store.db.patch(s.registry("alpha")._id, { convexPurge: { runId: started.runId, startedAt: Date.now() } });
  const others = [...s.catalog.beta.files, ...s.catalog.gamma.files].map(f => f._id);
  assert.deepEqual(await del("files", others), { ok: true, lostLease: false, reason: null, deleted: 0, skipped: 8 });
  assert.equal((await del("legacyFiles", [betaLegacy._id, orphan._id, s.catalog.alpha.files[0]._id])).deleted, 0, "stamped rows are not legacy rows");
  assert.equal((await del("files", [alphaLegacy._id])).deleted, 0, "legacy rows are not stamped rows");
  assert.equal((await del("legacyCloud", [betaLegacyCloud._id, alphaCloud._id])).deleted, 0);
  assert.equal((await del("files", [s.catalog.alpha.files[0]._id], "wrong-lease")).ok, false);
  await fs.cancelRun.handler(s.ctx, { runId: started.runId });
  await s.store.db.patch(s.registry("alpha")._id, { convexPurge: undefined });
  assert.equal(snapshot(), before);

  const { status } = await runPurge(s);
  assert.equal(status.status, "completed", status.error);
  assert.equal(status.report.status, "purged");
  assert.deepEqual(["files", "legacyFiles", "cloud", "legacyCloud"].map(segment => status.totals[segment].deleted), [4, 1, 1, 1]);
  assert.deepEqual(await fs.tenantFileCounts.handler(s.ctx, { tenantId: alpha }), { hasFiles: false, hasCloudFiles: false });
  assert.equal(s.store.raw(alphaLegacy._id), undefined);
  assert.equal(s.store.raw(alphaLegacyCloud._id), undefined);
  assert.equal(snapshot(), before, "beta (dual), gamma (Turso), their legacy rows and the orphan are untouched");
  assert.ok(s.store.raw(betaLegacy._id) && s.store.raw(orphan._id) && s.store.raw(betaLegacyCloud._id));
  const marker = s.registry("alpha").convexPurge;
  assert.deepEqual([marker.runId, typeof marker.startedAt, typeof marker.completedAt], [status.runId, "number", "number"]);
  assert.equal(typeof s.store.raw(s.catalog.alpha.drive._id).tursoCatalogAt, "number", "the gate marks drives that had their own rows");
  assert.equal(s.store.raw(s.catalog.gamma.drive._id).tursoCatalogAt, undefined);
  const audits = s.store.rows("auditLogs").filter(e => e.action.startsWith("files_store_purge"));
  // The cancelled run above and the real run each logged their start.
  assert.deepEqual(audits.map(e => [e.action, e.tenantId]), [["files_store_purge_start", alpha], ["files_store_purge_start", alpha], ["files_store_purge", alpha]]);
  assert.match(audits[2].message, /Deleted 7 old Convex file row\(s\)/);
});

test("a Turso failure mid-delete fails the run; resume finishes with the full count; a re-run finds nothing and completes", async t => {
  const s = setup({ env: PURGE_ENV, filesPerDrive: 520 });
  t.after(s.done);
  await switchToTurso(s);
  const alpha = s.tenantId("alpha");
  let selects = 0;
  // Check: 2 pages (500 + 20), one lookup each. Delete: page 1 passes, page 2's lookup fails.
  s.turso.fault((url, init) => url.pathname === "/v2/pipeline" && init.body.includes("SELECT id, drive_id, path FROM files WHERE id IN") && ++selects === 4,
    () => { throw new Error("connection reset"); });
  const { runId, status } = await runPurge(s);
  assert.equal(status.status, "failed");
  assert.match(status.error, /connection reset/);
  assert.equal(status.totals.files.deleted, 500);
  assert.equal(s.store.rows("files").filter(f => f.tenantId === alpha).length, 20);
  const partial = s.registry("alpha");
  assert.deepEqual([partial.primary, typeof partial.convexPurge.startedAt, partial.convexPurge.completedAt], ["turso", "number", undefined],
    "a failed run leaves the workspace on Turso, partly purged");
  assert.deepEqual(await s.m("filesStore").resumeRun.handler(s.ctx, { runId }), { resumed: true });
  await s.drain({ only: ["filesStoreJobs.purge"] });
  const done = await s.m("filesStore").runStatus.handler(s.ctx, { runId });
  assert.equal(done.status, "completed", done.error);
  assert.deepEqual([done.report.status, done.totals.files.deleted, done.totals.files.checked], ["purged", 520, 520]);
  assert.equal(s.store.rows("files").filter(f => f.tenantId === alpha).length, 0);
  const again = await runPurge(s);
  assert.equal(again.status.status, "completed", again.status.error);
  assert.equal(again.status.report.status, "purged");
  assert.deepEqual(["files", "legacyFiles", "cloud", "legacyCloud"].map(segment => [again.status.totals[segment].checked, again.status.totals[segment].deleted]),
    [[0, 0], [0, 0], [0, 0], [0, 0]]);
  assert.equal(s.registry("alpha").convexPurge.runId, again.runId);
});

// ---- After the purge nothing anyone sees changes -----------------------------

async function runAllAnalysis(s) {
  for (let i = 0; i < 2000; i++) {
    const index = s.scheduled.findIndex(call => ["scans.runManualAnalysis", "analysisRunner.advance", "analysisSql.step", "analysisWorkspace.discardWorkspace"].includes(call.name));
    if (index < 0) return;
    const [call] = s.scheduled.splice(index, 1);
    const [moduleName, exportName] = call.name.split(".");
    await s.m(moduleName)[exportName].handler(s.ctx, call.args);
  }
  throw new Error("analysis did not settle");
}

const groups = list => list.map(c => ({ type: c.type, hashKey: c.hashKey, status: c.status, fileCount: c.fileCount, fileIds: [...c.fileIds].sort() }))
  .sort((a, b) => a.hashKey < b.hashKey ? -1 : 1);

test("after the purge, file lists, Duplicate Center, recommendations, drive registration, cleanup, agent uploads and SQL analysis behave as before", async t => {
  const s = setup({ env: PURGE_ENV });
  t.after(s.done);
  s.ctx.db.system = { get: async () => ({ state: { kind: "inProgress" }, name: "scheduled" }) };
  const { tenant, machine, drive } = s.catalog.alpha;
  const tenantId = tenant._id;
  const file = (path, patch = {}) => s.store.add("files", { tenantId, driveId: drive._id, machineId: machine._id, source: "local", path: `D:/alpha/${path}`,
    name: path.split("/").pop(), extension: "mov", sizeBytes: 5_000_000, createdAtFile: 1, modifiedAtFile: 2, lastSeenAt: 3, observationRevision: 1,
    classification: "UNKNOWN", riskLevel: "green", storageTier: "hot", isGenerated: false, isRaw: false, isFinal: false, isProjectFile: false, ...patch });
  file("dup/keep.mov", { quickHash: "dq", fullHash: HASH });
  const extra = file("dup/extra.mov", { quickHash: "dq", fullHash: HASH });
  file("cache/a.cfa", { classification: "CACHE", sizeBytes: 3_000_000 });
  file("cache/b.cfa", { classification: "CACHE", sizeBytes: 1_000_000 });
  cloudFile(s, tenantId, connectionFor(s, "alpha"), "p1");
  await switchToTurso(s);
  await runAllAnalysis(s); // the switch queued an analysis
  const state = () => s.store.rows("analysisState").find(row => row.tenantId === tenantId);
  assert.equal(state().analysisStatus, "completed", state().analysisError);
  signIn(s, "alpha", "admin");
  const read = s.m("filesRead");
  const register = async () => {
    const result = await s.m("drives").register.handler(s.ctx, { label: drive.label, volumeId: drive.volumeId, machineId: machine._id, ownerId: "o",
      capacityBytes: 1, freeBytes: 1, usedBytes: 1, mountPath: drive.mountPath, tier: "hot", tenantId });
    return { driveId: result.driveId, isNew: result.isNew, hasCatalog: result.hasCatalog, mountPath: result.mountPath };
  };
  const snapshot = async () => {
    const list = await read.list.handler(s.ctx, { limit: 500 });
    const duplicates = await s.m("duplicates").list.handler(s.ctx, {});
    return {
      list, preview: await read.preview.handler(s.ctx, { fileIds: list.map(f => f._id) }), cloud: await read.cloudFiles.handler(s.ctx, {}),
      duplicates, cluster: await s.m("duplicates").getCluster.handler(s.ctx, { clusterId: duplicates[0]?._id ?? "none" }),
      recommendations: await s.m("recommendations").list.handler(s.ctx, {}), register: await register(),
    };
  };
  const before = await snapshot();
  assert.deepEqual([before.list.length, before.cloud.length, before.duplicates.length, before.register.hasCatalog, before.register.isNew], [7, 1, 1, true, false]);
  assert.ok(before.cluster && before.recommendations.length >= 1, "the fixture has a group and a recommendation");

  const { status } = await runPurge(s);
  assert.equal(status.report.status, "purged", JSON.stringify(status));
  assert.deepEqual(await s.m("filesStore").tenantFileCounts.handler(s.ctx, { tenantId }), { hasFiles: false, hasCloudFiles: false });
  assert.deepEqual(await snapshot(), before);

  // Cleanup: quarantine a copy that existed before the switch, then restore it.
  const clusterId = before.duplicates[0]._id;
  await s.m("cleanupActions").queueQuarantine.handler(s.ctx, { fileIds: [extra._id], clusterId });
  const job = s.store.rows("cleanupJobs").at(-1);
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: job._id, status: "running", claimToken: CLAIM, keepCopyProtocol: 1 });
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: job._id, status: "completed", claimToken: CLAIM, keepCopyProtocol: 1, result: {},
    quarantineFiles: [{ fileId: extra._id, originalPath: "D:/alpha/dup/extra.mov", quarantinePath: "D:/q/extra.mov", sizeBytes: 5_000_000 }] });
  await s.drain({ only: ["catalogOutbox.drain"] });
  const item = s.store.rows("quarantineItems").at(-1);
  assert.deepEqual([item.fileId, item.status], [extra._id, "quarantined"]);
  const tursoRow = () => s.turso.query(s.dbName("alpha"), "SELECT deleted_at FROM files WHERE id = ?", extra._id)[0];
  assert.equal(typeof tursoRow().deleted_at, "number");
  const restore = await s.m("cleanup").requestRestore.handler(s.ctx, { quarantineId: item._id });
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: restore.jobId, status: "running", claimToken: CLAIM, keepCopyProtocol: 1 });
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: restore.jobId, status: "completed", claimToken: CLAIM, keepCopyProtocol: 1, result: { restoredQuarantineIds: [item._id] } });
  await s.drain({ only: ["catalogOutbox.drain"] });
  assert.equal(s.store.rows("quarantineItems").at(-1).status, "restored");
  assert.equal(tursoRow().deleted_at, null);

  // An agent upload.
  const sessionId = openSession(s);
  const up = await agent(s, "uploadBatch", "alpha", { scanSessionId: sessionId, driveId: drive._id, catalogReceiptProtocol: 1, files: [media(7)] });
  assert.deepEqual([up.status, up.body.newFiles, up.body.receipts.length], [200, 1, 1]);
  // A SQL analysis.
  await s.m("scans").requestCatalogEngineAnalysis(s.ctx, tenantId);
  await runAllAnalysis(s);
  assert.equal(state().analysisStatus, "completed", state().analysisError);
  assert.deepEqual(groups(await s.m("duplicates").list.handler(s.ctx, {})), groups(before.duplicates));
  assert.equal((await s.m("recommendations").list.handler(s.ctx, {})).length, before.recommendations.length);
  assert.equal(s.store.rows("files").filter(f => f.tenantId === tenantId).length, 0, "nothing wrote a Convex file row");
});

test("a row removed from Turso between the check and the delete fails the run before that page is deleted", async t => {
  const s = setup({ env: PURGE_ENV });
  t.after(s.done);
  await switchToTurso(s);
  const alpha = s.tenantId("alpha");
  const victim = s.catalog.alpha.files[2];
  let selects = 0;
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    // The second id lookup is the delete phase's re-check of the only page.
    if (String(input).endsWith("/v2/pipeline") && String(init.body).includes("SELECT id, drive_id, path FROM files WHERE id IN") && ++selects === 2)
      s.turso.run(s.dbName("alpha"), "DELETE FROM files WHERE id = ?", victim._id);
    return await fakeFetch(input, init);
  };
  let status;
  try { ({ status } = await runPurge(s)); } finally { globalThis.fetch = fakeFetch; }
  assert.equal(status.status, "failed");
  assert.match(status.error, new RegExp(`1 row\\(s\\) changed in Turso since the check \\(first: ${victim._id}\\); nothing on this page was deleted`));
  assert.equal(s.store.rows("files").filter(f => f.tenantId === alpha).length, 4, "nothing on that page was deleted");
  assert.equal(status.totals.files.deleted, 0);
  assert.equal(typeof s.registry("alpha").convexPurge.startedAt, "number", "the gate had passed");
});

test("a failed purge resumed after its workspace was reversed (and switched again) deletes nothing: its gate is no longer current", async t => {
  const s = setup({ env: PURGE_ENV });
  t.after(s.done);
  await switchToTurso(s);
  const alpha = s.tenantId("alpha");
  const victim = s.catalog.alpha.files[0];
  let selects = 0;
  s.turso.fault((url, init) => url.pathname === "/v2/pipeline" && init.body.includes("SELECT id, drive_id, path FROM files WHERE id IN") && ++selects === 2,
    () => { throw new Error("connection reset"); });
  const { runId, status } = await runPurge(s);
  assert.deepEqual([status.status, status.totals.files.deleted], ["failed", 0]);
  // Reverse to dual, copy and verify again, switch again.
  const reverse = await s.m("filesStore").startReverse.handler(s.ctx, { tenantId: alpha, confirm: s.confirm("alpha"), dryRun: false });
  const reverseRun = s.store.rows("filesStoreRuns").find(row => row._id === reverse.runId);
  await s.store.db.patch(reverse.runId, { position: { ...reverseRun.position, graceUntil: Date.now() - 1 } });
  await s.drain({ only: ["filesStoreJobs.reverse"] });
  assert.equal(s.registry("alpha").convexPurge, undefined, "the reverse run cleared the purge marker");
  await s.prepare();
  assert.equal((await s.cutover()).ok, true);
  await s.drain({ only: ["filesStoreActions.rotateTenantCredentials"] });
  const before = JSON.stringify(s.store.rows("files"));
  assert.deepEqual(await s.m("filesStore").resumeRun.handler(s.ctx, { runId }), { resumed: true });
  await s.drain({ only: ["filesStoreJobs.purge"] });
  const resumed = await s.m("filesStore").runStatus.handler(s.ctx, { runId });
  assert.equal(resumed.status, "failed");
  assert.match(resumed.error, /purge gate is no longer current/);
  assert.equal(JSON.stringify(s.store.rows("files")), before, "nothing was deleted");
  assert.ok(s.store.raw(victim._id));
});

// ---- Token resets: the record and purge check 7 ------------------------------

const isRotate = url => url.origin === "https://api.turso.tech" && url.pathname.endsWith("/auth/rotate");

test("each token reset records its start (taken before the Turso call), result, attempt and sanitized error; the last success is kept separately; status shows both", async t => {
  const s = setup({ env: PURGE_ENV });
  t.after(s.done);
  await s.prepare();
  const alpha = s.tenantId("alpha");
  const actions = s.m("filesStoreActions"), fs = s.m("filesStore");
  // The fake Turso answers the rotation 40 ms after it receives it.
  const rotateCalls = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    if (isRotate(new URL(String(input)))) { rotateCalls.push(Date.now()); await new Promise(resolve => setTimeout(resolve, 40)); }
    return await inner(input, init);
  };
  const ok = await actions.rotateTenantCredentials.handler(s.ctx, { tenantId: alpha });
  assert.deepEqual([ok.status, ok.attempt], ["rotated", 0]);
  let row = s.registry("alpha");
  const success = row.lastRotationSuccess;
  assert.deepEqual(row.lastRotation, { ...success, status: "rotated" });
  assert.equal(rotateCalls.length, 1);
  assert.ok(success.startedAt <= rotateCalls[0], "startedAt is taken before the Turso call");
  assert.ok(success.finishedAt >= rotateCalls[0] + 40, "finishedAt is taken after Turso answered");
  assert.equal(ok.startedAt, success.startedAt);

  // A failure is recorded with its sanitized text and a retry; the success stays.
  s.turso.fault(isRotate, () => { throw new Error(`upstream reset ${TURSO_ENV.TURSO_API_TOKEN}`); });
  const failed = await actions.rotateTenantCredentials.handler(s.ctx, { tenantId: alpha, attempt: 1 });
  assert.deepEqual([failed.status, failed.attempt, failed.retryScheduled], ["failed", 1, true]);
  row = s.registry("alpha");
  assert.deepEqual([row.lastRotation.status, row.lastRotation.attempt], ["failed", 1]);
  assert.ok(row.lastRotation.startedAt >= success.startedAt && row.lastRotation.finishedAt >= row.lastRotation.startedAt);
  assert.match(row.lastRotation.error, /^PlatformError: Turso Platform API .+ failed to connect\.$/);
  assert.equal(row.lastRotation.error.includes(TURSO_ENV.TURSO_API_TOKEN), false, "no API token in the record");
  assert.equal(failed.error, row.lastRotation.error);
  assert.deepEqual(row.lastRotationSuccess, success, "the last success is kept separately");
  assert.ok(s.scheduled.some(call => call.name === "filesStoreActions.rotateTenantCredentials" && call.args.attempt === 2));
  const lastFailure = row.lastRotation;

  // The last retry schedules nothing more.
  s.turso.fault(isRotate, () => { throw new Error("still down"); });
  const scheduledBefore = s.scheduled.length;
  assert.equal((await actions.rotateTenantCredentials.handler(s.ctx, { tenantId: alpha, attempt: 3 })).retryScheduled, false);
  assert.equal(s.scheduled.length, scheduledBefore);
  await s.store.db.patch(s.registry("alpha")._id, { lastRotation: lastFailure });

  // An older attempt that finishes late replaces neither record; another database's name records nothing.
  const record = args => fs.recordRotation.handler(s.ctx, { tenantId: alpha, dbName: s.dbName("alpha"), finishedAt: Date.now(), attempt: 0, ...args });
  assert.deepEqual(await record({ startedAt: success.startedAt - 1000 }), { recorded: true });
  assert.deepEqual(await record({ startedAt: success.startedAt - 1000, error: "late failure" }), { recorded: true });
  assert.deepEqual([s.registry("alpha").lastRotation, s.registry("alpha").lastRotationSuccess], [lastFailure, success]);
  assert.deepEqual(await record({ dbName: s.dbName("beta"), startedAt: Date.now() + 1000 }), { recorded: false });
  assert.deepEqual([s.registry("alpha").lastRotation, s.registry("alpha").lastRotationSuccess], [lastFailure, success]);

  // files-store-run.mjs status prints filesStore:status: both records per database.
  const entry = (await fs.status.handler(s.ctx, {})).databases.find(db => db.tenantId === alpha);
  assert.deepEqual([entry.lastRotation, entry.lastRotationSuccess], [lastFailure, success]);
  assert.deepEqual((await fs.status.handler(s.ctx, {})).databases.find(db => db.tenantId === s.tenantId("beta")).lastRotation, null);

  // Without Turso configured, or without a database, nothing reaches Turso and nothing is recorded.
  const calls = rotateCalls.length;
  const unconfigured = withEnv({ TURSO_API_TOKEN: undefined });
  try { assert.deepEqual(await actions.rotateTenantCredentials.handler(s.ctx, { tenantId: alpha }), { status: "not_configured" }); } finally { unconfigured(); }
  assert.deepEqual(await actions.rotateTenantCredentials.handler(s.ctx, { tenantId: "no-such-workspace" }), { status: "no_database" });
  assert.equal(rotateCalls.length, calls);
  assert.deepEqual(s.registry("alpha").lastRotation, lastFailure);
});

test("purge check 7: refuses with no recorded reset, with only failed resets, and with a success that started before the switch; a success after the switch passes; the gate re-checks it", async t => {
  const s = setup({ env: PURGE_ENV });
  t.after(s.done);
  await s.prepare();
  assert.equal((await s.cutover()).ok, true); // its reset is scheduled but has not run
  const alpha = s.tenantId("alpha");
  const purge = s.m("filesStorePurge");
  const failures = (stage = "start") => purge.purgeFailures(s.ctx, alpha, { stage, confirm: s.confirm("alpha"), dryRun: false });
  // No reset recorded (as for a workspace switched before resets were recorded).
  assert.deepEqual(numbers({ failures: await failures() }), ["7"]);
  assert.deepEqual(numbers({ failures: await failures("gate") }), ["7"]);
  assert.match((await failures())[0], /^7: no database token reset that started after the switch has succeeded; run files-store-run\.mjs rotate\.$/);
  assert.deepEqual(numbers(await purge.startPurge.handler(s.ctx, purgeArgs(s))), ["7"]);
  assert.deepEqual(numbers(await purge.startPurge.handler(s.ctx, purgeArgs(s, "alpha", { dryRun: true }))), ["7"]);
  // Only failed resets: the switch's attempt and its 3 retries.
  s.turso.fault(isRotate, () => s.turso.response(503, { error: "unavailable" }), { once: false });
  const attempts = await s.drain({ only: ["filesStoreActions.rotateTenantCredentials"] });
  assert.deepEqual(attempts.map(run => [run.result.status, run.result.attempt]), [["failed", 0], ["failed", 1], ["failed", 2], ["failed", 3]]);
  const refused = await failures();
  assert.deepEqual(numbers({ failures: refused }), ["7"]);
  assert.match(refused[0], /\(the last attempt failed\)/);
  assert.equal(s.registry("alpha").lastRotationSuccess, undefined);
  // A success that started before the switch does not count.
  s.turso.clearFaults();
  assert.equal((await s.m("filesStoreActions").rotateTenantCredentials.handler(s.ctx, { tenantId: alpha })).status, "rotated");
  const row = s.registry("alpha");
  const success = row.lastRotationSuccess;
  assert.ok(success.startedAt >= row.cutoverAt);
  const startingAt = startedAt => s.store.db.patch(row._id, { lastRotationSuccess: { ...success, startedAt } });
  await startingAt(row.cutoverAt - 1);
  assert.deepEqual(numbers({ failures: await failures() }), ["7"]);
  assert.deepEqual(numbers({ failures: await failures("gate") }), ["7"]);
  // A success that started at (or after) the switch passes, at the start and at the gate.
  await startingAt(row.cutoverAt);
  assert.deepEqual([await failures(), await failures("gate")], [[], []]);
  // The gate re-checks it: a real purge whose reset stops counting before the gate fails there and deletes nothing.
  const before = JSON.stringify([s.store.rows("files"), s.store.rows("cloudFiles")]);
  const started = await purge.startPurge.handler(s.ctx, purgeArgs(s));
  assert.equal(started.ok, true, JSON.stringify(started));
  await startingAt(row.cutoverAt - 1);
  await s.drain({ only: ["filesStoreJobs.purge"] });
  const status = await s.m("filesStore").runStatus.handler(s.ctx, { runId: started.runId });
  assert.equal(status.status, "failed");
  assert.match(status.error, /The purge gate refused: 7: /);
  assert.equal(JSON.stringify([s.store.rows("files"), s.store.rows("cloudFiles")]), before, "nothing was deleted");
  assert.equal(s.registry("alpha").convexPurge, undefined);
  // A newer success (the manual rotate) lets a new purge through.
  assert.equal((await s.m("filesStoreActions").rotateTenantCredentials.handler(s.ctx, { tenantId: alpha })).status, "rotated");
  const { status: purged } = await runPurge(s);
  assert.equal(purged.report.status, "purged", JSON.stringify(purged.report));
});
