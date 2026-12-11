import assert from "node:assert/strict";
import { createFakeTurso } from "./fake-turso.mjs";
import { createCtx, createDb, createLoader, seedCatalog, TURSO_ENV, withEnv } from "./convex-harness.mjs";

// Shared fixture for the PR B "turso" mode tests: real Convex handlers on an
// in-memory database with a fake Turso, two workspaces, and helpers to switch
// one of them to Turso and to call the agent routes the way http.ts does.
/** Results the rate-limit stub returns; tests flip them. */
export const limits = { filesRead: { ok: true } };
export const rateLimitsStub = {
  rateLimiter: { limit: async () => ({ ok: true }) },
  checkFilesStoreCredentialsLimit: { handler: async () => ({ ok: true }) },
  checkAgentRateLimit: { handler: async () => ({ ok: true }) },
  checkFilesReadLimit: { handler: async () => limits.filesRead },
};
export const TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");
export const DEPLOYMENT = "nautical-giraffe-891";
export const TURSO_MODE_ENV = { ...TURSO_ENV, FILES_BACKEND: "turso", FILES_STORE_TOKEN_KEY: TOKEN_KEY, CONVEX_CLOUD_URL: `https://${DEPLOYMENT}.convex.cloud` };

export function setup({ env = TURSO_MODE_ENV, filesPerDrive = 4, stubs = {}, tenants } = {}) {
  const restore = withEnv(env);
  const loader = createLoader({ stubs: { "./rateLimits": rateLimitsStub, ...stubs } });
  const store = createDb();
  const catalog = seedCatalog(store, { filesPerDrive, ...(tenants ? { tenants } : {}) });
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

// ---- Agent writes in "turso" mode (catalogWrites) ---------------------------

/** The internal-call arguments http.ts builds from an agent body (convex/agentArgs.ts, as http.ts's scoped()). */
export function agentArgs(s, slug, body) {
  const { tenant, machine } = s.catalog[slug];
  return { ...s.m("agentArgs").scopedAgentArgs(body, { tenantId: tenant._id }), machineId: machine._id };
}

/** What http.ts does for the three catalog routes, without the router. */
export async function agent(s, route, slug, body) {
  const { tenant, machine } = s.catalog[slug];
  const args = agentArgs(s, slug, body);
  const files = s.m("files"), writes = s.m("catalogWrites");
  let result;
  if (route === "uploadBatch") {
    result = await files.uploadBatch.handler(s.ctx, args);
    if (result?.redirect === "turso") result = await writes.tursoUploadBatch(s.ctx, { scanSessionId: body.scanSessionId, machineId: machine._id,
      driveId: body.driveId, tenantId: tenant._id, catalogReceiptProtocol: body.catalogReceiptProtocol, files: body.files });
  } else if (route === "getCatalogReceipts") {
    result = await files.getCatalogReceipts.handler(s.ctx, args);
    if (result?.redirect === "turso") result = await writes.tursoCatalogReceipts(s.ctx, { scanSessionId: body.scanSessionId, machineId: machine._id,
      driveId: body.driveId, tenantId: tenant._id, files: body.files });
  } else {
    result = await files.reportMissingFiles.handler(s.ctx, args);
    if (result?.redirect === "turso") result = await writes.tursoReportMissingFiles(s.ctx, { scanSessionId: body.scanSessionId, machineId: machine._id,
      driveId: body.driveId, tenantId: tenant._id, files: body.files });
  }
  if (result instanceof Response) return { status: result.status, retryAfter: result.headers.get("Retry-After"), body: JSON.parse(await result.text()) };
  return { status: 200, body: result };
}

export const media = (n, patch = {}) => ({ path: `D:/alpha/new-${n}.mov`, name: `new-${n}.mov`, extension: "mov", sizeBytes: 3_000_000 + n,
  createdAtFile: 1_733_000_000_000.25, modifiedAtFile: 1_733_000_000_999.75, quickHash: `nq${n}`, classification: "RAW", riskLevel: "red",
  isGenerated: false, isRaw: true, isFinal: false, isProjectFile: false, ...patch });

export function openSession(s, slug = "alpha") {
  const { tenant, machine, drive } = s.catalog[slug];
  return s.store.add("scanSessions", { tenantId: tenant._id, machineId: machine._id, driveId: drive._id, rootPath: drive.mountPath, startedAt: 1,
    status: "running", filesScanned: 0, bytesScanned: 0, errorsCount: 0, agentVersion: "1.2.6" })._id;
}


/** What http.ts does for pollPendingJobs / getJob / updateJobStatus: answer needFiles with a Turso read. */
export async function jobRoute(s, name, slug, body) {
  const { tenant } = s.catalog[slug];
  const args = agentArgs(s, slug, body);
  const cleanup = s.m("cleanup"), files = s.m("fileCatalog");
  const call = name === "getJob" ? a => cleanup.getJob.handler(s.ctx, a) : a => cleanup[name].handler(s.ctx, a);
  let result = await call(args);
  const needFiles = result && !Array.isArray(result) ? result.needFiles : undefined;
  if (Array.isArray(needFiles)) result = await call({ ...args, fileSnapshot: await files.tursoSnapshot(s.ctx, tenant._id, needFiles) });
  return { result, neededFiles: needFiles ?? null };
}

/** A signed-in dashboard member of workspace `slug`. */
export function signIn(s, slug, role = "editor") {
  const tenantId = s.tenantId(slug);
  const member = s.store.add("teamMembers", { tenantId, name: `${slug}-${role}`, email: `${slug}-${role}@driveos.test`, role, status: "active", createdAt: 1 });
  const user = s.store.add("users", { email: member.email, teamMemberId: member._id, tenantId });
  s.ctx.identity = { subject: `${user._id}|session` };
  return member;
}
