import assert from "node:assert/strict";
import test from "node:test";
import { createFakeTurso, decodeFakeJwt } from "./lib/fake-turso.mjs";
import { createCtx, createDb, createLoader, seedCatalog, TURSO_ENV, withEnv } from "./lib/convex-harness.mjs";

// PR B "turso" mode: the gated switch, its guards, the credentials answer and
// the server token cache, on real Convex handlers with a fake Turso.
const rateLimitsStub = {
  rateLimiter: { limit: async () => ({ ok: true }) },
  checkFilesStoreCredentialsLimit: { handler: async () => ({ ok: true }) },
  checkAgentRateLimit: { handler: async () => ({ ok: true }) },
};
export const TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");
export const DEPLOYMENT = "nautical-giraffe-891";
export const TURSO_MODE_ENV = { ...TURSO_ENV, FILES_BACKEND: "turso", FILES_STORE_TOKEN_KEY: TOKEN_KEY, CONVEX_CLOUD_URL: `https://${DEPLOYMENT}.convex.cloud` };

export function setup({ env = TURSO_MODE_ENV, filesPerDrive = 4, stubs = {} } = {}) {
  const restore = withEnv(env);
  const loader = createLoader({ stubs: { "./rateLimits": rateLimitsStub, ...stubs } });
  const store = createDb();
  const catalog = seedCatalog(store, { filesPerDrive });
  for (const slug of Object.keys(catalog)) {
    store.raw(catalog[slug].drive._id).identityVersion = 1;
    catalog[slug].drive.identityVersion = 1;
  }
  const { ctx, scheduled, drain } = createCtx(store, loader);
  ctx.db.system = { get: async () => null };
  ctx.scheduler.cancel = async () => {};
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
  const tenantId = slug => catalog[slug].tenant._id;
  const dbName = slug => `driveos-test-${tenantId(slug)}`;
  const registry = slug => store.rows("filesStoreDatabases").find(row => row.tenantId === tenantId(slug));
  const confirm = slug => `${DEPLOYMENT}:${tenantId(slug)}`;
  /** Backfill + verify (PASS) so the switch checks can pass. */
  async function prepare() {
    const backfill = await run("backfill");
    assert.equal(backfill.status, "completed", JSON.stringify(backfill.error));
    const verify = await run("verify");
    assert.equal(verify.report.verdict, "PASS", JSON.stringify(verify.report));
  }
  async function cutover(slug = "alpha", args = {}) {
    return await m("filesStore").cutover.handler(ctx, { tenantId: tenantId(slug), confirm: confirm(slug), ...args });
  }
  return { loader, store, catalog, ctx, scheduled, drain, turso, m, done, run, tenantId, dbName, registry, confirm, prepare, cutover };
}

test("the switch refuses until every check passes and lists each failing check", async t => {
  const s = setup({ env: { ...TURSO_MODE_ENV, FILES_BACKEND: "dual", FILES_STORE_TOKEN_KEY: undefined } });
  t.after(s.done);
  const numbers = result => [...new Set(result.failures.map(text => text.split(":")[0]))].sort();
  // Nothing prepared, wrong backend, no key, no database, wrong confirm.
  let result = await s.cutover("alpha", { confirm: "prod:wrong" });
  assert.equal(result.ok, false);
  assert.deepEqual(numbers(result), ["1", "2", "4", "9"]);
  assert.equal(s.store.rows("filesStoreDatabases").length, 0, "a refused switch writes nothing");

  await s.prepare();
  const restore = withEnv({ FILES_BACKEND: "turso", FILES_STORE_TOKEN_KEY: "too-short" });
  t.after(restore);
  result = await s.cutover();
  assert.deepEqual(numbers(result), ["1"]);
  assert.match(result.failures[0], /FILES_STORE_TOKEN_KEY is invalid/);
  process.env.FILES_STORE_TOKEN_KEY = TOKEN_KEY;

  // 2: schema version.
  const row = s.registry("alpha");
  await s.store.db.patch(row._id, { schemaVersion: 1 });
  assert.deepEqual(numbers(await s.cutover()), ["2"]);
  await s.store.db.patch(row._id, { schemaVersion: 2 });
  // 3: dirty, and a running run.
  await s.store.db.patch(row._id, { mirrorDirtySince: 5 });
  assert.deepEqual(numbers(await s.cutover()), ["3"]);
  await s.store.db.patch(row._id, { mirrorDirtySince: undefined });
  const runId = s.store.add("filesStoreRuns", { kind: "verify", status: "running", dryRun: false, tenantIds: [s.tenantId("alpha")], skippedTenantIds: [],
    position: {}, startedAt: 1, updatedAt: 1, leaseExpiresAt: 0, totals: {}, report: {} })._id;
  assert.deepEqual(numbers(await s.cutover()), ["3"]);
  await s.store.db.patch(runId, { status: "completed" });
  // 4: stale verify, failed verify, catalog changed since verify.
  const verify = { ...row.lastVerify };
  await s.store.db.patch(row._id, { lastVerify: { ...verify, at: Date.now() - 31 * 60_000 } });
  assert.match((await s.cutover()).failures.join(" "), /older than 30 minutes/);
  await s.store.db.patch(row._id, { lastVerify: { ...verify, verdict: "INCONCLUSIVE" } });
  assert.match((await s.cutover()).failures.join(" "), /did not PASS/);
  await s.store.db.patch(row._id, { lastVerify: verify });
  s.store.add("analysisState", { tenantId: s.tenantId("alpha"), dirtyCount: 1, scheduled: false, lastRunAt: 0, catalogGeneration: 9, analyzedGeneration: 0 });
  assert.match((await s.cutover()).failures.join(" "), /catalog changed since the last verify/);
  const state = s.store.rows("analysisState")[0];
  await s.store.db.patch(state._id, { catalogGeneration: verify.catalogGeneration });
  // 5: an active cleanup job.
  const job = s.store.add("cleanupJobs", { tenantId: s.tenantId("alpha"), machineId: s.catalog.alpha.machine._id, requestedBy: "u", approvedBy: "u",
    action: "quarantine", status: "queued", affectedFileIds: [], affectedBytes: 0, createdAt: 1, updatedAt: 1 });
  assert.deepEqual(numbers(await s.cutover()), ["5"]);
  await s.store.db.patch(job._id, { status: "completed" });
  // 6: an active quarantine item without a machine.
  const item = s.store.add("quarantineItems", { tenantId: s.tenantId("alpha"), cleanupJobId: job._id, originalPath: "D:/alpha/x.mov",
    quarantinePath: "D:/q/x.mov", fileId: s.catalog.alpha.files[0]._id, sizeBytes: 1, movedAt: 1, rollbackUntil: 2, status: "quarantined" });
  assert.deepEqual(numbers(await s.cutover()), ["6"]);
  // The one-off repair finds the machine through the job (dual mode only).
  const repaired = await s.m("cleanup").backfillQuarantineMachines.handler(s.ctx, { tenantId: s.tenantId("alpha") });
  assert.deepEqual([repaired.patched, repaired.unresolved, repaired.isDone], [1, [], true]);
  assert.equal(s.store.rows("quarantineItems").find(row => row._id === item._id).machineId, s.catalog.alpha.machine._id);
  // 7: a drive with an old identity version.
  await s.store.db.patch(s.catalog.alpha.drive._id, { identityVersion: undefined });
  assert.deepEqual(numbers(await s.cutover()), ["7"]);
  await s.store.db.patch(s.catalog.alpha.drive._id, { identityVersion: 1 });
  // 8: an agent seen in the last 30 days that is too old (older ones are ignored).
  await s.store.db.patch(s.catalog.alpha.machine._id, { agentVersion: "1.2.1", lastSeenAt: Date.now() - 1000 });
  assert.match((await s.cutover()).failures.join(" "), /older than 1\.2\.2/);
  await s.store.db.patch(s.catalog.alpha.machine._id, { lastSeenAt: Date.now() - 31 * 24 * 3600_000 });
  // 9: the confirm string names this deployment and this workspace only.
  assert.deepEqual(numbers(await s.cutover("alpha", { confirm: `${DEPLOYMENT}:${s.tenantId("beta")}` })), ["9"]);
  assert.deepEqual(numbers(await s.cutover("alpha", { confirm: `determined-anaconda-827:${s.tenantId("alpha")}` })), ["9"]);
  assert.equal(s.registry("alpha").primary, undefined, "no refused attempt changed the registry");

  const ok = await s.cutover("alpha", { by: "test-operator" });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const after = s.registry("alpha");
  assert.deepEqual([after.primary, after.cutoverBy, typeof after.cutoverAt], ["turso", "test-operator", "number"]);
  assert.equal(s.store.rows("analysisState")[0].catalogGeneration, verify.catalogGeneration + 1, "the switch moves the catalog generation");
  assert.ok(s.scheduled.some(call => call.name === "scans.runManualAnalysis"), "an analysis is queued");
  assert.ok(s.scheduled.some(call => call.name === "filesStoreActions.rotateTenantCredentials" && call.args.tenantId === s.tenantId("alpha")));
  assert.ok(s.store.rows("auditLogs").some(entry => entry.action === "files_store_cutover" && entry.tenantId === s.tenantId("alpha")));
  assert.deepEqual((await s.cutover()).failures, ["2: this workspace is already on Turso."]);
  assert.equal(s.registry("beta").primary, undefined);
});

test("a workspace on Turso gets no agent token (writer: server) and stays on Turso even with FILES_BACKEND=convex", async t => {
  const s = setup();
  t.after(s.done);
  await s.prepare();
  assert.equal((await s.cutover()).ok, true);
  const scope = { machineId: s.catalog.alpha.machine._id, tenantId: s.tenantId("alpha") };
  const token = "alpha-machine-token";
  await s.store.db.patch(scope.machineId, { authTokenHash: await s.m("agentAuth").hashToken(token) });
  const request = () => new Request("https://x.convex.site/api/filesStoreCredentials", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  const minted = () => s.turso.calls.filter(call => call.url.includes("/auth/tokens")).length;
  const before = minted();
  const body = await s.m("filesStoreHttp").filesStoreCredentials(s.ctx, scope, request());
  assert.deepEqual(body, { success: true, mode: "convex", reason: "backend_convex", writer: "server" });
  assert.equal(minted(), before, "no token is minted for an agent");

  const backend = s.m("filesBackend");
  assert.equal(await backend.tenantFilesMode(s.ctx, s.tenantId("alpha")), "turso");
  assert.equal(await backend.tenantFilesMode(s.ctx, s.tenantId("beta")), "dual");
  for (const value of [undefined, "convex", "dual"]) {
    const restore = withEnv({ FILES_BACKEND: value });
    try {
      assert.equal(await backend.tenantFilesMode(s.ctx, s.tenantId("alpha")), "turso", `FILES_BACKEND=${value}`);
      assert.deepEqual(await s.m("filesStoreHttp").filesStoreCredentials(s.ctx, scope, request()), body);
    } finally { restore(); }
  }
  // Only with Turso no longer configured does the env decide (the runbook forbids removing it).
  const restore = withEnv({ FILES_BACKEND: undefined, TURSO_API_TOKEN: undefined });
  try {
    s.store.log.length = 0;
    assert.equal(await backend.tenantFilesMode(s.ctx, s.tenantId("alpha")), "convex");
    assert.equal(s.store.log.length, 0, "convex mode without Turso reads nothing");
  } finally { restore(); }

  // Mirror bookkeeping does nothing for a Turso workspace.
  await backend.markFilesMirrorDirty(s.ctx, s.tenantId("alpha"), "restore");
  assert.equal(s.registry("alpha").mirrorDirtySince, undefined);
  await backend.markFilesMirrorDirty(s.ctx, s.tenantId("beta"), "restore");
  assert.equal(typeof s.registry("beta").mirrorDirtySince, "number");
});

test("backfill, verify, compaction, tenant stamping and the seeds refuse or skip a workspace on Turso", async t => {
  const s = setup();
  t.after(s.done);
  await s.prepare();
  assert.equal((await s.cutover()).ok, true);
  const fs = s.m("filesStore");
  await assert.rejects(fs.startBackfill.handler(s.ctx, { dryRun: false, tenants: [s.tenantId("alpha")] }), /is on Turso; backfill never runs/);
  await assert.rejects(fs.startVerify.handler(s.ctx, { tenants: ["alpha"] }), /is on Turso; verify never runs/);
  // Unnamed runs skip it, and the sweep never touches its database.
  const rowsBefore = s.turso.query(s.dbName("alpha"), "SELECT id FROM files ORDER BY id");
  s.store.add("files", { ...s.catalog.alpha.files[0], path: "D:/alpha/convex-only.mov" });
  const backfill = await s.run("backfill");
  assert.equal(backfill.status, "completed");
  assert.ok(backfill.skippedTenantIds.includes(s.tenantId("alpha")));
  assert.deepEqual(backfill.tenantIds, [s.tenantId("beta")]);
  assert.deepEqual(s.turso.query(s.dbName("alpha"), "SELECT id FROM files ORDER BY id"), rowsBefore);
  const verify = await s.run("verify");
  assert.deepEqual(verify.tenantIds, [s.tenantId("beta")]);
  // A dry run only reads Convex and may still count it.
  const dry = await fs.startBackfill.handler(s.ctx, { dryRun: true, tenants: [s.tenantId("alpha")] });
  assert.deepEqual(dry.tenantIds, [s.tenantId("alpha")]);
  // The per-workspace step refuses even if a run named it before the switch.
  assert.deepEqual(await fs.beginTenantBackfill.handler(s.ctx, { tenantId: s.tenantId("alpha"), runId: "r" }), { ok: false });

  // Compaction leaves the workspace's frozen Convex rows alone.
  const tiny = s.store.add("files", { ...s.catalog.alpha.files[0], path: "D:/alpha/tiny.txt", sizeBytes: 10 });
  const betaTiny = s.store.add("files", { ...s.catalog.beta.files[0], path: "D:/beta/tiny.txt", sizeBytes: 10 });
  const compacted = await s.m("compaction").compactBatch.handler(s.ctx, { cursor: null });
  assert.ok(compacted.skippedTurso > 0);
  assert.ok(s.store.rows("files").some(row => row._id === tiny._id));
  assert.equal(s.store.rows("files").some(row => row._id === betaTiny._id), false);

  await assert.rejects(s.m("tenants").backfillTablePage.handler(s.ctx, { table: "files", tenantId: s.tenantId("alpha"), batch: 10 }), /its file rows live in Turso/);
  const restore = withEnv({ DRIVEOS_ENABLE_SYNTHETIC_SEED: "1" });
  try {
    for (const name of ["seed", "resolveConflict"])
      await assert.rejects(s.m("filesStoreDevSeed")[name].handler(s.ctx, { tenantId: s.tenantId("alpha"), driveId: s.catalog.alpha.drive._id }), /file rows live in Turso/);
    await assert.rejects(s.m("filesStoreDevSeed").clear.handler(s.ctx, { tenantId: s.tenantId("alpha") }), /file rows live in Turso/);
  } finally { restore(); }
  const seedRestore = withEnv({ DRIVEOS_ENABLE_DEMO_SEED: "1", CONVEX_SITE_URL: "http://127.0.0.1:3211" });
  try { await assert.rejects(s.m("seed").seed.handler(s.ctx, {}), /file rows live in Turso/); } finally { seedRestore(); }
  await assert.rejects(s.m("cleanup").backfillQuarantineMachines.handler(s.ctx, { tenantId: s.tenantId("alpha") }), /before the switch/);
});

test("verify records the catalog generation, and a PASS during catalog changes is recorded as INCONCLUSIVE", async t => {
  const s = setup();
  t.after(s.done);
  assert.equal((await s.run("backfill")).status, "completed");
  const fs = s.m("filesStore");
  const tenantId = s.tenantId("alpha");
  const recorded = await fs.recordVerifyResult.handler(s.ctx, { tenantId, runId: "r1", verdict: "PASS", catalogGeneration: 0 });
  assert.equal(recorded.verdict, "PASS");
  assert.equal(s.registry("alpha").lastVerify.catalogGeneration, 0);
  s.store.add("analysisState", { tenantId, dirtyCount: 1, scheduled: false, lastRunAt: 0, catalogGeneration: 3, analyzedGeneration: 0 });
  const moved = await fs.recordVerifyResult.handler(s.ctx, { tenantId, runId: "r2", verdict: "PASS", catalogGeneration: 2 });
  assert.equal(moved.verdict, "INCONCLUSIVE");
  assert.equal(s.registry("alpha").lastVerify.catalogGeneration, undefined);
  const verify = await s.run("verify");
  assert.equal(verify.report.tenants[tenantId].verdict, "PASS");
  assert.equal(s.registry("alpha").lastVerify.catalogGeneration, 3);
});

test("the server token cache encrypts per workspace, reuses one token, re-mints once on 401, and mints per call without a key", async t => {
  const s = setup();
  t.after(s.done);
  assert.equal((await s.run("backfill")).status, "completed");
  const tokens = s.m("filesStoreTokens");
  const tenantId = s.tenantId("alpha");
  const mints = () => s.turso.calls.filter(call => call.url.includes("/auth/tokens")).length;
  const before = mints();
  const first = await tokens.serverDatabaseClient(s.ctx, tenantId);
  await first.client.execute([{ sql: "SELECT COUNT(*) AS n FROM files" }]);
  const second = await tokens.serverDatabaseClient(s.ctx, tenantId);
  await second.client.execute([{ sql: "SELECT 1" }]);
  assert.equal(mints() - before, 1, "one 12-hour token serves both clients");
  const [cached] = s.store.rows("filesStoreServerTokens");
  assert.equal(cached.tenantId, tenantId);
  const plain = first.secrets.find(secret => secret.startsWith("fake."));
  const claims = decodeFakeJwt(plain);
  assert.equal(claims.exp - claims.iat, 12 * 3600);
  assert.equal(claims.a, "rw");
  assert.equal(JSON.stringify(s.store.rows("filesStoreServerTokens")).includes(plain), false, "only ciphertext is stored");
  assert.equal(JSON.stringify(s.store.rows("filesStoreServerTokens")).includes(plain.split(".")[1]), false);

  // Bound to "tenantId:dbName": a copied row does not decrypt for another workspace.
  const key = await crypto.subtle.importKey("raw", Buffer.from(TOKEN_KEY, "base64"), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  assert.equal(await tokens.decryptToken(key, cached, `${tenantId}:${s.dbName("alpha")}`), plain);
  await assert.rejects(tokens.decryptToken(key, cached, `${s.tenantId("beta")}:${s.dbName("alpha")}`));

  // Rotation invalidates the token: the next call gets 401, drops the cache and mints once.
  await s.m("filesStoreActions").rotateTenantCredentials.handler(s.ctx, { tenantId });
  assert.equal(s.store.rows("filesStoreServerTokens").length, 0, "rotation deletes the cached token");
  await s.store.db.insert("filesStoreServerTokens", { ...cached, _id: undefined, _creationTime: undefined });
  const third = await tokens.serverDatabaseClient(s.ctx, tenantId);
  const mid = mints();
  await third.client.executeTransaction([{ sql: "SELECT 1" }]);
  assert.equal(mints() - mid, 1);
  assert.equal(s.store.rows("filesStoreServerTokens").length, 1);

  // No key: works, mints for every client, stores nothing, warns once per mint.
  const restore = withEnv({ FILES_STORE_TOKEN_KEY: undefined });
  const warn = console.warn; const warnings = [];
  console.warn = text => warnings.push(String(text));
  try {
    await s.store.db.delete(s.store.rows("filesStoreServerTokens")[0]._id);
    const start = mints();
    await (await tokens.serverDatabaseClient(s.ctx, tenantId)).client.execute([{ sql: "SELECT 1" }]);
    await (await tokens.serverDatabaseClient(s.ctx, tenantId)).client.execute([{ sql: "SELECT 1" }]);
    assert.equal(mints() - start, 2);
    assert.equal(s.store.rows("filesStoreServerTokens").length, 0);
    assert.equal(warnings.length, 2);
    assert.ok(warnings.every(text => !text.includes("fake.")));
  } finally { restore(); console.warn = warn; }

  // The hostname must belong to this workspace's database.
  await s.store.db.patch(s.registry("alpha")._id, { hostname: "evil.example.com" });
  await assert.rejects(tokens.serverDatabaseClient(s.ctx, tenantId), /unexpected database hostname/);
  assert.equal(tokens.tokenKeyStatus({ FILES_STORE_TOKEN_KEY: TOKEN_KEY }), "ok");
  assert.equal(tokens.tokenKeyStatus({ FILES_STORE_TOKEN_KEY: Buffer.alloc(16).toString("base64") }), "invalid");
  assert.equal(tokens.tokenKeyStatus({}), "missing");
});
