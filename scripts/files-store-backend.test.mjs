import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { createFakeTurso, decodeFakeJwt } from "./lib/fake-turso.mjs";
import { createCtx, createDb, createLoader, root, seedCatalog, TURSO_ENV, withEnv } from "./lib/convex-harness.mjs";

// Real files/http-route/filesStore handlers on an in-memory database with a
// fake Turso (node:sqlite) behind a fake Platform API.
let limitResult = { ok: true };
const rateLimitsStub = {
  rateLimiter: { limit: async () => ({ ok: true }) },
  checkFilesStoreCredentialsLimit: { handler: async () => limitResult },
  checkAgentRateLimit: { handler: async () => ({ ok: true }) },
};
// The schema version the code under test migrates to (2 since PR B).
const { LATEST_SCHEMA_VERSION: LATEST, FILES_MIRROR_PROTOCOL } = createRequire(import.meta.url)(path.join(root, "packages/shared/dist/filesStore/index.js"));
const BASE_COMMIT = "d97144c"; // origin/main when PR A branched
const SENTINEL = "fake.sentinel-jwt-SHOULD-NEVER-BE-STORED-0123456789.fake-signature";

function setup({ env = TURSO_ENV, overrides } = {}) {
  const restore = withEnv(env);
  const loader = createLoader({ stubs: { "./rateLimits": rateLimitsStub }, overrides });
  const store = createDb();
  const catalog = seedCatalog(store);
  const { ctx, scheduled, drain } = createCtx(store, loader);
  const turso = createFakeTurso();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = turso.fetch;
  const done = () => { restore(); globalThis.fetch = previousFetch; limitResult = { ok: true }; };
  return { loader, store, catalog, ctx, scheduled, drain, turso, done, m: name => loader.module(name) };
}

const upload = (f, overrides = {}) => ({
  path: `D:/alpha/new-${f}.mov`, name: `new-${f}.mov`, extension: "mov", sizeBytes: 3_000_000 + f, createdAtFile: 1_733_000_000_000.25,
  modifiedAtFile: 1_733_000_000_999.75, quickHash: `nq${f}`, classification: "RAW", riskLevel: "red", isGenerated: false, isRaw: true,
  isFinal: false, isProjectFile: false, ...overrides,
});

function session(s, tenant = "alpha") {
  const { tenant: t, machine, drive } = s.catalog[tenant];
  return s.store.add("scanSessions", { tenantId: t._id, machineId: machine._id, driveId: drive._id, rootPath: drive.mountPath, startedAt: 1,
    status: "running", filesScanned: 0, bytesScanned: 0, errorsCount: 0, agentVersion: "1.2.6" });
}

async function scanSequence(s, files, extra = {}) {
  const { tenant, machine, drive } = s.catalog.alpha;
  const sess = session(s);
  const args = (list, more = {}) => ({ scanSessionId: sess._id, machineId: machine._id, driveId: drive._id, tenantId: tenant._id, catalogReceiptProtocol: 1, files: list, ...extra, ...more });
  const results = [];
  results.push(await files.uploadBatch.handler(s.ctx, args([upload(1), upload(2, { path: "D:/alpha/Project Nova/a.mov" }), upload(3, { sizeBytes: 10 })])));
  results.push(await files.uploadBatch.handler(s.ctx, args([upload(1), upload(2, { path: "D:/alpha/Project Nova/a.mov", sizeBytes: 4_000_000 })])));
  results.push(await files.uploadBatch.handler(s.ctx, args([{ ...upload(1), forceObservation: true }])));
  const target = s.store.rows("files").find(row => row.path === "D:/alpha/new-1.mov");
  results.push(await files.reportMissingFiles.handler(s.ctx, { scanSessionId: sess._id, machineId: machine._id, driveId: drive._id, tenantId: tenant._id, ...extra,
    files: [{ path: target.path, sizeBytes: target.sizeBytes, modifiedAtFile: target.modifiedAtFile, quickHash: target.quickHash, fileId: target._id,
      catalogVersion: target.observationRevision }] }));
  return results;
}

function frozenNow(t, value = 1_733_500_000_000) {
  const original = Date.now;
  Date.now = () => value;
  t.after(() => { Date.now = original; });
}

test("convex mode (unset, convex, or an unknown value) writes exactly what main's files.ts writes and returns no mirror", async t => {
  frozenNow(t);
  let mainSource;
  try { mainSource = execFileSync("git", ["show", `${BASE_COMMIT}:convex/files.ts`], { cwd: root, encoding: "utf8" }); }
  catch { t.skip(`git history for ${BASE_COMMIT} is unavailable`); return; }
  const runWith = async (env, overrides) => {
    const s = setup({ env: { ...TURSO_ENV, ...env }, overrides });
    try {
      s.store.add("projects", { tenantId: s.catalog.alpha.tenant._id, name: "Project Nova", client: "Client", slug: "nova", ownerId: "o", status: "active", tier: "hot" });
      s.store.log.length = 0;
      const results = await scanSequence(s, s.m("files"));
      return { results, log: s.store.log.filter(entry => entry[0] !== "get" || entry[1] !== "filesStoreDatabases") };
    } finally { s.done(); }
  };
  const main = await runWith({ FILES_BACKEND: undefined }, new Map([["convex/files.ts", mainSource]]));
  // PR B/PR C amendment: convex mode does one indexed registry read per
  // catalog call, with Turso configured or not (a workspace switched to Turso
  // stays there whatever FILES_BACKEND or the Turso settings say; PR C fails
  // closed). Every other read and write must still equal main's, in order.
  const registryReads = log => log.filter(entry => entry[1] === "filesStoreDatabases");
  const withoutRegistryQueries = log => log.filter(entry => !(entry[0] === "query" && entry[1] === "filesStoreDatabases"));
  for (const env of [{ FILES_BACKEND: undefined }, { FILES_BACKEND: "convex" }, { FILES_BACKEND: "Dual " }, { FILES_BACKEND: "sqlite" },
    { FILES_BACKEND: undefined, TURSO_ORG: undefined }, { FILES_BACKEND: "convex", TURSO_API_TOKEN: undefined }]) {
    const current = await runWith(env);
    assert.deepEqual(withoutRegistryQueries(current.log), main.log, JSON.stringify(env));
    assert.deepEqual(current.results, main.results, JSON.stringify(env));
    assert.ok(current.results.every(result => !("mirror" in result)));
    assert.deepEqual(registryReads(current.log).map(entry => entry[0]), ["query", "query", "query", "query"],
      `registry access in convex mode: ${JSON.stringify(env)}`);
  }
});

test("dual mode with the protocol header returns the stored rows, including the server-resolved project", async t => {
  frozenNow(t);
  const s = setup();
  t.after(s.done);
  const project = s.store.add("projects", { tenantId: s.catalog.alpha.tenant._id, name: "Project Nova", client: "Client", slug: "nova", ownerId: "o", status: "active", tier: "hot" });
  const files = s.m("files"), rows = s.m("filesStoreRows");
  assert.equal(FILES_MIRROR_PROTOCOL, 2);
  const [first, second, forced, deleted] = await scanSequence(s, files, { filesMirrorProtocol: FILES_MIRROR_PROTOCOL });
  const stored = id => rows.toFileRow(s.store.raw(id), Date.now());
  assert.equal(first.newFiles, 2);
  assert.equal(first.ignoredSmallFiles, 1);
  assert.deepEqual(first.mirror.rows.map(row => row.path).sort(), ["D:/alpha/Project Nova/a.mov", "D:/alpha/new-1.mov"]);
  const nova = first.mirror.rows.find(row => row.path.includes("Nova"));
  assert.equal(nova.projectId, project._id, "the server matched the project by path");
  assert.equal(second.changedFiles, 1);
  assert.deepEqual(second.mirror.rows.map(row => row.path), ["D:/alpha/Project Nova/a.mov"], "unchanged rows are left out");
  assert.equal(second.mirror.rows[0].sizeBytes, 4_000_000);
  assert.equal(second.mirror.rows[0].observationRevision, 2);
  assert.equal(forced.mirror.rows.length, 1, "a forced observation bump is mirrored");
  assert.equal(forced.mirror.rows[0].observationRevision, 2);
  assert.equal(deleted.mirror.rows.length, 1);
  assert.equal(deleted.mirror.rows[0].deletedAt, Date.now());
  for (const row of deleted.mirror.rows) assert.deepEqual(row, stored(row.id));
  assert.deepEqual(nova.metadata, null);
  assert.equal(s.store.rows("filesStoreDatabases").length, 0, "mirror rows need no registry row");
});

test("dual mode without the header marks the workspace dirty once; turso acts as dual", async t => {
  for (const backend of ["dual", "turso"]) {
    const s = setup({ env: { ...TURSO_ENV, FILES_BACKEND: backend } });
    try {
      const files = s.m("files");
      const { tenant } = s.catalog.alpha;
      // No registry row yet: the first backfill copies everything, so no write.
      await scanSequence(s, files);
      assert.equal(s.store.rows("filesStoreDatabases").length, 0);
      const row = s.store.add("filesStoreDatabases", { tenantId: tenant._id, dbName: `driveos-test-${tenant._id}`, group: "default", status: "ready", schemaVersion: LATEST, createdAt: 1, updatedAt: 1 });
      s.store.log.length = 0;
      const results = await scanSequence(s, files);
      assert.ok(results.every(result => !("mirror" in result)));
      const marked = s.store.raw(row._id);
      assert.equal(typeof marked.mirrorDirtySince, "number");
      assert.equal(marked.mirrorDirtyReason, "legacy_agent_upload");
      assert.equal(s.store.log.filter(entry => entry[0] === "patch" && entry[2] === row._id).length, 1, "one write, however many batches");
    } finally { s.done(); }
  }
});

test("a protocol 1 agent (file times sent as lossy floats) gets no rows to write; the backend copies them instead", async t => {
  frozenNow(t);
  const s = setup();
  t.after(s.done);
  const { tenant } = s.catalog.alpha;
  const row = s.store.add("filesStoreDatabases", { tenantId: tenant._id, dbName: `driveos-test-${tenant._id}`, group: "default", status: "ready", schemaVersion: LATEST, createdAt: 1, updatedAt: 1 });
  const results = await scanSequence(s, s.m("files"), { filesMirrorProtocol: 1 });
  assert.equal(results[0].newFiles, 2, "the upload itself is accepted");
  assert.ok(results.every(result => !("mirror" in result)), "no rows for a protocol 1 agent to write");
  assert.equal(s.store.raw(row._id).mirrorDirtyReason, "legacy_agent_upload", "the next backfill copies them");
});

test("the mirror header: absent and 1 mean the backend copies rows, 2 is the current protocol, anything else is refused", async () => {
  const { filesMirrorProtocol } = createLoader({ stubs: { "./rateLimits": rateLimitsStub } }).module("filesStoreHttp");
  const request = value => new Request("https://example.test/api/uploadBatch", { method: "POST", headers: value === undefined ? {} : { "X-DriveOS-Files-Mirror-Protocol": value } });
  assert.deepEqual(filesMirrorProtocol(request(undefined)), {});
  assert.deepEqual(filesMirrorProtocol(request("1")), { protocol: 1 });
  assert.deepEqual(filesMirrorProtocol(request("2")), { protocol: FILES_MIRROR_PROTOCOL });
  for (const value of ["3", "0", "02", "2.0", "", "1,2", "two"]) {
    const { protocol, error } = filesMirrorProtocol(request(value));
    assert.equal(protocol, undefined, value);
    assert.equal(error?.status, 400, value);
    assert.match(JSON.parse(await error.text()).error, /Unsupported files mirror protocol/);
  }
});

async function readyDatabase(s, slug = "alpha") {
  const { tenant } = s.catalog[slug];
  const result = await s.m("filesStoreActions").provisionTenant.handler(s.ctx, { tenantId: tenant._id });
  assert.equal(result.status, "ready", JSON.stringify(result));
  return s.store.rows("filesStoreDatabases").find(row => row.tenantId === tenant._id);
}

async function issueToken(s, slug = "alpha") {
  const { machine } = s.catalog[slug];
  const agentAuth = s.m("agentAuth");
  const token = `machine-token-${slug}-${Math.random().toString(16).slice(2)}`;
  await s.store.db.patch(machine._id, { authTokenHash: await agentAuth.hashToken(token) });
  return token;
}

const credentialsRequest = token => new Request("https://example.convex.site/api/filesStoreCredentials", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
async function credentials(s, token, slug = "alpha", machineOverride = {}) {
  const { machine, tenant } = s.catalog[slug];
  const response = await s.m("filesStoreHttp").filesStoreCredentials(s.ctx, { machineId: machine._id, tenantId: tenant._id, ...machineOverride }, credentialsRequest(token));
  if (response instanceof Response) return { status: response.status, body: JSON.parse(await response.text()) };
  return { status: 200, body: response };
}

test("provisioning creates and migrates one database per workspace, only for workspaces with files and under the cap", async t => {
  const s = setup({ env: { ...TURSO_ENV, TURSO_MAX_DATABASES: "2" } });
  t.after(s.done);
  const row = await readyDatabase(s);
  assert.equal(row.dbName, `driveos-test-${s.catalog.alpha.tenant._id}`);
  assert.match(row.hostname, new RegExp(`^${row.dbName}-frmwrkd\\.`));
  assert.equal(row.schemaVersion, LATEST);
  assert.equal(row.claimToken, undefined);
  assert.equal(s.turso.query(row.dbName, "SELECT COUNT(*) AS n FROM schema_migrations")[0].n, LATEST);
  assert.equal((await s.m("filesStoreActions").provisionTenant.handler(s.ctx, { tenantId: s.catalog.alpha.tenant._id })).status, "ready");
  const empty = s.store.add("tenants", { name: "empty", slug: "empty", createdAt: 1 });
  assert.deepEqual(await s.m("filesStoreActions").provisionTenant.handler(s.ctx, { tenantId: empty._id }), { status: "ineligible", reason: "no_files" });
  await readyDatabase(s, "beta");
  const third = s.store.add("tenants", { name: "third", slug: "third", createdAt: 1 });
  s.store.add("files", { ...s.catalog.alpha.files[0], tenantId: third._id });
  assert.deepEqual(await s.m("filesStoreActions").provisionTenant.handler(s.ctx, { tenantId: third._id }), { status: "ineligible", reason: "database_cap" });
  // A failure is recorded without secrets and backs off for five minutes.
  const fourth = s.store.add("tenants", { name: "fourth", slug: "fourth", createdAt: 1 });
  s.turso.fault(url => url.pathname.endsWith("/databases"), () => s.turso.response(500, { error: `boom ${TURSO_ENV.TURSO_API_TOKEN}` }));
  const restoreCap = withEnv({ TURSO_MAX_DATABASES: "5" });
  try {
    s.store.add("files", { ...s.catalog.alpha.files[0], tenantId: fourth._id });
    const failed = await s.m("filesStoreActions").provisionTenant.handler(s.ctx, { tenantId: fourth._id });
    assert.equal(failed.status, "failed");
    const failedRow = s.store.rows("filesStoreDatabases").find(r => r.tenantId === fourth._id);
    assert.equal(failedRow.status, "failed");
    assert.equal(failedRow.lastError.includes(TURSO_ENV.TURSO_API_TOKEN), false);
    assert.deepEqual(await s.m("filesStoreActions").provisionTenant.handler(s.ctx, { tenantId: fourth._id }), { status: "ineligible", reason: "backoff" });
  } finally { restoreCap(); }
  // Convex mode never provisions.
  const restore = withEnv({ FILES_BACKEND: "convex" });
  try { assert.deepEqual(await s.m("filesStoreActions").provisionTenant.handler(s.ctx, { tenantId: third._id }), { status: "backend_convex" }); }
  finally { restore(); }
});

test("the credentials route mints a 60-minute token for the caller's own database only", async t => {
  const s = setup();
  t.after(s.done);
  const alphaDb = await readyDatabase(s);
  const betaDb = await readyDatabase(s, "beta");
  const token = await issueToken(s);
  const before = Date.now();
  const { status, body } = await credentials(s, token);
  assert.equal(status, 200);
  assert.equal(body.mode, "dual");
  assert.equal(body.mirrorProtocol, FILES_MIRROR_PROTOCOL, "agents mirror only when the backend names their protocol");
  assert.equal(body.database.url, `https://${alphaDb.hostname}`);
  assert.equal(body.database.schemaVersion, LATEST);
  assert.ok(body.database.expiresAt >= before + 59 * 60_000 - 1000 && body.database.expiresAt <= Date.now() + 59 * 60_000);
  const jwt = decodeFakeJwt(body.database.token);
  assert.equal(jwt.exp - jwt.iat, 3600);
  assert.equal(jwt.db, alphaDb.dbName);
  // The token opens its own database and nothing else.
  const call = host => s.turso.fetch(`https://${host}/v2/pipeline`, { method: "POST", headers: { Authorization: `Bearer ${body.database.token}` },
    body: JSON.stringify({ requests: [{ type: "execute", stmt: { sql: "SELECT 1", args: [] } }, { type: "close" }] }), redirect: "manual" });
  assert.equal((await call(alphaDb.hostname)).status, 200);
  assert.equal((await call(betaDb.hostname)).status, 401);
  assert.equal(s.store.log.some(entry => JSON.stringify(entry).includes(body.database.token)), false, "the token is never written to Convex");
});

test("revoked, removed, foreign and re-issued machine tokens get 401", async t => {
  const s = setup();
  t.after(s.done);
  await readyDatabase(s);
  const token = await issueToken(s);
  const { machine } = s.catalog.alpha;
  assert.equal((await credentials(s, token, "alpha", { tenantId: s.catalog.beta.tenant._id })).status, 401, "wrong workspace");
  assert.equal((await credentials(s, "some-other-token")).status, 401, "re-issued (rotated) token hash");
  await s.store.db.patch(machine._id, { authTokenHash: undefined });
  assert.equal((await credentials(s, token)).status, 401, "revoked");
  const fresh = await issueToken(s);
  await s.store.db.delete(machine._id);
  const removed = await credentials(s, fresh);
  assert.equal(removed.status, 401, "removed");
  assert.equal(JSON.stringify(removed.body).includes("fake."), false);
});

test("a machine revoked while the token is minted gets 401 and the minted token is discarded", async t => {
  const s = setup();
  t.after(s.done);
  await readyDatabase(s);
  const token = await issueToken(s);
  const { machine } = s.catalog.alpha;
  s.turso.fault(url => url.pathname.endsWith("/auth/tokens"), () => {
    s.store.raw(machine._id).authTokenHash = undefined; // revoke during the mint
    return s.turso.response(200, { jwt: SENTINEL });
  });
  const result = await credentials(s, token);
  assert.equal(result.status, 401);
  assert.equal(JSON.stringify(result.body).includes(SENTINEL), false);
});

test("databases that are not ready keep agents on Convex; provisioning is scheduled only when eligible", async t => {
  const s = setup();
  t.after(s.done);
  const token = await issueToken(s);
  let result = await credentials(s, token);
  assert.deepEqual(result.body, { success: true, mode: "convex", reason: "provisioning", retryAfterSeconds: 300 });
  assert.deepEqual(s.scheduled.map(call => call.name), ["filesStoreActions.provisionTenant"]);
  const row = s.store.add("filesStoreDatabases", { tenantId: s.catalog.alpha.tenant._id, dbName: `driveos-test-${s.catalog.alpha.tenant._id}`, group: "default",
    hostname: `driveos-test-${s.catalog.alpha.tenant._id}-frmwrkd.turso.io`, status: "migrating", schemaVersion: 0, claimToken: "c", claimExpiresAt: Date.now() + 60_000, createdAt: 1, updatedAt: 1 });
  s.scheduled.length = 0;
  result = await credentials(s, token);
  assert.equal(result.body.reason, "migrating");
  assert.equal(s.scheduled.length, 0, "a live claim is not disturbed");
  await s.store.db.patch(row._id, { status: "ready", schemaVersion: 0, claimToken: undefined, claimExpiresAt: undefined });
  result = await credentials(s, token);
  assert.equal(result.body.mode, "convex", "an outdated schema version gets no credentials");
  // A workspace without files is never provisioned (open sign-up).
  const bare = s.store.add("tenants", { name: "bare", slug: "bare", createdAt: 1 });
  const bareMachine = s.store.add("machines", { tenantId: bare._id, name: "bare", ownerId: "o", agentVersion: "1.2.6", platform: "win32", lastSeenAt: 1, status: "online", createdAt: 1,
    authTokenHash: await s.m("agentAuth").hashToken("bare-token") });
  s.scheduled.length = 0;
  const response = await s.m("filesStoreHttp").filesStoreCredentials(s.ctx, { machineId: bareMachine._id, tenantId: bare._id }, credentialsRequest("bare-token"));
  assert.equal(response.mode, "convex");
  assert.equal(s.scheduled.length, 0);
  // PR C (fail closed): convex mode does exactly one indexed registry read,
  // with Turso configured or not, because a workspace switched to Turso stays
  // there whatever FILES_BACKEND or the Turso settings say (filesBackend.tenantFilesMode).
  for (const env of [{ FILES_BACKEND: undefined, TURSO_ORG: undefined }, { FILES_BACKEND: undefined }]) {
    const restore = withEnv(env);
    try {
      s.store.log.length = 0;
      assert.deepEqual((await credentials(s, token)).body, { success: true, mode: "convex", reason: "backend_convex" });
      assert.deepEqual(s.store.log.filter(entry => entry[1] === "filesStoreDatabases").map(entry => entry[0]), ["query"], JSON.stringify(env));
    } finally { restore(); }
  }
  // A rate limit answers 429.
  limitResult = { ok: false, retryAfter: 120_000 };
  assert.equal((await credentials(s, token)).status, 429);
});

test("Platform API failures keep agents on Convex and never return 500 or leak secrets", async t => {
  const s = setup();
  t.after(s.done);
  await readyDatabase(s);
  const token = await issueToken(s);
  s.turso.fault(url => url.pathname.endsWith("/auth/tokens"), () => s.turso.response(503, `upstream ${TURSO_ENV.TURSO_API_TOKEN}`));
  const result = await credentials(s, token);
  assert.deepEqual(result.body, { success: true, mode: "convex", reason: "unavailable", retryAfterSeconds: 300 });
  const restore = withEnv({ TURSO_DB_PREFIX: "Bad Prefix" });
  try { assert.equal((await credentials(s, token)).body.reason, "unavailable", "invalid config is not_configured"); }
  finally { restore(); }
  const config = s.m("filesStoreConfig");
  assert.equal(config.filesStoreConfig({ ...TURSO_ENV, TURSO_DB_PREFIX: "x" }).ok, false);
  assert.equal(config.filesStoreConfig({ ...TURSO_ENV, TURSO_AGENT_TOKEN_MINUTES: "1000" }).config.agentTokenMinutes, 240);
  assert.equal(config.filesStoreConfig({ ...TURSO_ENV, TURSO_AGENT_TOKEN_MINUTES: "1" }).config.agentTokenMinutes, 15);
});

test("revoking or removing a machine rotates that workspace's tokens only when a ready database exists", async t => {
  const s = setup();
  t.after(s.done);
  const agentAuth = s.m("agentAuth");
  const { tenant, machine } = s.catalog.alpha;
  const admin = s.store.add("teamMembers", { tenantId: tenant._id, name: "Admin", email: "admin@driveos.test", role: "admin", createdAt: 1 });
  const user = s.store.add("users", { tenantId: tenant._id, email: "admin@driveos.test", teamMemberId: admin._id });
  s.ctx.identity = { subject: `${user._id}|session` };
  await agentAuth.revokeMachineToken.handler(s.ctx, { machineId: machine._id });
  assert.equal(s.scheduled.length, 0, "no database, no rotation");
  const row = await readyDatabase(s);
  await agentAuth.revokeMachineToken.handler(s.ctx, { machineId: machine._id });
  assert.deepEqual(s.scheduled.map(call => [call.name, call.args]), [["filesStoreActions.rotateTenantCredentials", { tenantId: tenant._id, attempt: 0 }]]);
  // Rotation invalidates earlier tokens for this database only.
  const before = decodeFakeJwt((await s.m("filesStoreProvision").databaseClient(s.m("filesStoreConfig").filesStoreConfig().config, row)).token);
  const [ran] = await s.drain();
  assert.equal(ran.result.status, "rotated");
  assert.equal(s.turso.database(row.dbName).generation, before.gen + 1);
  const restore = withEnv({ FILES_BACKEND: "convex" });
  try {
    await agentAuth.revokeMachineToken.handler(s.ctx, { machineId: machine._id });
    assert.equal(s.scheduled.length, 0, "convex mode never rotates");
  } finally { restore(); }
});

test("filesMirrorStatus validates strictly and marks the workspace dirty in dual mode", async t => {
  const s = setup();
  t.after(s.done);
  const route = s.m("filesStoreHttp").filesMirrorStatus;
  const machine = { tenantId: s.catalog.alpha.tenant._id };
  for (const body of [{}, { unmirroredRows: 0, reason: "timeout" }, { unmirroredRows: 1.5, reason: "timeout" }, { unmirroredRows: 10_000_001, reason: "timeout" },
    { unmirroredRows: 1, reason: "other" }, { unmirroredRows: 1, reason: "timeout", extra: 1 }, null, [1]]) {
    const response = await route(s.ctx, body, machine);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  const row = await readyDatabase(s);
  assert.deepEqual(await route(s.ctx, { unmirroredRows: 3, reason: "network" }, machine), { success: true });
  assert.equal(s.store.raw(row._id).mirrorDirtyReason, "agent_mirror_failed");
  assert.equal(s.m("filesStore").needsBackfill(s.store.raw(row._id)), true);
});

test("a sentinel token never reaches console output, Convex writes or error text", async t => {
  const s = setup();
  t.after(s.done);
  const captured = [];
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const key of Object.keys(original)) console[key] = (...args) => captured.push(args.map(String).join(" "));
  t.after(() => Object.assign(console, original));
  s.turso.fault(url => url.pathname.endsWith("/auth/tokens"), () => s.turso.response(200, { jwt: SENTINEL }), { once: false });
  const errors = [];
  // The sentinel is not a valid fake token, so migrations fail with 401: the
  // failure text must still not contain it.
  const provisioned = await s.m("filesStoreProvision").provisionTenantDatabase(s.ctx, s.catalog.alpha.tenant._id, { sleep: async () => {}, migrateDeadlineMs: 50 })
    .catch(error => { errors.push(String(error?.stack ?? error)); return null; });
  errors.push(JSON.stringify(provisioned));
  const db = s.store.rows("filesStoreDatabases")[0];
  assert.equal(provisioned.status, "failed");
  assert.equal(db.status, "failed");
  await s.store.db.patch(db._id, { status: "ready", schemaVersion: LATEST, lastError: undefined });
  const token = await issueToken(s);
  const ok = await credentials(s, token);
  assert.equal(ok.body.database.token, SENTINEL, "the agent receives the token once, in the response");
  const machineId = s.catalog.alpha.machine._id;
  s.store.raw(machineId).authTokenHash = undefined;
  const denied = await credentials(s, token);
  const status = await s.m("filesStore").status.handler(s.ctx, {});
  const everything = JSON.stringify([captured, errors, s.store.log, s.store.rows("filesStoreDatabases"), status, denied]);
  assert.equal(everything.includes(SENTINEL), false);
});
