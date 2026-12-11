import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { filesBackend, markFilesMirrorDirty } from "./filesBackend";
import { filesStoreConfig } from "./filesStoreConfig";
import { toCloudFileRow, toFileRow } from "./filesStoreRows";
import { catalogAnalysisIsCurrent } from "./catalogAnalysis";
import { LATEST_SCHEMA_VERSION } from "../packages/shared/src/filesStore/migrations.generated";
import { tenantDatabaseName } from "../packages/shared/src/filesStore/platform";

// Registry, provisioning claims, credential checks and backfill/verify run
// state for the per-workspace Turso file store. No function here talks to
// Turso; actions do (filesStoreActions.ts, filesStoreJobs.ts, http routes).
// Nothing here stores a token or a file path.

const CLAIM_MS = 2 * 60_000;
const FAILED_RETRY_MS = 5 * 60_000;
const RUN_LEASE_MS = 3 * 60_000;
const MAX_RUN_STATE_BYTES = 512 * 1024;
const PAGE_BYTES = 4 * 1024 * 1024;

export async function registryRow(ctx: any, tenantId: string) {
  return await ctx.db.query("filesStoreDatabases").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).first();
}

export function needsBackfill(row: any) {
  return !row?.lastBackfillCompletedAt || row.mirrorDirtySince !== undefined || row.backfillInProgressRunId !== undefined;
}

function isReady(row: any) {
  return Boolean(row && row.status === "ready" && row.schemaVersion === LATEST_SCHEMA_VERSION && row.hostname);
}

function randomToken() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

async function provisionEligibility(ctx: any, tenantId: string, row: any, maxDatabases: number, now: number) {
  if (row) {
    if (isReady(row)) return { eligible: false, reason: "ready" };
    if (row.claimExpiresAt !== undefined && row.claimExpiresAt > now) return { eligible: false, reason: "busy" };
    if (row.status === "failed" && (row.lastAttemptAt ?? 0) + FAILED_RETRY_MS > now) return { eligible: false, reason: "backoff" };
    return { eligible: true, reason: "retry" };
  }
  // Sign-up is open: only workspaces that already hold catalog rows get a
  // database, and the registry is capped.
  const hasFiles = await ctx.db.query("files").withIndex("by_tenant_active", (q: any) => q.eq("tenantId", tenantId)).first();
  if (!hasFiles) return { eligible: false, reason: "no_files" };
  const count = (await ctx.db.query("filesStoreDatabases").take(maxDatabases + 1)).length;
  if (count >= maxDatabases) return { eligible: false, reason: "database_cap" };
  return { eligible: true, reason: "new" };
}

// Re-reads the machine row inside a transaction, like drives.authenticatedMachine.
// A removed, revoked, re-issued or foreign token gets nothing.
export const credentialScope = internalQuery({
  args: { machineId: v.string(), tenantId: v.string(), tokenHash: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("machines", args.machineId);
    const machine = id ? await ctx.db.get(id) : null;
    if (!machine || !args.tenantId || machine.tenantId !== args.tenantId || !machine.authTokenHash || machine.authTokenHash !== args.tokenHash)
      return { ok: false as const };
    const mode = filesBackend();
    if (mode.effective === "convex") return { ok: true as const, mode: "convex" as const };
    const config = filesStoreConfig();
    if (!config.ok) return { ok: true as const, mode: "dual" as const, configured: false };
    const row = await registryRow(ctx, args.tenantId);
    const eligibility = await provisionEligibility(ctx, args.tenantId, row, config.config.maxDatabases, Date.now());
    return {
      ok: true as const, mode: "dual" as const, configured: true,
      ready: isReady(row),
      database: row ? { status: row.status, schemaVersion: row.schemaVersion, dbName: row.dbName, hostname: row.hostname ?? null } : null,
      provisionEligible: eligibility.eligible,
    };
  },
});

// Claims the right to create or migrate one workspace's database for 2 minutes.
export const claimProvision = internalMutation({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => {
    if (filesBackend().effective !== "dual") return { status: "backend_convex" as const };
    const config = filesStoreConfig();
    if (!config.ok) return { status: "not_configured" as const };
    const tenantDocId = ctx.db.normalizeId("tenants", args.tenantId);
    if (!tenantDocId || !(await ctx.db.get(tenantDocId))) return { status: "ineligible" as const, reason: "unknown_tenant" };
    let dbName: string;
    try { dbName = tenantDatabaseName(config.config.dbPrefix, args.tenantId); } catch { return { status: "ineligible" as const, reason: "invalid_name" }; }
    const now = Date.now();
    let row = await registryRow(ctx, args.tenantId);
    const eligibility = await provisionEligibility(ctx, args.tenantId, row, config.config.maxDatabases, now);
    if (!eligibility.eligible) {
      if (eligibility.reason === "ready") return { status: "ready" as const };
      if (eligibility.reason === "busy") return { status: "busy" as const };
      return { status: "ineligible" as const, reason: eligibility.reason };
    }
    if (row && row.dbName !== dbName) return { status: "ineligible" as const, reason: "prefix_changed" };
    const claimToken = randomToken();
    if (!row) {
      const id = await ctx.db.insert("filesStoreDatabases", {
        tenantId: args.tenantId, dbName, group: config.config.group, status: "provisioning", schemaVersion: 0,
        claimToken, claimExpiresAt: now + CLAIM_MS, lastAttemptAt: now, createdAt: now, updatedAt: now,
      });
      row = await ctx.db.get(id);
    } else {
      await ctx.db.patch(row._id, { claimToken, claimExpiresAt: now + CLAIM_MS, lastAttemptAt: now, updatedAt: now,
        status: row.hostname ? "migrating" : "provisioning" });
    }
    return { status: "claimed" as const, claimToken, dbName, group: row!.group, hostname: row!.hostname ?? null, schemaVersion: row!.schemaVersion };
  },
});

// Every provisioning step is fenced by the claim token.
export const recordProvisionStep = internalMutation({
  args: {
    tenantId: v.string(), claimToken: v.string(),
    status: v.union(v.literal("migrating"), v.literal("ready"), v.literal("failed")),
    hostname: v.optional(v.string()), schemaVersion: v.optional(v.number()), lastError: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await registryRow(ctx, args.tenantId);
    if (!row || row.claimToken !== args.claimToken) return { ok: false };
    const now = Date.now();
    const final = args.status !== "migrating";
    await ctx.db.patch(row._id, {
      status: args.status, updatedAt: now,
      ...(args.hostname !== undefined ? { hostname: args.hostname } : {}),
      ...(args.schemaVersion !== undefined ? { schemaVersion: args.schemaVersion } : {}),
      ...(args.status === "failed" ? { lastError: (args.lastError ?? "failed").slice(0, 200) } : args.status === "ready" ? { lastError: undefined } : {}),
      ...(final ? { claimToken: undefined, claimExpiresAt: undefined } : { claimExpiresAt: now + CLAIM_MS }),
    });
    return { ok: true };
  },
});

export const listRegistry = internalQuery({
  args: {},
  handler: async ctx => (await ctx.db.query("filesStoreDatabases").collect()).map(row => ({
    tenantId: row.tenantId, dbName: row.dbName, hostname: row.hostname ?? null, status: row.status, schemaVersion: row.schemaVersion,
  })),
});

export const tenantDatabase = internalQuery({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => {
    const row = await registryRow(ctx, args.tenantId);
    return row ? {
      tenantId: row.tenantId, dbName: row.dbName, hostname: row.hostname ?? null, status: row.status, schemaVersion: row.schemaVersion,
      ready: isReady(row), mirrorDirtySince: row.mirrorDirtySince ?? null, backfillInProgressRunId: row.backfillInProgressRunId ?? null,
    } : null;
  },
});

/** Revoking or removing a machine resets that workspace's database tokens. */
export async function scheduleTenantCredentialRotation(ctx: any, tenantId: string) {
  if (filesBackend().effective !== "dual") return;
  const row = await registryRow(ctx, tenantId);
  if (!row || row.status !== "ready" || !row.hostname) return;
  await ctx.scheduler.runAfter(0, internal.filesStoreActions.rotateTenantCredentials, { tenantId, attempt: 0 });
}

export const markMirrorFailed = internalMutation({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => { await markFilesMirrorDirty(ctx, args.tenantId, "agent_mirror_failed"); },
});

export const status = internalQuery({
  args: {},
  handler: async ctx => {
    const backend = filesBackend();
    const config = filesStoreConfig();
    const rows = await ctx.db.query("filesStoreDatabases").collect();
    const runs = [];
    for (const kind of ["backfill", "verify"] as const) for (const status of ["running", "completed", "failed"] as const) {
      const run = await ctx.db.query("filesStoreRuns").withIndex("by_kind_status", q => q.eq("kind", kind).eq("status", status)).order("desc").first();
      if (run) runs.push({ runId: run._id, kind, status, dryRun: run.dryRun, startedAt: run.startedAt, completedAt: run.completedAt ?? null });
    }
    return {
      backend, configured: config.ok, problems: config.ok ? [] : config.problems, latestSchemaVersion: LATEST_SCHEMA_VERSION,
      databases: rows.map(row => ({
        tenantId: row.tenantId, dbName: row.dbName, status: row.status, schemaVersion: row.schemaVersion, hasHostname: Boolean(row.hostname),
        needsBackfill: needsBackfill(row), mirrorDirtySince: row.mirrorDirtySince ?? null, mirrorDirtyReason: row.mirrorDirtyReason ?? null,
        lastBackfillCompletedAt: row.lastBackfillCompletedAt ?? null, lastVerify: row.lastVerify ?? null, lastError: row.lastError ?? null,
      })),
      runs,
    };
  },
});

// ---- Backfill and verify runs -------------------------------------------

async function resolveTenants(ctx: any, allow: string[] | undefined, skip: string[] | undefined) {
  const tenants = await ctx.db.query("tenants").collect();
  const find = (key: string) => tenants.find((t: any) => String(t._id) === key || t.slug === key);
  for (const key of [...(allow ?? []), ...(skip ?? [])]) if (!find(key)) throw new ConvexError(`Unknown workspace in tenant list: ${key}`);
  const skipped = new Set((skip ?? []).map(key => String(find(key)!._id)));
  const allowed = allow?.length ? new Set(allow.map(key => String(find(key)!._id))) : null;
  const selected = tenants.filter((t: any) => (!allowed || allowed.has(String(t._id))) && !skipped.has(String(t._id))).map((t: any) => String(t._id));
  return { tenantIds: selected.sort(), skippedTenantIds: [...skipped].sort() };
}

export const startBackfill = internalMutation({
  args: { dryRun: v.boolean(), tenants: v.optional(v.array(v.string())), skipTenants: v.optional(v.array(v.string())),
    pageSize: v.optional(v.number()), writeFactor: v.optional(v.number()) },
  handler: async (ctx, args) => {
    // A dry run only reads Convex, so it may run before dual mode is on; that
    // is how the owner gets the file count before choosing a Turso plan.
    if (!args.dryRun && filesBackend().effective !== "dual") throw new ConvexError("Backfill requires FILES_BACKEND=dual.");
    if (!args.dryRun && !filesStoreConfig().ok) throw new ConvexError("The Turso file store is not configured.");
    const running = await ctx.db.query("filesStoreRuns").withIndex("by_kind_status", q => q.eq("kind", "backfill").eq("status", "running")).first();
    if (running) throw new ConvexError(`Backfill ${running._id} is still running. Resume or cancel it first.`);
    const { tenantIds, skippedTenantIds } = await resolveTenants(ctx, args.tenants, args.skipTenants);
    const now = Date.now();
    const runId = await ctx.db.insert("filesStoreRuns", {
      kind: "backfill", status: "running", dryRun: args.dryRun, tenantIds, skippedTenantIds,
      position: { phase: "setup", tenantIndex: 0, ...(args.pageSize ? { pageSize: args.pageSize } : {}), ...(args.writeFactor ? { writeFactor: args.writeFactor } : {}) },
      startedAt: now, updatedAt: now, leaseExpiresAt: 0, totals: {}, report: {},
    });
    await ctx.scheduler.runAfter(0, internal.filesStoreJobs.backfill, { runId });
    return { runId, tenantIds, skippedTenantIds };
  },
});

export const startVerify = internalMutation({
  args: { tenants: v.optional(v.array(v.string())), skipTenants: v.optional(v.array(v.string())), pageSize: v.optional(v.number()) },
  handler: async (ctx, args) => {
    if (filesBackend().effective !== "dual") throw new ConvexError("Verify requires FILES_BACKEND=dual.");
    if (!filesStoreConfig().ok) throw new ConvexError("The Turso file store is not configured.");
    const running = await ctx.db.query("filesStoreRuns").withIndex("by_kind_status", q => q.eq("kind", "verify").eq("status", "running")).first();
    if (running) throw new ConvexError(`Verify ${running._id} is still running. Resume or cancel it first.`);
    const { tenantIds, skippedTenantIds } = await resolveTenants(ctx, args.tenants, args.skipTenants);
    const now = Date.now();
    const runId = await ctx.db.insert("filesStoreRuns", {
      kind: "verify", status: "running", dryRun: false, tenantIds, skippedTenantIds,
      position: { phase: "tenant", tenantIndex: 0, ...(args.pageSize ? { pageSize: args.pageSize } : {}) }, startedAt: now, updatedAt: now, leaseExpiresAt: 0, totals: {}, report: {},
    });
    await ctx.scheduler.runAfter(0, internal.filesStoreJobs.verify, { runId });
    return { runId, tenantIds, skippedTenantIds };
  },
});

export const resumeRun = internalMutation({
  args: { runId: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("filesStoreRuns", args.runId);
    const run = id ? await ctx.db.get(id) : null;
    if (!run) throw new ConvexError("Unknown run.");
    if (run.status === "completed" || run.status === "cancelled") throw new ConvexError(`Run is ${run.status}.`);
    if (run.status === "running" && run.leaseExpiresAt > Date.now()) return { resumed: false, reason: "a worker holds the lease" };
    await ctx.db.patch(run._id, { status: "running", error: undefined, leaseExpiresAt: 0, updatedAt: Date.now() });
    await ctx.scheduler.runAfter(0, run.kind === "backfill" ? internal.filesStoreJobs.backfill : internal.filesStoreJobs.verify, { runId: run._id });
    return { resumed: true };
  },
});

export const cancelRun = internalMutation({
  args: { runId: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("filesStoreRuns", args.runId);
    const run = id ? await ctx.db.get(id) : null;
    if (!run) throw new ConvexError("Unknown run.");
    if (run.status !== "running" && run.status !== "failed") return { cancelled: false };
    await ctx.db.patch(run._id, { status: "cancelled", leaseExpiresAt: 0, completedAt: Date.now(), updatedAt: Date.now() });
    if (run.kind === "backfill") for (const tenantId of run.tenantIds) {
      const row = await registryRow(ctx, tenantId);
      if (row?.backfillInProgressRunId === String(run._id)) await ctx.db.patch(row._id, { backfillInProgressRunId: undefined, updatedAt: Date.now() });
    }
    return { cancelled: true };
  },
});

export const runStatus = internalQuery({
  args: { runId: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("filesStoreRuns", args.runId);
    const run = id ? await ctx.db.get(id) : null;
    if (!run) return null;
    const { lease: _lease, ...position } = run.position ?? {};
    return {
      runId: run._id, kind: run.kind, status: run.status, dryRun: run.dryRun, tenantIds: run.tenantIds, skippedTenantIds: run.skippedTenantIds,
      phase: position.phase, tenantIndex: position.tenantIndex, startedAt: run.startedAt, updatedAt: run.updatedAt,
      completedAt: run.completedAt ?? null, totals: run.totals, report: run.report, error: run.error ?? null,
    };
  },
});

function boundedState(position: any, totals: any, report: any) {
  const size = JSON.stringify({ position, totals, report }).length;
  if (size > MAX_RUN_STATE_BYTES) throw new ConvexError(`Run state exceeds ${MAX_RUN_STATE_BYTES} bytes.`);
}

export const claimRunLease = internalMutation({
  args: { runId: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("filesStoreRuns", args.runId);
    const run = id ? await ctx.db.get(id) : null;
    if (!run || run.status !== "running") return { ok: false as const, reason: run ? run.status : "missing" };
    const now = Date.now();
    if (run.leaseExpiresAt > now) return { ok: false as const, reason: "leased" };
    const lease = randomToken();
    await ctx.db.patch(run._id, { leaseExpiresAt: now + RUN_LEASE_MS, position: { ...run.position, lease }, updatedAt: now });
    const { lease: _old, ...position } = run.position ?? {};
    return { ok: true as const, lease, run: { ...run, position } };
  },
});

export const saveRunProgress = internalMutation({
  args: { runId: v.string(), lease: v.string(), position: v.any(), totals: v.any(), report: v.any(), release: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("filesStoreRuns", args.runId);
    const run = id ? await ctx.db.get(id) : null;
    if (!run || run.status !== "running" || run.position?.lease !== args.lease) return { ok: false };
    boundedState(args.position, args.totals, args.report);
    const now = Date.now();
    await ctx.db.patch(run._id, { position: { ...args.position, lease: args.lease }, totals: args.totals, report: args.report, updatedAt: now,
      leaseExpiresAt: args.release ? 0 : now + RUN_LEASE_MS });
    return { ok: true };
  },
});

export const finishRun = internalMutation({
  args: { runId: v.string(), lease: v.string(), status: v.union(v.literal("completed"), v.literal("failed")),
    totals: v.any(), report: v.any(), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("filesStoreRuns", args.runId);
    const run = id ? await ctx.db.get(id) : null;
    if (!run || run.status !== "running" || run.position?.lease !== args.lease) return { ok: false };
    boundedState(run.position, args.totals, args.report);
    const now = Date.now();
    const { lease: _lease, ...position } = run.position ?? {};
    await ctx.db.patch(run._id, { status: args.status, totals: args.totals, report: args.report, position, leaseExpiresAt: 0,
      completedAt: now, updatedAt: now, ...(args.error ? { error: args.error.slice(0, 200) } : {}) });
    return { ok: true };
  },
});

// Starts one workspace's reconcile pass. Marks set after this point require
// another pass; rows mirrored after passStartedAt are never swept.
export const beginTenantBackfill = internalMutation({
  args: { tenantId: v.string(), runId: v.string() },
  handler: async (ctx, args) => {
    const row = await registryRow(ctx, args.tenantId);
    if (!isReady(row)) return { ok: false as const };
    const now = Date.now();
    await ctx.db.patch(row._id, { backfillInProgressRunId: args.runId, mirrorDirtySince: undefined, mirrorDirtyReason: undefined, updatedAt: now });
    return { ok: true as const, passStartedAt: now };
  },
});

export const finishTenantBackfill = internalMutation({
  args: { tenantId: v.string(), runId: v.string() },
  handler: async (ctx, args) => {
    const row = await registryRow(ctx, args.tenantId);
    if (!row || row.backfillInProgressRunId !== args.runId) return { ok: false };
    const now = Date.now();
    await ctx.db.patch(row._id, { lastBackfillCompletedAt: now, lastBackfillRunId: args.runId, backfillInProgressRunId: undefined, updatedAt: now });
    return { ok: true, needsBackfill: row.mirrorDirtySince !== undefined };
  },
});

export const recordVerifyResult = internalMutation({
  args: { tenantId: v.string(), runId: v.string(), verdict: v.string() },
  handler: async (ctx, args) => {
    const row = await registryRow(ctx, args.tenantId);
    if (row) await ctx.db.patch(row._id, { lastVerify: { runId: args.runId, at: Date.now(), verdict: args.verdict }, updatedAt: Date.now() });
  },
});

export const tenantFileCounts = internalQuery({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => {
    const any = await ctx.db.query("files").withIndex("by_tenant_active", q => q.eq("tenantId", args.tenantId)).first();
    const cloud = await ctx.db.query("cloudFiles").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).first();
    return { hasFiles: Boolean(any), hasCloudFiles: Boolean(cloud) };
  },
});

// Pages one workspace's files (all deletedAt values), or the legacy rows that
// have no tenantId when tenantId is omitted, already mapped to Turso rows.
export const pageFiles = internalQuery({
  args: { tenantId: v.optional(v.string()), cursor: v.union(v.string(), v.null()), numItems: v.number(), syncedAt: v.number() },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("files").withIndex("by_tenant_active", q => q.eq("tenantId", args.tenantId))
      .paginate({ cursor: args.cursor, numItems: Math.min(500, Math.max(1, args.numItems)), maximumBytesRead: PAGE_BYTES } as any);
    return {
      isDone: page.isDone, continueCursor: page.continueCursor,
      rows: page.page.map(doc => ({ row: toFileRow(doc, args.syncedAt), tenantId: doc.tenantId ?? null })),
    };
  },
});

export const pageCloudFiles = internalQuery({
  args: { tenantId: v.optional(v.string()), cursor: v.union(v.string(), v.null()), numItems: v.number(), syncedAt: v.number() },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("cloudFiles").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId))
      .paginate({ cursor: args.cursor, numItems: Math.min(500, Math.max(1, args.numItems)), maximumBytesRead: PAGE_BYTES } as any);
    return {
      isDone: page.isDone, continueCursor: page.continueCursor,
      rows: page.page.map(doc => ({ row: toCloudFileRow(doc, args.syncedAt), tenantId: doc.tenantId ?? null })),
    };
  },
});

export const driveTenants = internalQuery({
  args: { driveIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const out: Record<string, string | null> = {};
    for (const driveId of args.driveIds.slice(0, 1000)) {
      const id = ctx.db.normalizeId("drives", driveId);
      const drive = id ? await ctx.db.get(id) : null;
      out[driveId] = drive?.tenantId ?? null;
    }
    return out;
  },
});

export const cloudConnectionTenants = internalQuery({
  args: { connectionIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const out: Record<string, string | null> = {};
    for (const connectionId of args.connectionIds.slice(0, 1000)) {
      const id = ctx.db.normalizeId("cloudConnections", connectionId);
      const connection = id ? await ctx.db.get(id) : null;
      out[connectionId] = connection?.tenantId ?? null;
    }
    return out;
  },
});

export const existingIds = internalQuery({
  args: { table: v.union(v.literal("files"), v.literal("cloudFiles")), ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const present: string[] = [];
    for (const raw of args.ids.slice(0, 1000)) {
      const id = ctx.db.normalizeId(args.table, raw);
      if (id && await ctx.db.get(id)) present.push(raw);
    }
    return present;
  },
});

export const fileRowsByIds = internalQuery({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const out = [];
    for (const raw of args.ids.slice(0, 500)) {
      const id = ctx.db.normalizeId("files", raw);
      const doc = id ? await ctx.db.get(id) : null;
      if (doc) out.push({ row: toFileRow(doc, 0), tenantId: doc.tenantId ?? null });
    }
    return out;
  },
});

export const verifyActivity = internalQuery({
  args: { tenantId: v.string(), since: v.number() },
  handler: async (ctx, args) => {
    const sessions = await ctx.db.query("scanSessions").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).order("desc").take(200);
    const recent = sessions.filter(session => session.startedAt >= args.since);
    const row = await registryRow(ctx, args.tenantId);
    return {
      scanDriveIds: [...new Set(recent.map(session => session.driveId ?? ""))],
      mirrorDirtySince: row?.mirrorDirtySince ?? null,
    };
  },
});

export const publishedClusters = internalQuery({
  args: { tenantId: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const state = await ctx.db.query("analysisState").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).first();
    if (!catalogAnalysisIsCurrent(state)) return { current: false, isDone: true, continueCursor: null, clusters: [] };
    const page = await ctx.db.query("duplicateClusters").withIndex("by_tenant_status_wasted", q => q.eq("tenantId", args.tenantId).eq("status", "open"))
      .paginate({ cursor: args.cursor, numItems: 500 });
    return {
      current: true, isDone: page.isDone, continueCursor: page.continueCursor,
      clusters: page.page.map(cluster => ({ id: String(cluster._id), key: `${cluster.type}:${cluster.hashKey}`, fileCount: cluster.fileCount })),
    };
  },
});
