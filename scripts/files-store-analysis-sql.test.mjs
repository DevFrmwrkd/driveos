import assert from "node:assert/strict";
import test from "node:test";
import { agent, media, openSession, setup, signIn, TURSO_MODE_ENV } from "./lib/turso-fixture.mjs";

// The SQL analysis engine (PR B, §2.9) against the Convex engine on the same
// catalog, plus change detection, the outbox fence, user decisions, the
// cooldown, the file limit and Duplicate Center's stored copy details.
const hex = (seed, length = 64) => seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
const H = { e1: hex("e1"), e2: hex("e2"), e3: hex("e3"), zero: hex("00"), long: hex("ab", 513), l1: "quick-l1" };

function seedFixture(s) {
  const { tenant, machine, drive } = s.catalog.alpha;
  const tenantId = tenant._id;
  const project = (name, patch = {}) => s.store.add("projects", { tenantId, name, client: `${name} client`, slug: name.toLowerCase(), ownerId: "o",
    status: "active", tier: "warm", storageHealthScore: 50, totalBytes: 0, duplicateBytes: 0, safeCleanupBytes: 0, riskyBytes: 0, createdAt: 1, ...patch })._id;
  const p = {
    delivered: project("Delivered", { status: "delivered", tier: "hot", storageHealthScore: 85 }),
    active: project("Active"),
    covered: project("Covered"),
    noCache: project("NoCache", { cleanupRules: { rawKeep: true, proxyDelete: true, cacheDelete: false, finalKeep: true, licenseKeep: true } }),
    huge: project("Huge", { status: "delivered", notes: "x".repeat(17_000) }),
  };
  let n = 0;
  const file = (path, patch = {}) => {
    n++;
    return s.store.add("files", { tenantId, driveId: drive._id, machineId: machine._id, source: "local", path: `D:/alpha/${path}`,
      name: path.split("/").pop(), extension: "mov", sizeBytes: 2_000_000, createdAtFile: 1, modifiedAtFile: 1_700_000_000_000 + n * 1000,
      lastSeenAt: 1, observationRevision: 1, classification: "UNKNOWN", riskLevel: "green", storageTier: "hot",
      isGenerated: false, isRaw: false, isFinal: false, isProjectFile: false, ...patch })._id;
  };
  // Exact groups: a cold copy outranks newer ones; a RAW-folder copy, a protected copy, a deleted copy.
  file("e1/a.mov", { fullHash: H.e1, quickHash: "q1" });
  file("e1/cold.mov", { fullHash: H.e1, storageTier: "cold", projectId: p.active });
  file("e1/RAW/raw.mov", { fullHash: H.e1, isRaw: true });
  file("e1/red.mov", { fullHash: H.e1, riskLevel: "red" });
  file("e1/gone.mov", { fullHash: H.e1, deletedAt: 5 });
  file("e2/a.mov", { fullHash: H.e2, sizeBytes: 5_000_000 });
  file("e2/b.mov", { fullHash: H.e2, sizeBytes: 5_000_000, isFinal: true });
  // A group above the 512-copy cap: the most trusted 512 are listed.
  for (let i = 0; i < 520; i++) file(`e3/${i}.mov`, { fullHash: H.e3, sizeBytes: 1_500_000 });
  // Likely groups (no full hash, or an empty one) and files that never group.
  file("l1/a.mov", { quickHash: H.l1 });
  file("l1/b.mov", { quickHash: H.l1, fullHash: "" });
  file("l1/c.mov", { quickHash: H.l1, storageTier: "cold" });
  file("z/a.mov", { fullHash: H.zero, sizeBytes: 0 });
  file("z/b.mov", { fullHash: H.zero, sizeBytes: 0 });
  file("long/a.mov", { fullHash: H.long });
  file("long/b.mov", { fullHash: H.long });
  // Cache, proxies, finals.
  file("cache/a.cfa", { classification: "CACHE", sizeBytes: 3_000_000 });
  file("cache/b.cfa", { classification: "RENDER_PREVIEW", sizeBytes: 1_000_000, projectId: p.active });
  file("cache/c.cfa", { classification: "CACHE", projectId: p.noCache });
  file("cache/d.cfa", { classification: "CACHE", projectId: p.huge });
  file("cache/e.cfa", { classification: "CACHE", riskLevel: "red" });
  file("Proxies/a.mov", { classification: "PROXY", projectId: p.delivered });
  file("Proxies/b.mov", { classification: "PROXY", projectId: p.delivered, sizeBytes: 4_000_000 });
  file("Proxies/c.mov", { classification: "PROXY", projectId: p.active });
  file("delivered/master.mov", { projectId: p.delivered, sizeBytes: 9_000_000 });
  file("exports/a.mov", { classification: "EXPORT_FINAL", projectId: p.active, isFinal: true });
  file("exports/b.mov", { classification: "EXPORT_FINAL", projectId: p.active, isFinal: true, sizeBytes: 7_000_000 });
  file("exports/c.mov", { classification: "EXPORT_FINAL", projectId: p.covered, isFinal: true });
  file("exports/cloud.mov", { classification: "EXPORT_FINAL", projectId: p.covered, isFinal: true, source: "cloud" });
  return p;
}

// Earlier results: a user-ignored group (still a group), an intentional stale group, a stale open group.
function seedEarlierGroups(s) {
  const tenantId = s.tenantId("alpha");
  s.store.add("duplicateClusters", { tenantId, type: "exact", hashKey: H.e2, fileIds: [], projectIds: [], totalBytes: 0, wastedBytes: 0, fileCount: 0,
    riskLevel: "green", explanation: "old", status: "ignored", resolution: "user", createdAt: 1, updatedAt: 1 });
  s.store.add("duplicateClusters", { tenantId, type: "exact", hashKey: hex("99"), fileIds: [], projectIds: [], totalBytes: 0, wastedBytes: 0, fileCount: 0,
    riskLevel: "green", explanation: "old", status: "resolved", resolution: "user", createdAt: 1, updatedAt: 1 });
  s.store.add("duplicateClusters", { tenantId, type: "exact", hashKey: hex("98"), fileIds: [], projectIds: [], totalBytes: 0, wastedBytes: 0, fileCount: 0,
    riskLevel: "green", explanation: "old", status: "open", createdAt: 1, updatedAt: 1 });
}

function liveScheduler(s) {
  // Scheduled functions in this harness are always "in progress" for their owner checks.
  s.ctx.db.system = { get: async () => ({ state: { kind: "inProgress" }, name: "scheduled" }) };
}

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

async function runOne(s, name) {
  const index = s.scheduled.findIndex(call => call.name === name);
  assert.ok(index >= 0, `no scheduled ${name}`);
  const [call] = s.scheduled.splice(index, 1);
  const [moduleName, exportName] = name.split(".");
  return await s.m(moduleName)[exportName].handler(s.ctx, call.args);
}

const state = s => s.store.rows("analysisState").find(row => row.tenantId === s.tenantId("alpha"));
function results(s) {
  const tenantId = s.tenantId("alpha");
  const clusters = s.store.rows("duplicateClusters").filter(c => c.tenantId === tenantId)
    .map(c => ({ key: `${c.type}:${c.hashKey}`, status: c.status, resolution: c.resolution ?? null, fileIds: [...c.fileIds].sort(), fileCount: c.fileCount,
      totalBytes: c.totalBytes, wastedBytes: c.wastedBytes, keep: c.recommendedKeepFileId ?? null, projectIds: [...c.projectIds].sort(),
      riskLevel: c.riskLevel, explanation: c.explanation }))
    .sort((a, b) => a.key < b.key ? -1 : 1);
  const recommendations = s.store.rows("recommendations").filter(r => r.tenantId === tenantId)
    .map(r => ({ type: r.type, title: r.title, projectId: r.projectId ?? null, affectedBytes: r.affectedBytes, count: r.affectedFileIds.length,
      ids: [...r.affectedFileIds].sort(), explanation: r.explanation, riskLevel: r.riskLevel, confidence: r.confidence }));
  return { clusters, recommendations };
}

async function convexEngine(t) {
  const s = setup();
  t.after(s.done);
  liveScheduler(s);
  seedFixture(s);
  seedEarlierGroups(s);
  await s.m("scans").requestCatalogEngineAnalysis(s.ctx, s.tenantId("alpha"));
  await runAllAnalysis(s);
  assert.equal(state(s).analysisStatus, "completed", state(s).analysisError);
  return s;
}

async function sqlEngine(t) {
  const s = setup();
  t.after(s.done);
  liveScheduler(s);
  seedFixture(s);
  await s.prepare();
  seedEarlierGroups(s);
  assert.equal((await s.cutover()).ok, true);
  await runAllAnalysis(s); // the switch queued an analysis
  assert.equal(state(s).analysisStatus, "completed", state(s).analysisError);
  return s;
}

test("the same catalog through the Convex engine and the SQL engine gives identical groups and recommendations", async t => {
  const convex = await convexEngine(t);
  const sql = await sqlEngine(t);
  const a = results(convex), b = results(sql);
  assert.equal(sql.store.rows("analysisWorkspaces").length, 0, "the SQL engine never uses the scratch tables");
  assert.ok(sql.store.rows("duplicateClusters").every(c => c.status !== "open" || c.seenWorkspaceId?.startsWith("sql:")));
  assert.deepEqual(b.clusters, a.clusters);
  assert.deepEqual(b.recommendations, a.recommendations);
  // Sanity: the fixture exercised every rule.
  const byKey = Object.fromEntries(a.clusters.map(c => [c.key, c]));
  assert.equal(byKey[`exact:${H.e1}`].fileCount, 4, "the deleted copy is not counted");
  assert.ok(byKey[`exact:${H.e1}`].explanation.includes("e1/cold.mov"), "the cold copy is the keeper");
  assert.equal(byKey[`exact:${H.e3}`].fileCount, 512);
  assert.match(byKey[`exact:${H.e3}`].explanation, /lists the 512 most trusted copies; 8 more/);
  assert.equal(byKey[`likely:${H.l1}`].fileCount, 3);
  assert.equal(byKey[`exact:${H.zero}`], undefined);
  assert.equal(byKey[`exact:${H.long}`], undefined);
  assert.deepEqual([byKey[`exact:${H.e2}`].status, byKey[`exact:${H.e2}`].resolution], ["ignored", "user"], "a user decision is kept");
  assert.deepEqual([byKey[`exact:${hex("99")}`].status, byKey[`exact:${hex("99")}`].resolution], ["resolved", "user"]);
  assert.equal(byKey[`exact:${hex("98")}`], undefined, "a stale open group is pruned");
  assert.deepEqual(a.recommendations.map(r => r.type), ["delete_cache", "delete_proxies", "move_to_warm", "archive_project", "copy_to_cloud", "remove_duplicate"]);
  assert.equal(a.recommendations[0].count, 2, "cache: project rules, oversized projects and protected files are excluded");
  assert.equal(a.recommendations[1].count, 2);
  // e1: only a.mov (raw.mov and red.mov are protected); e2 is user-ignored; e3: 511 listed copies besides the keeper.
  assert.equal(a.recommendations.at(-1).count, 1 + 511, "duplicates: open, listed, local, unprotected, not the keeper");
  assert.ok(sql.store.rows("auditLogs").some(entry => entry.action === "analysis_limited"), "the oversized project is reported");
});

test("Duplicate Center reads stored copy details for a Turso workspace and they follow quarantine and restore", async t => {
  const s = await sqlEngine(t);
  signIn(s, "alpha", "editor");
  const list = await s.m("duplicates").list.handler(s.ctx, {});
  const e1 = list.find(c => c.hashKey === H.e1);
  assert.equal(e1.locations.length, 4);
  assert.deepEqual(e1.locations.map(l => l.role).sort(), ["keep", "quarantine", "review", "review"], "RAW and red copies are protected");
  assert.ok(e1.locations.every(l => l.drive === s.catalog.alpha.drive._id && l.tenantId === s.tenantId("alpha")));
  const e3 = list.find(c => c.hashKey === H.e3);
  assert.equal(e3.locations.length, 20, "at most 20 stored copies");
  const cluster = s.store.rows("duplicateClusters").find(c => c.hashKey === H.e1);
  assert.equal(cluster.members.length, 4);
  // Quarantine one copy through the agent path; it leaves the stored details.
  const target = e1.locations.find(l => l.role === "quarantine");
  await s.m("cleanupActions").queueQuarantine.handler(s.ctx, { fileIds: [target.fileId], clusterId: cluster._id });
  const job = s.store.rows("cleanupJobs").at(-1);
  const route = (await import("./lib/turso-fixture.mjs")).jobRoute;
  const claim = "claim-token-0123456789-abcdef";
  await route(s, "updateJobStatus", "alpha", { jobId: job._id, status: "running", claimToken: claim, keepCopyProtocol: 1 });
  await route(s, "updateJobStatus", "alpha", { jobId: job._id, status: "completed", claimToken: claim, keepCopyProtocol: 1, result: {},
    quarantineFiles: [{ fileId: target.fileId, originalPath: target.path, quarantinePath: "D:/q/x.mov", sizeBytes: target.sizeBytes }] });
  const after = s.store.rows("duplicateClusters").find(c => c.hashKey === H.e1);
  assert.equal(after.members.some(m => m.id === target.fileId), false);
  assert.equal((await s.m("duplicates").list.handler(s.ctx, {})).find(c => c.hashKey === H.e1).locations.length, 3);
  await s.drain({ only: ["catalogOutbox.drain"] });
  const item = s.store.rows("quarantineItems").at(-1);
  const restore = await s.m("cleanup").requestRestore.handler(s.ctx, { quarantineId: item._id });
  await route(s, "updateJobStatus", "alpha", { jobId: restore.jobId, status: "running", claimToken: claim, keepCopyProtocol: 1 });
  await route(s, "updateJobStatus", "alpha", { jobId: restore.jobId, status: "completed", claimToken: claim, keepCopyProtocol: 1,
    result: { restoredQuarantineIds: [item._id] } });
  assert.ok(s.store.rows("duplicateClusters").find(c => c.hashKey === H.e1).members.some(m => m.id === target.fileId), "the restored copy returns");
});

test("a catalog write before or during SQL analysis stops it; a pending outbox change blocks publishing", async t => {
  const s = await sqlEngine(t);
  const tenantId = s.tenantId("alpha");
  const start = async () => {
    await s.store.db.patch(state(s)._id, { lastRunAt: 0 });
    await s.m("scans").requestCatalogEngineAnalysis(s.ctx, tenantId);
    await runOne(s, "scans.runManualAnalysis");
    await runOne(s, "analysisSql.step"); // count
    assert.equal(state(s).analysisCheckpoint.phase, "exact");
  };
  // 1. An agent upload during analysis (Convex and Turso generations both move).
  await start();
  const sessionId = openSession(s);
  const upload = await agent(s, "uploadBatch", "alpha", { scanSessionId: sessionId, driveId: s.catalog.alpha.drive._id, catalogReceiptProtocol: 1, files: [media(77)] });
  assert.equal(upload.status, 200);
  await runAllAnalysis(s);
  assert.equal(state(s).analysisStatus, "failed");
  assert.match(state(s).analysisError, /catalog changed during analysis/);
  // 2. A Turso write that started before analysis but lands during it (only catalog_state moves).
  await start();
  s.turso.run(s.dbName("alpha"), "UPDATE catalog_state SET generation = generation + 1");
  await runAllAnalysis(s);
  assert.equal(state(s).analysisStatus, "failed");
  assert.match(state(s).analysisError, /catalog changed during analysis/);
  // 3. A pending outbox change.
  await start();
  s.store.add("catalogOutbox", { tenantId, op: "cloudUpsert", payload: { rows: [] }, createdAt: Date.now(), attempts: 0 });
  await runAllAnalysis(s);
  assert.equal(state(s).analysisStatus, "failed");
  assert.match(state(s).analysisError, /still being saved/);
  await s.m("catalogOutbox").drain.handler(s.ctx, { tenantId });
  assert.equal(s.store.rows("catalogOutbox").length, 0);
  // 4. Without interference the same run completes.
  await s.store.db.patch(state(s)._id, { lastRunAt: 0 });
  await s.m("scans").requestCatalogEngineAnalysis(s.ctx, tenantId);
  await runAllAnalysis(s);
  assert.equal(state(s).analysisStatus, "completed", state(s).analysisError);
});

test("the cooldown, the file limit and the 'any files?' check behave as before for a Turso workspace", async t => {
  const s = await sqlEngine(t);
  const tenantId = s.tenantId("alpha");
  signIn(s, "alpha", "admin");
  assert.match((await s.m("scans").requestAnalysis.handler(s.ctx, {})).message, /run recently/);
  await s.store.db.patch(state(s)._id, { lastRunAt: 0 });
  const queued = await s.m("scans").requestAnalysis.handler(s.ctx, {});
  assert.equal(queued.scheduled, true, "a Turso workspace counts as having files (its rows are not in Convex)");
  s.scheduled.length = 0;
  // The explicit file limit stops at the count step, before anything is published.
  const before = JSON.stringify(s.store.rows("duplicateClusters"));
  await s.store.db.patch(state(s)._id, { scheduled: true, analysisRunId: 41, analysisClaimed: true, analysisFunctionId: "sched-x", analysisCheckpoint: undefined });
  const begun = await s.m("analysisRunner").begin.handler(s.ctx, { tenantId, analysisRunId: 41, generation: state(s).catalogGeneration, automatic: false, maxFiles: 3 });
  assert.deepEqual(begun, { started: true, engine: "sql" });
  await runOne(s, "analysisSql.step");
  assert.equal(state(s).analysisStatus, "failed");
  assert.match(state(s).analysisError, /explicit analysis limit of 3 files/);
  assert.equal(JSON.stringify(s.store.rows("duplicateClusters")), before, "no partial results");
  void TURSO_MODE_ENV;
});

test("the Convex engine's entry points refuse a Turso workspace (its Convex rows are frozen)", async t => {
  const s = await sqlEngine(t);
  const tenantId = s.tenantId("alpha");
  await assert.rejects(s.m("analysisWorkspace").startWorkspace.handler(s.ctx, { tenantId, purpose: "duplicates" }), /runs on the SQL engine/);
  await assert.rejects(s.m("files").pageForAnalysis.handler(s.ctx, { tenantId, cursor: null, numItems: 10 }), /runs on the SQL engine/);
  await assert.rejects(s.m("duplicates").runDuplicateDetection.handler(s.ctx, { tenantId }), /runs on the SQL engine/);
  await assert.rejects(s.m("recommendations").generateRecommendations.handler(s.ctx, { tenantId }), /runs on the SQL engine/);
  // Another workspace (dual) still starts a Convex-engine workspace.
  const work = await s.m("analysisWorkspace").startWorkspace.handler(s.ctx, { tenantId: s.tenantId("beta"), purpose: "duplicates" });
  assert.equal(work.tenantId, s.tenantId("beta"));
});
