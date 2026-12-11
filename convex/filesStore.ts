import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { filesBackend, isTursoPrimary, markFilesMirrorDirty, tenantFilesMode } from "./filesBackend";
import { filesStoreConfig, LOOPBACK_HOSTS } from "./filesStoreConfig";
import { toCloudFileRow, toFileRow } from "./filesStoreRows";
import { analysisStateForTenant, catalogAnalysisIsCurrent, catalogGeneration } from "./catalogAnalysis";
import { deleteTenantTokens, tokenKeyStatus } from "./filesStoreTokens";
import { DRIVE_IDENTITY_VERSION } from "./drives";
import { requestCatalogEngineAnalysis } from "./scans";
import { bumpCatalogVersion } from "./catalogOutboxQueue";
import { jsonToConvex } from "convex/values";
import { differingFields, validateCloudFileRow, validateFileRow, type CloudFileRow, type FileRow } from "../packages/shared/src/filesStore/rows";
import { isCatalogId } from "../packages/shared/src/filesStore/catalog";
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

export function isReady(row: any) {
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
    // D2: in "turso" mode only Convex server code writes to Turso. Agents get
    // no token; agents up to 1.2.6 treat backend_convex as "do not mirror".
    if (await tenantFilesMode(ctx, args.tenantId) === "turso") return { ok: true as const, mode: "convex" as const, writer: "server" as const };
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
      primary: row.primary ?? null, writeFreeze: row.writeFreeze ?? null,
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

/**
 * Records one database token reset that reached the Turso call. The most
 * recently started attempt and the most recently started success are kept
 * separately, so an older attempt that finishes late never replaces a newer
 * one. Nothing is recorded if the workspace's database changed meanwhile.
 */
export const recordRotation = internalMutation({
  args: { tenantId: v.string(), dbName: v.string(), startedAt: v.number(), finishedAt: v.number(), attempt: v.number(), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const row = await registryRow(ctx, args.tenantId);
    if (!row || row.dbName !== args.dbName) return { recorded: false };
    const attempt = { startedAt: args.startedAt, finishedAt: args.finishedAt, attempt: args.attempt };
    const patch: Record<string, unknown> = {};
    if (!row.lastRotation || args.startedAt >= row.lastRotation.startedAt)
      patch.lastRotation = args.error === undefined ? { ...attempt, status: "rotated" } : { ...attempt, status: "failed", error: args.error.slice(0, 200) };
    if (args.error === undefined && (!row.lastRotationSuccess || args.startedAt >= row.lastRotationSuccess.startedAt)) patch.lastRotationSuccess = attempt;
    if (Object.keys(patch).length) await ctx.db.patch(row._id, { ...patch, updatedAt: Date.now() });
    return { recorded: true };
  },
});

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
    for (const kind of ["backfill", "verify", "reverse", "purge"] as const) for (const status of ["running", "completed", "failed"] as const) {
      const run = await ctx.db.query("filesStoreRuns").withIndex("by_kind_status", q => q.eq("kind", kind).eq("status", status)).order("desc").first();
      if (run) runs.push({ runId: run._id, kind, status, dryRun: run.dryRun, startedAt: run.startedAt, completedAt: run.completedAt ?? null });
    }
    const outbox = [];
    for (const row of rows) if (isTursoPrimary(row)) {
      const pending = await ctx.db.query("catalogOutbox").withIndex("by_tenant_created", q => q.eq("tenantId", row.tenantId)).take(101);
      outbox.push({ tenantId: row.tenantId, pending: Math.min(pending.length, 100), more: pending.length > 100,
        stuck: pending.filter(entry => entry.stuckAt !== undefined).length });
    }
    return {
      backend, configured: config.ok, problems: config.ok ? [] : config.problems, latestSchemaVersion: LATEST_SCHEMA_VERSION,
      tokenKey: tokenKeyStatus(),
      databases: rows.map(row => ({
        tenantId: row.tenantId, dbName: row.dbName, status: row.status, schemaVersion: row.schemaVersion, hasHostname: Boolean(row.hostname),
        needsBackfill: needsBackfill(row), mirrorDirtySince: row.mirrorDirtySince ?? null, mirrorDirtyReason: row.mirrorDirtyReason ?? null,
        lastBackfillCompletedAt: row.lastBackfillCompletedAt ?? null, lastVerify: row.lastVerify ?? null, lastError: row.lastError ?? null,
        primary: row.primary ?? null, cutoverAt: row.cutoverAt ?? null, writeFreeze: row.writeFreeze ?? null,
        convexPurge: row.convexPurge ?? null, lastRotation: row.lastRotation ?? null, lastRotationSuccess: row.lastRotationSuccess ?? null,
      })),
      outbox,
      runs,
    };
  },
});

// ---- Switching a workspace to Turso (PR B, D1) --------------------------

/** First agent release that always sends catalogReceiptProtocol 1 with a driveId (a793d89, desktop-v1.2.2). */
export const MIN_TURSO_AGENT_VERSION = "1.2.2";
const CUTOVER_VERIFY_MAX_AGE_MS = 30 * 60_000;
const ACTIVE_MACHINE_WINDOW_MS = 30 * 24 * 60 * 60_000;
const MAX_CUTOVER_SCAN = 20_000;
const ACTIVE_QUARANTINE_STATUSES = new Set(["quarantined", "pending_restore", "pending_purge"]);

/** This deployment's name from CONVEX_CLOUD_URL (nothing secret): "nautical-giraffe-891", or host:port for a self-hosted backend. */
export function deploymentName(env: Record<string, string | undefined> = process.env): string {
  try {
    const host = new URL(env.CONVEX_CLOUD_URL ?? "").host;
    return /^([a-z0-9-]+)\.convex\.cloud$/.exec(host)?.[1] ?? host;
  } catch { return ""; }
}

export const deploymentIdentity = internalQuery({
  args: {},
  handler: async () => {
    const name = deploymentName();
    let host = "";
    try { host = new URL(process.env.CONVEX_CLOUD_URL ?? "").hostname; } catch { /* missing */ }
    return { name, kind: host.endsWith(".convex.cloud") ? "cloud" : LOOPBACK_HOSTS.includes(host) ? "local" : "other" };
  },
});

export function agentVersionAtLeast(version: unknown, minimum: string): boolean {
  const parse = (text: unknown) => typeof text === "string" && /^\d+\.\d+\.\d+/.test(text) ? text.split(/[.-]/).slice(0, 3).map(Number) : null;
  const a = parse(version), b = parse(minimum)!;
  if (!a) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

export type RunKind = "backfill" | "verify" | "reverse" | "purge";

export async function runningRunFor(ctx: any, tenantId: string, kinds: RunKind[]) {
  for (const kind of kinds) {
    const runs = await ctx.db.query("filesStoreRuns").withIndex("by_kind_status", (q: any) => q.eq("kind", kind).eq("status", "running")).take(20);
    const run = runs.find((candidate: any) => candidate.tenantIds.includes(tenantId));
    if (run) return run;
  }
  return null;
}

/** Every failed switch check, numbered as in RUNBOOK.md. Empty means the switch may run. */
export async function cutoverFailures(ctx: any, tenantId: string, confirm: string): Promise<string[]> {
  const failures: string[] = [];
  const now = Date.now();
  // 1. Configuration.
  if (!filesBackend().cutoverAllowed) failures.push("1: FILES_BACKEND must be \"turso\".");
  if (!filesStoreConfig().ok) failures.push("1: the Turso file store is not configured.");
  const key = tokenKeyStatus();
  if (key !== "ok") failures.push(`1: FILES_STORE_TOKEN_KEY is ${key} (base64 of 32 random bytes).`);
  // 2. Database.
  const row = await registryRow(ctx, tenantId);
  if (isTursoPrimary(row)) return ["2: this workspace is already on Turso."];
  if (!isReady(row)) failures.push(`2: the database is not ready at schema v${LATEST_SCHEMA_VERSION} (run filesStoreActions:migrateAll).`);
  // 3. Copy state.
  if (row && needsBackfill(row)) failures.push("3: the workspace needs a backfill (marked dirty, never copied, or a backfill is in progress).");
  const running = await runningRunFor(ctx, tenantId, ["backfill", "verify", "reverse", "purge"]);
  if (running) failures.push(`3: ${running.kind} run ${running._id} is still running for this workspace.`);
  if (await ctx.db.query("catalogOutbox").withIndex("by_tenant_created", (q: any) => q.eq("tenantId", tenantId)).first())
    failures.push("3: catalog changes from an earlier Turso period are still waiting in the outbox.");
  // 4. A fresh verify at the current catalog generation.
  const generation = catalogGeneration(await analysisStateForTenant(ctx, tenantId));
  const verify = row?.lastVerify;
  if (!verify || verify.verdict !== "PASS") failures.push("4: the last verify did not PASS.");
  else if (verify.at < now - CUTOVER_VERIFY_MAX_AGE_MS) failures.push("4: the last verify is older than 30 minutes.");
  else if (verify.catalogGeneration !== generation) failures.push("4: the catalog changed since the last verify.");
  // 5. Cleanup jobs.
  for (const status of ["approved", "queued", "running"]) {
    const job = await ctx.db.query("cleanupJobs").withIndex("by_tenant_status", (q: any) => q.eq("tenantId", tenantId).eq("status", status)).first();
    if (job) { failures.push(`5: cleanup job ${job._id} is ${status}; wait for it to finish.`); break; }
  }
  // 6. Quarantine items must name their machine (restores no longer read Convex file rows).
  const items = await ctx.db.query("quarantineItems").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).take(MAX_CUTOVER_SCAN + 1);
  if (items.length > MAX_CUTOVER_SCAN) failures.push("6: too many quarantine items to check in one transaction.");
  else {
    const missing = items.filter((item: any) => ACTIVE_QUARANTINE_STATUSES.has(item.status) && !item.machineId).length;
    if (missing) failures.push(`6: ${missing} active quarantine item(s) have no machineId; run cleanup:backfillQuarantineMachines.`);
  }
  // 7. Drives must be assigned, versioned identities.
  const drives = await ctx.db.query("drives").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).take(MAX_CUTOVER_SCAN + 1);
  const badDrives = drives.filter((drive: any) => !drive.machineId || drive.identityVersion !== DRIVE_IDENTITY_VERSION).length;
  if (drives.length > MAX_CUTOVER_SCAN) failures.push("7: too many drives to check in one transaction.");
  else if (badDrives) failures.push(`7: ${badDrives} drive(s) have no machine or an old identity version; rescan them with a current agent.`);
  // 8. Agents seen in the last 30 days.
  const machines = await ctx.db.query("machines").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).take(MAX_CUTOVER_SCAN + 1);
  const oldAgents = machines.filter((machine: any) => machine.lastSeenAt >= now - ACTIVE_MACHINE_WINDOW_MS &&
    !agentVersionAtLeast(machine.agentVersion, MIN_TURSO_AGENT_VERSION)).length;
  if (oldAgents) failures.push(`8: ${oldAgents} machine(s) seen in the last 30 days run an agent older than ${MIN_TURSO_AGENT_VERSION}.`);
  // 9. Confirmation names this deployment and workspace.
  const name = deploymentName();
  if (!name || confirm !== `${name}:${tenantId}`) failures.push("9: --confirm must be <deployment>:<tenantId> for this deployment.");
  return failures;
}

// The gated switch. It changes nothing unless every check passes; then, in
// one transaction: Turso becomes this workspace's only copy, the catalog
// generation moves (no analysis started earlier can publish), an analysis is
// queued (so Duplicate Center gets stored copy details), the database
// credentials are rotated (agent tokens from dual mode stop working), and an
// audit entry is written.
export const cutover = internalMutation({
  args: { tenantId: v.string(), confirm: v.string(), by: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const failures = await cutoverFailures(ctx, args.tenantId, args.confirm);
    if (failures.length) return { ok: false as const, failures };
    const row = (await registryRow(ctx, args.tenantId))!;
    const now = Date.now();
    const by = (args.by ?? "files-store-run").slice(0, 80);
    await ctx.db.patch(row._id, { primary: "turso", cutoverAt: now, cutoverBy: by, updatedAt: now });
    const analysis = await requestCatalogEngineAnalysis(ctx, args.tenantId);
    await deleteTenantTokens(ctx, args.tenantId);
    await ctx.scheduler.runAfter(0, internal.filesStoreActions.rotateTenantCredentials, { tenantId: args.tenantId, attempt: 0 });
    await ctx.db.insert("auditLogs", { tenantId: args.tenantId, action: "files_store_cutover", entityType: "filesStore", entityId: String(row._id),
      message: `Workspace file rows moved to Turso (${row.dbName}) by ${by}.`, createdAt: now });
    return { ok: true as const, cutoverAt: now, analysisQueued: analysis.queued };
  },
});

// ---- Backfill and verify runs -------------------------------------------

async function tursoTenantIds(ctx: any): Promise<Set<string>> {
  const rows = await ctx.db.query("filesStoreDatabases").collect();
  return new Set(rows.filter(isTursoPrimary).map((row: any) => row.tenantId));
}

// Backfill and verify read Convex as the source of truth, which a workspace
// on Turso no longer is: backfill's sweep would delete every row created since
// the switch. Naming such a workspace is an error; otherwise it is skipped.
async function resolveTenants(ctx: any, allow: string[] | undefined, skip: string[] | undefined, kind: "backfill" | "verify" | "dry-run") {
  const tenants = await ctx.db.query("tenants").collect();
  const find = (key: string) => tenants.find((t: any) => String(t._id) === key || t.slug === key);
  for (const key of [...(allow ?? []), ...(skip ?? [])]) if (!find(key)) throw new ConvexError(`Unknown workspace in tenant list: ${key}`);
  const onTurso = kind === "dry-run" ? new Set<string>() : await tursoTenantIds(ctx);
  for (const key of allow ?? []) if (onTurso.has(String(find(key)!._id)))
    throw new ConvexError(`Workspace ${key} is on Turso; ${kind} never runs on it. Use the reverse run to move it back first.`);
  const skipped = new Set([...(skip ?? []).map(key => String(find(key)!._id)), ...onTurso]);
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
    const { tenantIds, skippedTenantIds } = await resolveTenants(ctx, args.tenants, args.skipTenants, args.dryRun ? "dry-run" : "backfill");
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
    const { tenantIds, skippedTenantIds } = await resolveTenants(ctx, args.tenants, args.skipTenants, "verify");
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
    await ctx.scheduler.runAfter(0, run.kind === "backfill" ? internal.filesStoreJobs.backfill
      : run.kind === "reverse" ? internal.filesStoreJobs.reverse
        : run.kind === "purge" ? internal.filesStoreJobs.purge : internal.filesStoreJobs.verify, { runId: run._id });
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
    // A cancelled reverse run leaves the workspace on Turso (its Convex rows
    // are not read there) and lifts its own write freeze.
    if (run.kind === "reverse") for (const tenantId of run.tenantIds) {
      const row = await registryRow(ctx, tenantId);
      if (row?.writeFreeze?.runId === String(run._id)) await ctx.db.patch(row._id, { writeFreeze: undefined, updatedAt: Date.now() });
    }
    // A cancelled purge freezes nothing: the workspace stays on Turso, partly
    // purged and still reversible; a new purge run finishes the job.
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
    // Never reconcile a workspace on Turso from Convex (its sweep would delete
    // every row created since the switch).
    if (!isReady(row) || isTursoPrimary(row)) return { ok: false as const };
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

/** The Convex catalog generation verify records when it starts a workspace. */
export const catalogGenerationOf = internalQuery({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => catalogGeneration(await analysisStateForTenant(ctx, args.tenantId)),
});

// A PASS counts only if the catalog generation did not change while verify
// ran; otherwise it is recorded as INCONCLUSIVE. The switch command then also
// requires the recorded generation to equal the current one.
export const recordVerifyResult = internalMutation({
  args: { tenantId: v.string(), runId: v.string(), verdict: v.string(), catalogGeneration: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const row = await registryRow(ctx, args.tenantId);
    if (!row) return { verdict: args.verdict };
    const current = catalogGeneration(await analysisStateForTenant(ctx, args.tenantId));
    const unchanged = args.catalogGeneration !== undefined && args.catalogGeneration === current;
    const verdict = args.verdict === "PASS" && args.catalogGeneration !== undefined && !unchanged ? "INCONCLUSIVE" : args.verdict;
    await ctx.db.patch(row._id, { lastVerify: { runId: args.runId, at: Date.now(), verdict,
      ...(unchanged ? { catalogGeneration: current } : {}) }, updatedAt: Date.now() });
    return { verdict };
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

// ---- Reverse run (PR B, D9) ----------------------------------------------
//
// The only way back from Turso: pause the workspace's catalog writes, copy
// Turso back into Convex (rows created in Turso get new Convex ids), then
// return the workspace to dual and mark it as needing a copy. The owner then
// runs backfill and verify. See RUNBOOK.md.

export const REVERSE_GRACE_MS = 2 * 60_000;
const ACTIVE_JOB_STATUSES = ["approved", "queued", "running"];

export async function activeJob(ctx: any, tenantId: string) {
  for (const status of ACTIVE_JOB_STATUSES) {
    const job = await ctx.db.query("cleanupJobs").withIndex("by_tenant_status", (q: any) => q.eq("tenantId", tenantId).eq("status", status)).first();
    if (job) return job;
  }
  return null;
}

export async function outboxHasRows(ctx: any, tenantId: string) {
  return Boolean(await ctx.db.query("catalogOutbox").withIndex("by_tenant_created", (q: any) => q.eq("tenantId", tenantId)).first());
}

export const startReverse = internalMutation({
  args: { tenantId: v.string(), confirm: v.string(), dryRun: v.boolean() },
  handler: async (ctx, args) => {
    const failures: string[] = [];
    const row = await registryRow(ctx, args.tenantId);
    if (!isTursoPrimary(row)) failures.push("the workspace is not on Turso.");
    const name = deploymentName();
    if (!name || args.confirm !== `${name}:${args.tenantId}`) failures.push("--confirm must be <deployment>:<tenantId> for this deployment.");
    const job = await activeJob(ctx, args.tenantId);
    if (job) failures.push(`cleanup job ${job._id} is ${job.status}; wait for it to finish.`);
    if (await outboxHasRows(ctx, args.tenantId)) failures.push("catalog changes are still waiting in the outbox.");
    const running = await runningRunFor(ctx, args.tenantId, ["backfill", "verify", "reverse", "purge"]);
    if (running) failures.push(`${running.kind} run ${running._id} is still running for this workspace.`);
    if (!args.dryRun && row?.writeFreeze) failures.push("the workspace's catalog is already paused.");
    if (failures.length) return { ok: false as const, failures };
    const now = Date.now();
    const runId = await ctx.db.insert("filesStoreRuns", {
      kind: "reverse", status: "running", dryRun: args.dryRun, tenantIds: [args.tenantId], skippedTenantIds: [],
      position: { phase: args.dryRun ? "sweep" : "grace", graceUntil: now + REVERSE_GRACE_MS, cursor: null },
      startedAt: now, updatedAt: now, leaseExpiresAt: 0, totals: {}, report: {},
    });
    if (!args.dryRun) {
      // In-flight writes that passed their freeze check finish within the grace period.
      await ctx.db.patch(row!._id, { writeFreeze: { at: now, reason: "reverse", runId: String(runId) }, updatedAt: now });
      await ctx.db.insert("auditLogs", { tenantId: args.tenantId, action: "files_store_reverse_start", entityType: "filesStore", entityId: String(runId),
        message: "Catalog writes paused: the reverse run is copying Turso back to Convex.", createdAt: now });
    }
    await ctx.scheduler.runAfter(args.dryRun ? 0 : REVERSE_GRACE_MS, internal.filesStoreJobs.reverse, { runId });
    return { ok: true as const, runId, graceMs: args.dryRun ? 0 : REVERSE_GRACE_MS };
  },
});

/** The run, if it is a running `kind` run whose lease is `lease`; otherwise null. */
export async function leasedRun(ctx: any, runId: string, lease: string, kind: RunKind) {
  const id = ctx.db.normalizeId("filesStoreRuns", runId);
  const run = id ? await ctx.db.get(id) : null;
  return run && run.kind === kind && run.status === "running" && run.position?.lease === lease ? run : null;
}

export async function holdsRunLease(ctx: any, runId: string, lease: string, kind: RunKind) {
  return Boolean(await leasedRun(ctx, runId, lease, kind));
}

/**
 * Who owns a Convex file or cloud-file row, from workspace T's side:
 * "stamped" when the row names T, "legacy" when it has no tenantId and its
 * drive (files) or connection (cloud files) belongs to T, otherwise null.
 * The purge, the reverse copy and the remap all decide with this.
 */
export async function catalogDocOwner(ctx: any, table: "files" | "cloudFiles", doc: any, tenantId: string): Promise<"stamped" | "legacy" | null> {
  if (!doc || !tenantId) return null;
  if (doc.tenantId !== undefined && doc.tenantId !== null) return doc.tenantId === tenantId ? "stamped" : null;
  const parentTable = table === "files" ? "drives" : "cloudConnections";
  const parentId = table === "files" ? doc.driveId : doc.cloudConnectionId;
  const id = typeof parentId === "string" ? ctx.db.normalizeId(parentTable, parentId) : null;
  const parent = id ? await ctx.db.get(id) : null;
  return parent?.tenantId === tenantId ? "legacy" : null;
}

/** Ids of this workspace's Convex rows (files or cloud files), one page. */
export const reverseConvexPage = internalQuery({
  args: { tenantId: v.string(), table: v.union(v.literal("files"), v.literal("cloudFiles")), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const query = args.table === "files"
      ? ctx.db.query("files").withIndex("by_tenant_active", q => q.eq("tenantId", args.tenantId))
      : ctx.db.query("cloudFiles").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId));
    const page = await query.paginate({ cursor: args.cursor, numItems: 500, maximumBytesRead: PAGE_BYTES } as any);
    return { isDone: page.isDone, continueCursor: page.continueCursor, ids: page.page.map((doc: any) => String(doc._id)) };
  },
});

export const reverseDeleteRows = internalMutation({
  args: { runId: v.string(), lease: v.string(), tenantId: v.string(), table: v.union(v.literal("files"), v.literal("cloudFiles")), ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    if (!(await holdsRunLease(ctx, args.runId, args.lease, "reverse"))) return { ok: false, deleted: 0 };
    let deleted = 0;
    for (const raw of args.ids.slice(0, 500)) {
      const id = ctx.db.normalizeId(args.table, raw);
      const doc: any = id ? await ctx.db.get(id) : null;
      if (doc && doc.tenantId === args.tenantId) { await ctx.db.delete(doc._id); deleted++; }
    }
    return { ok: true, deleted };
  },
});

const fromSqlNull = <T>(value: T | null) => value === null ? undefined : value;

function convexFileFields(row: FileRow, tenantId: string) {
  return {
    tenantId, driveId: fromSqlNull(row.driveId), machineId: fromSqlNull(row.machineId), projectId: fromSqlNull(row.projectId),
    source: row.source, path: row.path, name: row.name, extension: row.extension, sizeBytes: row.sizeBytes,
    createdAtFile: row.createdAtFile, modifiedAtFile: row.modifiedAtFile, lastSeenAt: row.lastSeenAt, deletedAt: fromSqlNull(row.deletedAt),
    observationRevision: row.observationRevision, quickHash: fromSqlNull(row.quickHash), fullHash: fromSqlNull(row.fullHash),
    classification: row.classification, riskLevel: row.riskLevel, storageTier: row.storageTier,
    isGenerated: row.isGenerated, isRaw: row.isRaw, isFinal: row.isFinal, isProjectFile: row.isProjectFile,
    metadata: row.metadata === null ? undefined : jsonToConvex(JSON.parse(row.metadata)),
  };
}

function convexCloudFields(row: CloudFileRow, tenantId: string) {
  return {
    tenantId, provider: row.provider, providerFileId: row.providerFileId, cloudConnectionId: row.cloudConnectionId, name: row.name, path: row.path,
    parentId: row.parentId, sizeBytes: row.sizeBytes, mimeType: row.mimeType, md5Checksum: fromSqlNull(row.md5Checksum), modifiedTime: row.modifiedTime,
    trashed: row.trashed, projectId: fromSqlNull(row.projectId), classification: row.classification,
    metadata: row.metadata === null ? undefined : jsonToConvex(JSON.parse(row.metadata)),
  };
}

const withoutUndefined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

/** This workspace's Convex row with the same natural key: (drive, path) for files with a drive, (provider, providerFileId) for cloud files. */
async function ownedByNaturalKey(ctx: any, table: "files" | "cloudFiles", row: any, tenantId: string) {
  const candidates = table === "files"
    ? row.driveId === null ? [] : await ctx.db.query("files").withIndex("by_drive_path", (q: any) => q.eq("driveId", row.driveId).eq("path", row.path)).take(10)
    : (await ctx.db.query("cloudFiles").withIndex("by_providerFileId", (q: any) => q.eq("providerFileId", row.providerFileId)).take(10))
      .filter((doc: any) => doc.provider === row.provider);
  for (const doc of candidates) {
    const owner = await catalogDocOwner(ctx, table, doc, tenantId);
    if (owner) return { existing: doc, owner };
  }
  return { existing: null, owner: null };
}

/**
 * Whether a Turso row names a drive (files) or cloud connection (cloud files)
 * that exists in Convex and is not this workspace's. A row without one, or
 * whose drive or connection is gone or unreadable, is not: those keep the
 * copy's earlier behaviour.
 */
async function namesOtherWorkspaceParent(ctx: any, table: "files" | "cloudFiles", row: any, tenantId: string): Promise<boolean> {
  const parentTable = table === "files" ? "drives" : "cloudConnections";
  const parentId = table === "files" ? row.driveId : row.cloudConnectionId;
  const id = typeof parentId === "string" ? ctx.db.normalizeId(parentTable, parentId) : null;
  const parent = id ? await ctx.db.get(id) : null;
  return Boolean(parent) && parent.tenantId !== tenantId;
}

/**
 * A Turso row's project link, kept only when the project exists in Convex and
 * is this workspace's; otherwise null. The upload paths refuse such a project
 * (files.uploadBatch, catalogWrites.writeScope); the copy keeps the row and
 * drops the link instead, so another workspace's project never lists it.
 */
async function ownProjectId(ctx: any, projectId: string | null, tenantId: string): Promise<string | null> {
  if (projectId === null) return null;
  const id = ctx.db.normalizeId("projects", projectId);
  const project = id ? await ctx.db.get(id) : null;
  return project?.tenantId === tenantId ? projectId : null;
}

/**
 * Patches matching Convex rows from Turso rows and inserts the rest (new ids).
 * A row on another workspace's drive (or cloud connection) is skipped and
 * counted first, dry runs included, so the copy neither inserts it nor moves
 * one of this workspace's rows onto that drive. Next, a project link that is
 * missing in Convex or another workspace's is cleared and counted, dry runs
 * included, before any match, patch or insert.
 * A row matches by id when this workspace owns it, stamped or legacy (the
 * patch stamps tenantId); otherwise by its natural key, so a retried page or a
 * workspace whose rows PR C purged gets exactly one Convex row per key. Writes
 * nothing for an unchanged stamped row. File rows without a drive have no
 * natural key and are inserted.
 */
export const reverseApplyRows = internalMutation({
  args: { runId: v.string(), lease: v.string(), tenantId: v.string(), table: v.union(v.literal("files"), v.literal("cloudFiles")), rows: v.array(v.any()), dryRun: v.boolean() },
  handler: async (ctx, args) => {
    if (!(await holdsRunLease(ctx, args.runId, args.lease, "reverse"))) return { ok: false };
    const counts = { patched: 0, unchanged: 0, inserted: 0, skippedForeign: 0, clearedForeignProject: 0 };
    const files = args.table === "files";
    for (const input of args.rows.slice(0, 500)) {
      const validated: any = files ? validateFileRow(input) : validateCloudFileRow(input);
      if (await namesOtherWorkspaceParent(ctx, args.table, validated, args.tenantId)) { counts.skippedForeign++; continue; }
      const projectId = await ownProjectId(ctx, validated.projectId, args.tenantId);
      if (projectId !== validated.projectId) counts.clearedForeignProject++;
      const row: any = { ...validated, projectId };
      const id = ctx.db.normalizeId(args.table, row.id);
      const byId: any = id ? await ctx.db.get(id) : null;
      const idOwner = await catalogDocOwner(ctx, args.table, byId, args.tenantId);
      const { existing, owner } = idOwner ? { existing: byId, owner: idOwner } : await ownedByNaturalKey(ctx, args.table, row, args.tenantId);
      const fields = files ? convexFileFields(row, args.tenantId) : convexCloudFields(row, args.tenantId);
      if (existing) {
        const current: any = files ? toFileRow(existing, row.syncedAt) : toCloudFileRow(existing, row.syncedAt);
        const unchanged = !differingFields({ ...current, id: row.id }, row).length;
        if (unchanged && owner === "stamped") { counts.unchanged++; continue; }
        counts.patched++;
        if (!args.dryRun) await ctx.db.patch(existing._id, unchanged ? { tenantId: args.tenantId } : fields);
      } else {
        counts.inserted++;
        if (!args.dryRun) await ctx.db.insert(args.table, withoutUndefined(fields) as any);
      }
    }
    return { ok: true, ...counts };
  },
});

const ACTIVE_ITEM_STATUSES = new Set(["quarantined", "pending_restore", "pending_purge"]);
const MAX_MARKED_DRIVES_CLEARED = 8000;

/**
 * One page (500) of this workspace's quarantine items. An active item is a
 * candidate when any file id it names (fileId, keep proof fileId/keepFileId)
 * is a Turso-created id or no longer resolves to a Convex row this workspace
 * owns (after a PR C purge, the copy recreated every row under a new id).
 */
export const reverseRemapCandidates = internalQuery({
  args: { tenantId: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("quarantineItems").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).paginate({ cursor: args.cursor, numItems: 500 });
    const items: { itemId: string; ids: string[] }[] = [];
    for (const item of page.page) {
      if (!ACTIVE_ITEM_STATUSES.has(item.status)) continue;
      const named = [...new Set([item.fileId, item.keepCopyProof?.fileId, item.keepCopyProof?.keepFileId]
        .filter((id): id is string => typeof id === "string" && id.length > 0))];
      const ids: string[] = [];
      for (const fileId of named) {
        if (isCatalogId(fileId)) { ids.push(fileId); continue; }
        const id = ctx.db.normalizeId("files", fileId);
        if (!(await catalogDocOwner(ctx, "files", id ? await ctx.db.get(id) : null, args.tenantId))) ids.push(fileId);
      }
      if (ids.length) items.push({ itemId: String(item._id), ids });
    }
    return { items, continueCursor: page.continueCursor, isDone: page.isDone };
  },
});

/** Points the listed items at the Convex rows the copy wrote for the same drive and path. */
export const reverseRemap = internalMutation({
  args: { runId: v.string(), lease: v.string(), tenantId: v.string(),
    items: v.array(v.object({ itemId: v.string(), keys: v.array(v.object({ id: v.string(), driveId: v.union(v.string(), v.null()), path: v.string() })) })) },
  handler: async (ctx, args) => {
    if (!(await holdsRunLease(ctx, args.runId, args.lease, "reverse"))) return { ok: false, remapped: 0, unmapped: 0 };
    let remapped = 0, unmapped = 0;
    for (const entry of args.items.slice(0, 500)) {
      const itemId = ctx.db.normalizeId("quarantineItems", entry.itemId);
      const item = itemId ? await ctx.db.get(itemId) : null;
      if (!item || item.tenantId !== args.tenantId || !ACTIVE_ITEM_STATUSES.has(item.status)) continue;
      const mapped = new Map<string, string>();
      for (const key of entry.keys.slice(0, 3)) {
        let found: any = null;
        if (key.driveId) for (const doc of await ctx.db.query("files").withIndex("by_drive_path", q => q.eq("driveId", key.driveId!).eq("path", key.path)).take(10))
          if (await catalogDocOwner(ctx, "files", doc, args.tenantId)) { found = doc; break; }
        if (found) mapped.set(key.id, String(found._id)); else unmapped++;
      }
      const map = (id: string) => mapped.get(id) ?? id;
      const fileId = map(item.fileId);
      const proof = item.keepCopyProof ? { ...item.keepCopyProof, fileId: map(item.keepCopyProof.fileId), keepFileId: map(item.keepCopyProof.keepFileId) } : undefined;
      if (fileId !== item.fileId || (proof && (proof.fileId !== item.keepCopyProof!.fileId || proof.keepFileId !== item.keepCopyProof!.keepFileId))) {
        await ctx.db.patch(item._id, { fileId, ...(proof ? { keepCopyProof: proof } : {}) });
        remapped++;
      }
    }
    return { ok: true, remapped, unmapped };
  },
});

/** Back to dual: clears the switch and the freeze, moves the generation, and marks the workspace as needing a copy. */
export const finishReverse = internalMutation({
  args: { runId: v.string(), lease: v.string(), tenantId: v.string() },
  handler: async (ctx, args) => {
    if (!(await holdsRunLease(ctx, args.runId, args.lease, "reverse"))) return { ok: false as const, reason: "lost the run lease" };
    const job = await activeJob(ctx, args.tenantId);
    if (job) return { ok: false as const, reason: `cleanup job ${job._id} became active during the reverse run` };
    if (await outboxHasRows(ctx, args.tenantId)) return { ok: false as const, reason: "catalog changes arrived in the outbox during the reverse run" };
    const row = (await registryRow(ctx, args.tenantId))!;
    const now = Date.now();
    await ctx.db.patch(row._id, { primary: undefined, cutoverAt: undefined, cutoverBy: undefined, writeFreeze: undefined, convexPurge: undefined,
      mirrorDirtySince: now, mirrorDirtyReason: "reverse", updatedAt: now });
    // Convex holds this workspace's rows again: drive registration reads them, not the PR C marker.
    for (const drive of await ctx.db.query("drives").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).take(MAX_MARKED_DRIVES_CLEARED))
      if (drive.tursoCatalogAt !== undefined) await ctx.db.patch(drive._id, { tursoCatalogAt: undefined });
    await requestCatalogEngineAnalysis(ctx, args.tenantId);
    await deleteTenantTokens(ctx, args.tenantId);
    await ctx.scheduler.runAfter(0, internal.filesStoreActions.rotateTenantCredentials, { tenantId: args.tenantId, attempt: 0 });
    await bumpCatalogVersion(ctx, args.tenantId);
    await ctx.db.insert("auditLogs", { tenantId: args.tenantId, action: "files_store_reverse", entityType: "filesStore", entityId: args.runId,
      message: "Workspace file rows moved back from Turso to Convex (dual). Run backfill and verify next.", createdAt: now });
    return { ok: true as const };
  },
});
