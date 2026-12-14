import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { agent, agentArgs, jobRoute, media, openSession, setup, signIn } from "./lib/turso-fixture.mjs";

// Cleanup in "turso" mode (PR B, D4 to D6): approvals read file rows from
// Turso through actions, agent polls and job reports carry a Turso snapshot,
// finished quarantines/restores/drive removals/cloud uploads reach Turso
// through the outbox, and Convex file rows never change after the switch.
const HASH = "a".repeat(64);
const CLAIM = "claim-token-0123456789-abcdef";

async function tursoWorkspace(t, { switchToTurso = true } = {}) {
  const s = setup();
  t.after(s.done);
  const { tenant, machine, drive } = s.catalog.alpha;
  const dup = name => s.store.add("files", { tenantId: tenant._id, driveId: drive._id, machineId: machine._id, source: "local", path: `D:/alpha/dup/${name}.mov`,
    name: `${name}.mov`, extension: "mov", sizeBytes: 5_000_000, createdAtFile: 1, modifiedAtFile: 2, lastSeenAt: 3, observationRevision: 1,
    quickHash: "dq", fullHash: HASH, classification: "UNKNOWN", riskLevel: "green", storageTier: "hot",
    isGenerated: false, isRaw: false, isFinal: false, isProjectFile: false });
  const keep = dup("keep"), extra = dup("extra");
  const cluster = s.store.add("duplicateClusters", { tenantId: tenant._id, hashKey: HASH, type: "exact", fileIds: [keep._id, extra._id], fileCount: 2,
    totalBytes: 10_000_000, wastedBytes: 5_000_000, recommendedKeepFileId: keep._id, projectIds: [], status: "open", createdAt: 1, updatedAt: 1 });
  await s.prepare();
  if (switchToTurso) {
    assert.equal((await s.cutover()).ok, true);
    // The switch queued an analysis; let it look finished so cleanup is not fenced.
    const state = s.store.rows("analysisState").find(row => row.tenantId === tenant._id);
    await s.store.db.patch(state._id, { scheduled: false, analysisFunctionId: undefined, resultBuildRunId: undefined });
  }
  s.scheduled.length = 0;
  const turso = sql => s.turso.query(s.dbName("alpha"), sql);
  const row = id => turso(`SELECT deleted_at, observation_revision FROM files WHERE id = '${id}'`)[0];
  const convexFiles = () => JSON.stringify(s.store.rows("files"));
  const drainOutbox = () => s.drain({ only: ["catalogOutbox.drain"] });
  const outbox = () => s.store.rows("catalogOutbox").filter(entry => entry.tenantId === tenant._id);
  return { s, keep, extra, cluster, turso, row, convexFiles, drainOutbox, outbox };
}

test("approve -> agent quarantine -> outbox -> restore -> purge, without touching Convex file rows", async t => {
  const w = await tursoWorkspace(t);
  const { s, keep, extra, cluster } = w;
  const member = signIn(s, "alpha", "admin");
  const frozenConvex = w.convexFiles();
  const actions = s.m("cleanupActions");

  // The old public mutation refuses; old browser tabs must refresh.
  await assert.rejects(s.m("cleanup").queueQuarantine.handler(s.ctx, { fileIds: [extra._id], clusterId: cluster._id }), /Refresh the page/);
  assert.deepEqual(await s.m("cleanup").previewFiles.handler(s.ctx, { fileIds: [extra._id] }), [], "old tabs get no stale rows");

  const queued = await actions.queueQuarantine.handler(s.ctx, { fileIds: [extra._id], clusterId: cluster._id });
  assert.equal(queued.queued, 1);
  const [job] = s.store.rows("cleanupJobs");
  assert.deepEqual([job.action, job.status, job.affectedFileIds], ["quarantine", "approved", [extra._id]]);
  assert.equal(job.result.keepCopyProofs[0].keepFileId, keep._id, "the keep copy was read from Turso");
  assert.equal(s.store.rows("duplicateClusters")[0].status, "queued");
  assert.equal(w.convexFiles(), frozenConvex, "no file row is patched (the active job is the reservation)");
  // The active job reserves the file: a second approval refuses.
  await assert.rejects(actions.queueQuarantine.handler(s.ctx, { fileIds: [extra._id] }), /already queued/);

  // Agent: poll (needs the job's files), claim, complete.
  const poll = await jobRoute(s, "pollPendingJobs", "alpha", { leaseProtocol: 1, keepCopyProtocol: 1 });
  assert.deepEqual(poll.neededFiles, [extra._id]);
  assert.equal(poll.result.length, 1);
  assert.equal(poll.result[0].files[0]._id, extra._id);
  assert.equal(poll.result[0].files[0].tenantId, member.tenantId);
  const fetched = await jobRoute(s, "getJob", "alpha", { jobId: job._id, keepCopyProtocol: 1 });
  assert.equal(fetched.result.files[0].path, "D:/alpha/dup/extra.mov");
  const claim = await jobRoute(s, "updateJobStatus", "alpha", { jobId: job._id, status: "running", claimToken: CLAIM, keepCopyProtocol: 1 });
  assert.equal(claim.result.claimed, true, JSON.stringify(claim.result));
  const heartbeat = await jobRoute(s, "updateJobStatus", "alpha", { jobId: job._id, status: "running", claimToken: CLAIM, keepCopyProtocol: 1 });
  assert.deepEqual([heartbeat.result.claimed, heartbeat.neededFiles], [true, null], "a heartbeat reads no file rows");
  const done = await jobRoute(s, "updateJobStatus", "alpha", { jobId: job._id, status: "completed", claimToken: CLAIM, keepCopyProtocol: 1,
    result: {}, quarantineFiles: [{ fileId: extra._id, originalPath: "D:/alpha/dup/extra.mov", quarantinePath: "D:/q/extra.mov", sizeBytes: 5_000_000 }] });
  assert.equal(done.result.claimed, true);
  const [item] = s.store.rows("quarantineItems");
  assert.deepEqual([item.fileId, item.status, item.machineId], [extra._id, "quarantined", s.catalog.alpha.machine._id]);
  assert.deepEqual(s.store.rows("duplicateClusters")[0].fileIds, [keep._id], "the copy left the group");
  assert.equal(w.outbox().length, 1);
  assert.equal(w.row(extra._id).deleted_at, null, "Turso changes only when the outbox applies");

  // While the change is pending, approval refuses.
  await assert.rejects(actions.queueQuarantine.handler(s.ctx, { fileIds: [keep._id] }), /still being saved/);
  const generation = () => w.turso("SELECT generation FROM catalog_state")[0].generation;
  const g0 = generation();
  await w.drainOutbox();
  assert.equal(w.outbox().length, 0);
  assert.equal(typeof w.row(extra._id).deleted_at, "number");
  assert.equal(w.row(extra._id).observation_revision, 1, "a quarantine does not bump the revision");
  assert.equal(generation(), g0 + 1);
  assert.ok(s.store.rows("catalogVersions")[0].version >= 1);

  // Restore: request, agent completes, the outbox brings the row back.
  const restore = await s.m("cleanup").requestRestore.handler(s.ctx, { quarantineId: item._id });
  const restoreClaim = await jobRoute(s, "updateJobStatus", "alpha", { jobId: restore.jobId, status: "running", claimToken: CLAIM, keepCopyProtocol: 1 });
  assert.equal(restoreClaim.result.claimed, true);
  const restored = await jobRoute(s, "updateJobStatus", "alpha", { jobId: restore.jobId, status: "completed", claimToken: CLAIM, keepCopyProtocol: 1,
    result: { restoredQuarantineIds: [item._id] } });
  assert.deepEqual(restored.neededFiles, [extra._id]);
  assert.equal(s.store.rows("quarantineItems")[0].status, "restored");
  assert.deepEqual(s.store.rows("duplicateClusters")[0].fileIds, [keep._id, extra._id], "the restored copy rejoins its group");
  assert.ok(s.scheduled.some(call => call.name === "scans.runManualAnalysis"), "the restore queues an analysis");
  await w.drainOutbox();
  assert.deepEqual([w.row(extra._id).deleted_at, w.row(extra._id).observation_revision], [null, 2]);

  // Quarantine again, then an admin purges; purge reads no file rows.
  await actions.queueQuarantine.handler(s.ctx, { fileIds: [extra._id] });
  const second = s.store.rows("cleanupJobs").filter(row => row.action === "quarantine").at(-1);
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: second._id, status: "running", claimToken: CLAIM, keepCopyProtocol: 1 });
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: second._id, status: "completed", claimToken: CLAIM, keepCopyProtocol: 1, result: {},
    quarantineFiles: [{ fileId: extra._id, originalPath: "D:/alpha/dup/extra.mov", quarantinePath: "D:/q/extra2.mov", sizeBytes: 5_000_000 }] });
  await w.drainOutbox();
  const quarantined = s.store.rows("quarantineItems").find(row => row.status === "quarantined");
  const purge = await s.m("cleanup").purgeItem.handler(s.ctx, { quarantineId: quarantined._id, requestedBy: member.email });
  const purgeJob = await jobRoute(s, "getJob", "alpha", { jobId: purge.jobId, keepCopyProtocol: 1 });
  assert.equal(purgeJob.neededFiles, null, "a purge job needs no file rows");
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: purge.jobId, status: "running", claimToken: CLAIM, keepCopyProtocol: 1 });
  await jobRoute(s, "updateJobStatus", "alpha", { jobId: purge.jobId, status: "completed", claimToken: CLAIM, keepCopyProtocol: 1,
    result: { purgedItemIds: [quarantined._id] } });
  assert.equal(s.store.rows("quarantineItems").find(row => row._id === quarantined._id).status, "permanently_deleted");
  assert.equal(w.convexFiles(), frozenConvex, "Convex file rows never changed");
});

test("drive removal and cloud uploads go through the outbox; failures back off, then get stuck and block later changes", async t => {
  const w = await tursoWorkspace(t);
  const { s } = w;
  signIn(s, "alpha", "admin");
  const frozenConvex = w.convexFiles();
  const connection = s.store.add("cloudConnections", { tenantId: s.tenantId("alpha"), provider: "google_drive", accountEmail: "c@driveos.test",
    status: "connected", quotaBytesTotal: 1, quotaBytesUsed: 0, lastSyncAt: 0, createdAt: 1 });
  const cloudFile = n => ({ providerFileId: `p${n}`, name: `c${n}.mov`, path: `/c${n}.mov`, parentId: "root", sizeBytes: n, mimeType: "video/mp4", modifiedTime: 1.5, classification: "RAW" });
  await s.m("cloud").uploadCloudFileBatch.handler(s.ctx, { connectionId: connection._id, files: [cloudFile(1), cloudFile(2)] });
  assert.equal(s.store.rows("cloudFiles").length, 0, "no Convex cloud rows are written");
  await w.drainOutbox();
  assert.deepEqual(w.turso("SELECT provider_file_id, cloud_connection_id FROM cloud_files ORDER BY provider_file_id").map(r => ({ ...r })),
    [{ provider_file_id: "p1", cloud_connection_id: connection._id }, { provider_file_id: "p2", cloud_connection_id: connection._id }]);

  // Drive removal: Turso rows go in pages; Convex rows stay frozen.
  const driveId = s.catalog.alpha.drive._id;
  assert.ok(w.turso(`SELECT COUNT(*) AS n FROM files WHERE drive_id = '${driveId}'`)[0].n > 0);
  await s.m("drives").remove.handler(s.ctx, { driveId });
  assert.equal(s.scheduled.some(call => call.name === "drives.purgeDriveFiles"), false);
  await w.drainOutbox();
  assert.equal(w.turso(`SELECT COUNT(*) AS n FROM files WHERE drive_id = '${driveId}'`)[0].n, 0);
  assert.equal(w.convexFiles(), frozenConvex);

  // A failing Turso write backs off; after 10 attempts it is stuck, audited, and blocks the next change.
  s.turso.fault(url => url.pathname === "/v2/pipeline", () => s.turso.response(500, "down"), { once: false });
  await s.m("cloud").uploadCloudFileBatch.handler(s.ctx, { connectionId: connection._id, files: [cloudFile(3)] });
  await s.m("cloud").uploadCloudFileBatch.handler(s.ctx, { connectionId: connection._id, files: [cloudFile(4)] });
  for (let i = 0; i < 12; i++) {
    const entry = w.outbox()[0];
    if (entry.stuckAt) break;
    if (entry.nextAttemptAt) await s.store.db.patch(entry._id, { nextAttemptAt: Date.now() - 1 });
    await s.m("catalogOutbox").drain.handler(s.ctx, { tenantId: s.tenantId("alpha") });
  }
  const [stuck, waiting] = w.outbox();
  assert.equal(stuck.attempts, 10);
  assert.equal(typeof stuck.stuckAt, "number");
  assert.match(stuck.lastError, /HTTP 500/);
  assert.equal(waiting.attempts, 0, "the next change waits behind the stuck one");
  assert.ok(s.store.rows("auditLogs").some(entry => entry.action === "files_store_outbox_stuck"));
  const status = await s.m("filesStore").status.handler(s.ctx, {});
  assert.deepEqual(status.outbox.find(entry => entry.tenantId === s.tenantId("alpha")), { tenantId: s.tenantId("alpha"), pending: 2, more: false, stuck: 1 });
  // After the cause is fixed, the operator retries; both changes apply in order.
  s.turso.clearFaults();
  assert.equal((await s.m("catalogOutbox").retryStuck.handler(s.ctx, { tenantId: s.tenantId("alpha") })).reset, 1);
  await w.drainOutbox();
  assert.equal(w.outbox().length, 0);
  assert.deepEqual(w.turso("SELECT provider_file_id FROM cloud_files ORDER BY provider_file_id").map(r => r.provider_file_id), ["p1", "p2", "p3", "p4"]);
});

test("dashboard reads: filesRead serves Turso rows to members only, capped and rate-limited; legacy queries return []", async t => {
  const w = await tursoWorkspace(t);
  const { s, extra } = w;
  const { limits } = await import("./lib/turso-fixture.mjs");
  t.after(() => { limits.filesRead = { ok: true }; });
  signIn(s, "alpha", "viewer");
  const read = s.m("filesRead");
  const state = await read.catalogState.handler(s.ctx, {});
  assert.equal(state.mode, "turso");
  const rows = await read.list.handler(s.ctx, { limit: 200 });
  const expected = w.turso("SELECT id FROM files WHERE deleted_at IS NULL ORDER BY id").map(row => row.id);
  assert.deepEqual(rows.map(row => row._id), expected);
  assert.ok(rows.every(row => row.tenantId === s.tenantId("alpha") && !("deletedAt" in row) && row.quickHash !== null));
  assert.deepEqual((await read.list.handler(s.ctx, { driveId: s.catalog.alpha.drive._id, limit: 2 })).length, 2);
  assert.equal((await read.list.handler(s.ctx, { limit: 100_000 })).length, expected.length, "limits clamp to 500");
  assert.deepEqual(await read.list.handler(s.ctx, { driveId: s.catalog.beta.drive._id }), [], "another workspace's drive returns nothing");
  const preview = await read.preview.handler(s.ctx, { fileIds: [extra._id, "tmissing0000000000000000000000000"] });
  assert.deepEqual(preview.map(file => [file._id, file.protected]), [[extra._id, false]]);
  await assert.rejects(read.preview.handler(s.ctx, { fileIds: Array.from({ length: 501 }, (_, i) => `id${i}`) }), /at most 500/);
  assert.deepEqual(await s.m("files").list.handler(s.ctx, { limit: 50 }), [], "old tabs get no stale Convex rows");
  assert.deepEqual(await s.m("cloud").listFiles.handler(s.ctx, {}), []);
  limits.filesRead = { ok: false, retryAfter: 1000 };
  await assert.rejects(read.list.handler(s.ctx, {}), /Too many file list requests/);
  limits.filesRead = { ok: true };
  // A dual workspace's member reads Convex rows through the same action.
  signIn(s, "beta", "viewer");
  const beta = await read.list.handler(s.ctx, { limit: 10 });
  assert.ok(beta.length > 0 && beta.every(row => row.tenantId === s.tenantId("beta")));
  assert.equal((await read.catalogState.handler(s.ctx, {})).mode, "dual");
});

// ---- Server-only arguments (security review of PR #86) -----------------------
// The agent routes copy the JSON body into internal calls. A fileSnapshot must
// only ever come from the route's own Turso read: an agent-made copy would
// replace the real file rows in the quarantine checks.

const FORGED_PATH = "D:/forged/elsewhere.mov";
const completion = (jobId, originalPath, extra = {}) => ({ jobId, status: "completed", claimToken: CLAIM, keepCopyProtocol: 1, result: {},
  quarantineFiles: [{ fileId: extra.fileId, originalPath, quarantinePath: "D:/q/extra.mov", sizeBytes: 5_000_000 }] });

/** A quarantine job for the extra copy, approved by an admin, plus a forged snapshot that moves that file to FORGED_PATH. */
async function queuedQuarantine(w, forgedDoc) {
  const { s, extra, cluster } = w;
  signIn(s, "alpha", "admin");
  const queue = s.m("cleanupActions").queueQuarantine;
  assert.equal((await queue.handler(s.ctx, { fileIds: [extra._id], clusterId: cluster._id })).queued, 1);
  const [job] = s.store.rows("cleanupJobs");
  return { job, forged: [{ id: extra._id, doc: { ...forgedDoc, path: FORGED_PATH } }] };
}

test("scopedAgentArgs drops server-only arguments and stamps the machine's workspace; http.ts uses it for every body", async t => {
  const s = setup();
  t.after(s.done);
  const forged = [{ id: "x", doc: null }];
  const args = agentArgs(s, "alpha", { jobId: "j", fileSnapshot: forged, filesMirrorProtocol: 2, tenantId: s.tenantId("beta"), machineId: "other" });
  assert.deepEqual(args, { jobId: "j", tenantId: s.tenantId("alpha"), machineId: s.catalog.alpha.machine._id });
  assert.deepEqual(s.m("agentArgs").scopedAgentArgs(null, { tenantId: "t" }), { tenantId: "t" });
  const http = fs.readFileSync(new URL("../convex/http.ts", import.meta.url), "utf8");
  assert.match(http, /const scoped = \(body: any, machine: any\) => scopedAgentArgs\(body, machine\);/);
  assert.doesNotMatch(http, /\.\.\.body\b/, "no route spreads the raw body into an internal call");
});

test("a fileSnapshot in the agent body is dropped on pollPendingJobs, getJob and updateJobStatus (workspace on Turso)", async t => {
  const w = await tursoWorkspace(t);
  const { s, extra, keep } = w;
  const realDoc = (await s.m("fileCatalog").tursoSnapshot(s.ctx, s.tenantId("alpha"), [extra._id]))[0].doc;
  const { job, forged } = await queuedQuarantine(w, realDoc);
  const frozenConvex = w.convexFiles();

  const poll = await jobRoute(s, "pollPendingJobs", "alpha", { leaseProtocol: 1, keepCopyProtocol: 1, fileSnapshot: forged });
  assert.deepEqual(poll.neededFiles, [extra._id], "the server still asked Turso for the rows");
  assert.equal(poll.result[0].files[0].path, "D:/alpha/dup/extra.mov");
  const fetched = await jobRoute(s, "getJob", "alpha", { jobId: job._id, keepCopyProtocol: 1, fileSnapshot: forged });
  assert.deepEqual(fetched.neededFiles, [extra._id]);
  assert.equal(fetched.result.files[0].path, "D:/alpha/dup/extra.mov");
  const claim = await jobRoute(s, "updateJobStatus", "alpha", { jobId: job._id, status: "running", claimToken: CLAIM, keepCopyProtocol: 1, fileSnapshot: forged });
  assert.deepEqual([claim.result.claimed, claim.neededFiles], [true, [extra._id]]);

  // The report names the forged path; without the forged rows it must not match.
  await assert.rejects(jobRoute(s, "updateJobStatus", "alpha", { ...completion(job._id, FORGED_PATH, { fileId: extra._id }), fileSnapshot: forged }),
    /does not match the requested file/);
  assert.equal(s.store.rows("quarantineItems").length, 0);
  assert.equal(w.outbox().length, 0, "nothing is queued for Turso");
  assert.deepEqual(s.store.rows("duplicateClusters")[0].fileIds, [keep._id, extra._id]);
  assert.equal(w.convexFiles(), frozenConvex);
  // The real report still completes.
  const done = await jobRoute(s, "updateJobStatus", "alpha", { ...completion(job._id, "D:/alpha/dup/extra.mov", { fileId: extra._id }), fileSnapshot: forged });
  assert.equal(done.result.claimed, true, JSON.stringify(done.result));
  assert.deepEqual(s.store.rows("quarantineItems").map(item => item.originalPath), ["D:/alpha/dup/extra.mov"]);
});

test("internal cleanup calls ignore a fileSnapshot for a workspace that is not on Turso", async t => {
  const w = await tursoWorkspace(t, { switchToTurso: false });
  const { s, extra, keep } = w;
  assert.equal(await s.m("filesBackend").tenantFilesMode(s.ctx, s.tenantId("alpha")), "dual");
  signIn(s, "alpha", "admin");
  assert.equal((await s.m("cleanup").queueQuarantine.handler(s.ctx, { fileIds: [extra._id], clusterId: w.cluster._id })).queued, 1);
  const [job] = s.store.rows("cleanupJobs");
  // Called directly, as if a route had passed the body through unchanged.
  const forged = [{ id: extra._id, doc: { ...s.store.raw(extra._id), path: FORGED_PATH } }];
  const cleanup = s.m("cleanup");
  const scope = { tenantId: s.tenantId("alpha"), machineId: s.catalog.alpha.machine._id };

  const polled = await cleanup.pollPendingJobs.handler(s.ctx, { ...scope, leaseProtocol: 1, keepCopyProtocol: 1, fileSnapshot: forged });
  assert.equal(polled[0].files[0].path, "D:/alpha/dup/extra.mov");
  const fetched = await cleanup.getJob.handler(s.ctx, { ...scope, jobId: job._id, keepCopyProtocol: 1, fileSnapshot: forged });
  assert.equal(fetched.files[0].path, "D:/alpha/dup/extra.mov");
  const claim = await cleanup.updateJobStatus.handler(s.ctx, { ...scope, jobId: job._id, status: "running", claimToken: CLAIM, keepCopyProtocol: 1, fileSnapshot: forged });
  assert.equal(claim.claimed, true, JSON.stringify(claim));
  await assert.rejects(cleanup.updateJobStatus.handler(s.ctx, { ...scope, ...completion(job._id, FORGED_PATH, { fileId: extra._id }), fileSnapshot: forged }),
    /does not match the requested file/);
  assert.equal(s.store.rows("quarantineItems").length, 0);

  // The real report completes on the Convex rows: the row is soft-deleted in
  // Convex and nothing goes to the Turso outbox.
  const deletedSnapshot = [{ id: extra._id, doc: { ...s.store.raw(extra._id), deletedAt: 1 } }];
  const done = await cleanup.updateJobStatus.handler(s.ctx, { ...scope, ...completion(job._id, "D:/alpha/dup/extra.mov", { fileId: extra._id }), fileSnapshot: deletedSnapshot });
  assert.equal(done.claimed, true, JSON.stringify(done));
  assert.equal(s.store.rows("quarantineItems").length, 1, "the forged 'already deleted' row was not used");
  assert.equal(typeof s.store.raw(extra._id).deletedAt, "number");
  assert.equal(s.store.raw(keep._id).deletedAt, undefined, "the keep copy is untouched");
  assert.equal(w.outbox().length, 0);
});

test("a Turso snapshot row filed under another file's id is refused", async t => {
  const w = await tursoWorkspace(t);
  const { s, extra, keep } = w;
  const snapshot = await s.m("fileCatalog").tursoSnapshot(s.ctx, s.tenantId("alpha"), [extra._id, keep._id]);
  const keepDoc = snapshot.find(entry => entry.id === keep._id).doc;
  const { job } = await queuedQuarantine(w, keepDoc);
  const scope = { tenantId: s.tenantId("alpha"), machineId: s.catalog.alpha.machine._id };
  const misfiled = [{ id: extra._id, doc: keepDoc }];
  await assert.rejects(s.m("cleanup").getJob.handler(s.ctx, { ...scope, jobId: job._id, keepCopyProtocol: 1, fileSnapshot: misfiled }),
    /does not match the requested file/);
  await assert.rejects(s.m("cleanup").pollPendingJobs.handler(s.ctx, { ...scope, leaseProtocol: 1, keepCopyProtocol: 1, fileSnapshot: misfiled }),
    /does not match the requested file/);
  const { snapshotFileSource, snapshotMissId } = s.m("fileCatalog");
  const source = snapshotFileSource({ a: { _id: "b" }, gone: null });
  await assert.rejects(source.get("a"), /does not match the requested file/);
  assert.equal(await source.get("gone"), null);
  await assert.rejects(source.get("unread"), error => snapshotMissId(error) === "unread");
});

test("filesMirrorProtocol in the upload body is ignored; only the header turns mirroring on", async t => {
  const s = setup();
  t.after(s.done);
  const sessionId = openSession(s, "alpha");
  const result = await agent(s, "uploadBatch", "alpha", { scanSessionId: sessionId, driveId: s.catalog.alpha.drive._id, catalogReceiptProtocol: 1,
    files: [media(1)], filesMirrorProtocol: 2 }); // 2 is the protocol that would get rows (1 gets none anyway)
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.newFiles, 1);
  assert.equal("mirror" in result.body, false, "the body cannot claim the agent mirrors to Turso");
});
