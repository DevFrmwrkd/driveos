import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { isTursoPrimary } from "./filesBackend";
import { filesStoreConfig, isNonProdDeployment, purgeMinDays } from "./filesStoreConfig";
import { tokenKeyStatus } from "./filesStoreTokens";
import { activeJob, catalogDocOwner, deploymentName, isReady, leasedRun, outboxHasRows, registryRow, runningRunFor } from "./filesStore";
import { LATEST_SCHEMA_VERSION } from "../packages/shared/src/filesStore/migrations.generated";

// PR C: the gated purge of one switched workspace's old Convex `files` and
// `cloudFiles` rows (RUNBOOK.md §15). A workspace on Turso never reads them;
// the purge proves Turso holds every one of them first (the backup check).
// Queries and mutations only: the worker in filesStoreJobs.ts talks to Turso.
// Paths leave this module only in query results for the worker's memory;
// run state, audit entries and the CLI carry ids and counts only.

const PAGE_ROWS = 500;
const PAGE_BYTES = 4 * 1024 * 1024;
const DAY_MS = 86_400_000;
export const MAX_PURGE_DRIVES = 2000;
const MAX_EMPTY_DRIVES_PER_PAGE = 100;
/** A Convex backup export's name or id, as typed by the owner. Text only. */
export const BACKUP_REF = /^[A-Za-z0-9][A-Za-z0-9 :._/-]{2,119}$/;
export const PURGE_SEGMENTS = ["files", "legacyFiles", "cloud", "legacyCloud"] as const;
export type PurgeSegment = typeof PURGE_SEGMENTS[number];
const segmentValidator = v.union(v.literal("files"), v.literal("legacyFiles"), v.literal("cloud"), v.literal("legacyCloud"));

interface PurgeCheckOptions {
  stage: "start" | "gate";
  confirm?: string;
  dryRun?: boolean;
  backupRef?: string;
  /** The purge run asking (the gate); it does not count as "another purge running". */
  selfRunId?: string;
}

/**
 * Every failed purge check, numbered as in RUNBOOK.md §15. Empty means the
 * purge may start (stage "start", checks 1-9) or delete (stage "gate", 1-7).
 */
export async function purgeFailures(ctx: any, tenantId: string, options: PurgeCheckOptions): Promise<string[]> {
  const failures: string[] = [];
  const now = Date.now();
  // 1. Configuration.
  if (!filesStoreConfig().ok) failures.push("1: the Turso file store is not configured.");
  const key = tokenKeyStatus();
  if (key !== "ok") failures.push(`1: FILES_STORE_TOKEN_KEY is ${key} (base64 of 32 random bytes).`);
  // 2. Only a switched workspace, with a ready database.
  const row = await registryRow(ctx, tenantId);
  if (!isTursoPrimary(row)) return ["2: this workspace is not on Turso; only a switched workspace's Convex rows can be purged."];
  if (!isReady(row)) failures.push(`2: the database is not ready at schema v${LATEST_SCHEMA_VERSION} (run filesStoreActions:migrateAll).`);
  // 3. Nothing else running.
  if (row.writeFreeze) failures.push(`3: the workspace's catalog is paused (${row.writeFreeze.reason}).`);
  const reverse = await runningRunFor(ctx, tenantId, ["reverse"]);
  if (reverse) failures.push(`3: reverse run ${reverse._id} is running for this workspace.`);
  const purges = await ctx.db.query("filesStoreRuns").withIndex("by_kind_status", (q: any) => q.eq("kind", "purge").eq("status", "running")).take(20);
  const other = purges.find((run: any) => String(run._id) !== options.selfRunId);
  if (other) failures.push(`3: purge run ${other._id} is still running.`);
  // 4. Empty outbox (stuck changes included).
  if (await outboxHasRows(ctx, tenantId)) failures.push("4: catalog changes are still waiting in the outbox (stuck ones included); let it drain or retry them first.");
  // 5. Cleanup jobs.
  const job = await activeJob(ctx, tenantId);
  if (job) failures.push(`5: cleanup job ${job._id} is ${job.status}; wait for it to finish.`);
  // 6. Time on Turso.
  const days = purgeMinDays(process.env);
  if (typeof row.cutoverAt !== "number") failures.push("6: the time of the switch is unknown.");
  else if (now - row.cutoverAt < days * DAY_MS) failures.push(`6: the workspace has been on Turso for less than ${days} day(s).`);
  // 7. The database tokens were reset after the switch, so no token from
  // dual mode still works (filesStoreActions:rotateTenantCredentials).
  const reset = row.lastRotationSuccess;
  if (typeof row.cutoverAt !== "number" || !reset || reset.startedAt < row.cutoverAt)
    failures.push(`7: no database token reset that started after the switch has succeeded${row.lastRotation?.status === "failed" ? " (the last attempt failed)" : ""}; run files-store-run.mjs rotate.`);
  if (options.stage === "gate") return failures;
  // 8. Confirmation names this deployment and workspace.
  const name = deploymentName();
  if (!name || options.confirm !== `${name}:${tenantId}`) failures.push("8: --confirm must be <deployment>:<tenantId> for this deployment.");
  // 9. A backup reference: well-formed when given, required for a real run
  // anywhere but the dev deployment and loopback backends.
  if (options.backupRef !== undefined && !BACKUP_REF.test(options.backupRef))
    failures.push("9: --backup-ref must be 3-120 letters, digits, spaces or : . _ / - (the Convex backup export's name).");
  else if (!isNonProdDeployment() && !options.dryRun && options.backupRef === undefined)
    failures.push("9: a real purge outside the dev deployment and loopback backends needs --backup-ref naming the Convex backup export taken first.");
  return failures;
}

// Starts a purge run. It changes nothing unless every check passes. A dry run
// (phase "check") reads and reports only; a real run first drains the
// workspace's analysis scratch rows (phase "drain").
export const startPurge = internalMutation({
  args: { tenantId: v.string(), confirm: v.string(), dryRun: v.boolean(), backupRef: v.optional(v.string()), by: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const failures = await purgeFailures(ctx, args.tenantId, { stage: "start", confirm: args.confirm, dryRun: args.dryRun, backupRef: args.backupRef });
    if (failures.length) return { ok: false as const, failures };
    const now = Date.now();
    const by = (args.by ?? "files-store-run").slice(0, 80);
    const runId = await ctx.db.insert("filesStoreRuns", {
      kind: "purge", status: "running", dryRun: args.dryRun, tenantIds: [args.tenantId], skippedTenantIds: [],
      position: { phase: args.dryRun ? "check" : "drain", segment: "files", cursor: null, driveAfter: null, driveId: null, by,
        ...(args.backupRef !== undefined ? { backupRef: args.backupRef } : {}) },
      startedAt: now, updatedAt: now, leaseExpiresAt: 0, totals: {}, report: { dryRun: args.dryRun },
    });
    if (!args.dryRun) await ctx.db.insert("auditLogs", { tenantId: args.tenantId, action: "files_store_purge_start", entityType: "filesStore", entityId: String(runId),
      message: `Purge of the old Convex file rows started by ${by}${args.backupRef !== undefined ? ` (backup ${args.backupRef})` : ""}.`, createdAt: now });
    await ctx.scheduler.runAfter(0, internal.filesStoreJobs.purge, { runId });
    return { ok: true as const, runId };
  },
});

/** Analysis scratch rows a real purge's drain step would remove (dry runs report this). */
export const purgeLeftovers = internalQuery({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => {
    const now = Date.now();
    let workspaces = 0, active = 0, more = false;
    for (const purpose of ["duplicates", "recommendations"]) for (const status of ["active", "discarding", "completed", "failed"]) {
      const rows = await ctx.db.query("analysisWorkspaces").withIndex("by_tenant_purpose_status", q =>
        q.eq("tenantId", args.tenantId).eq("purpose", purpose).eq("status", status)).take(51);
      if (rows.length > 50) more = true;
      for (const work of rows.slice(0, 50)) {
        workspaces++;
        if (work.status === "active" && work.deadline > now && work.expiresAt > now) active++;
      }
    }
    return { workspaces, active, more };
  },
});

type DriveState = "owned" | "gone" | "foreign";

async function driveStates(ctx: any, tenantId: string, docs: any[]): Promise<Record<string, DriveState>> {
  const out: Record<string, DriveState> = {};
  for (const doc of docs) {
    const driveId = doc.driveId;
    if (typeof driveId !== "string" || out[driveId]) continue;
    const id = ctx.db.normalizeId("drives", driveId);
    const drive = id ? await ctx.db.get(id) : null;
    // A malformed id is never "gone": only a deleted drive explains a missing Turso row.
    out[driveId] = !id ? "foreign" : !drive ? "gone" : drive.tenantId === tenantId ? "owned" : "foreign";
  }
  return out;
}

const fileKey = (doc: any) => ({ id: String(doc._id), driveId: (doc.driveId ?? null) as string | null, path: doc.path as string });
const cloudKey = (doc: any) => ({ id: String(doc._id), provider: doc.provider as string, providerFileId: doc.providerFileId as string });

/**
 * One page (at most 500 rows, one paginate) of a purge segment:
 *  - files: rows stamped with this workspace (all deletedAt values);
 *  - legacyFiles: rows without a tenantId on this workspace's drives, drive by
 *    drive in creation order (driveAfter / driveId / cursor), skipping up to
 *    100 drives without legacy rows per call;
 *  - cloud: cloud file rows stamped with this workspace;
 *  - legacyCloud: cloud file rows without a tenantId whose connection belongs
 *    to this workspace.
 * File rows come with the state of each drive they name.
 */
export const purgePage = internalQuery({
  args: { tenantId: v.string(), segment: segmentValidator, cursor: v.union(v.string(), v.null()),
    driveAfter: v.union(v.number(), v.null()), driveId: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const tenantId = args.tenantId;
    const paginate = (query: any, cursor: string | null) => query.paginate({ cursor, numItems: PAGE_ROWS, maximumBytesRead: PAGE_BYTES } as any);
    const none = { driveAfter: null, driveId: null, drives: {} as Record<string, DriveState> };
    if (args.segment === "files") {
      const page = await paginate(ctx.db.query("files").withIndex("by_tenant_active", q => q.eq("tenantId", tenantId)), args.cursor);
      return { ...none, isDone: page.isDone, cursor: page.isDone ? null : page.continueCursor, rows: page.page.map(fileKey),
        drives: await driveStates(ctx, tenantId, page.page) };
    }
    if (args.segment === "cloud") {
      const page = await paginate(ctx.db.query("cloudFiles").withIndex("by_tenant", q => q.eq("tenantId", tenantId)), args.cursor);
      return { ...none, isDone: page.isDone, cursor: page.isDone ? null : page.continueCursor, rows: page.page.map(cloudKey) };
    }
    if (args.segment === "legacyCloud") {
      const page = await paginate(ctx.db.query("cloudFiles").withIndex("by_tenant", q => q.eq("tenantId", undefined)), args.cursor);
      const ours = new Map<string, boolean>();
      const rows = [];
      for (const doc of page.page) {
        if (!ours.has(doc.cloudConnectionId)) ours.set(doc.cloudConnectionId, (await catalogDocOwner(ctx, "cloudFiles", doc, tenantId)) === "legacy");
        if (ours.get(doc.cloudConnectionId)) rows.push(cloudKey(doc));
      }
      return { ...none, isDone: page.isDone, cursor: page.isDone ? null : page.continueCursor, rows };
    }
    let driveAfter = args.driveAfter;
    for (let checked = 0; checked <= MAX_EMPTY_DRIVES_PER_PAGE; checked++) {
      const after = driveAfter;
      const drive = await ctx.db.query("drives").withIndex("by_tenant", q => after === null ? q.eq("tenantId", tenantId) : q.eq("tenantId", tenantId).gt("_creationTime", after)).first();
      if (!drive) return { ...none, isDone: true, cursor: null, driveAfter, rows: [] };
      const driveId = String(drive._id);
      const legacy = (q: any) => q.eq("driveId", driveId).eq("tenantId", undefined);
      const resume = driveId === args.driveId ? args.cursor : null;
      if (resume === null && !(await ctx.db.query("files").withIndex("by_drive_catalog_owner", legacy).first())) { driveAfter = drive._creationTime; continue; }
      const page = await paginate(ctx.db.query("files").withIndex("by_drive_catalog_owner", legacy), resume);
      return { isDone: false, cursor: page.isDone ? null : page.continueCursor, driveAfter: page.isDone ? drive._creationTime : driveAfter,
        driveId: page.isDone ? null : driveId, rows: page.page.map(fileKey), drives: { [driveId]: "owned" as DriveState } };
    }
    return { ...none, isDone: false, cursor: null, driveAfter, rows: [] };
  },
});

// The point of no return. Re-checks 1-7, then in one transaction records the
// purge on the registry row, marks every drive of this workspace that still
// has its own Convex rows as having a Turso catalog (drive registration keeps
// reporting hasCatalog after the rows are gone), and records gateAt on the run.
export const purgeGate = internalMutation({
  args: { runId: v.string(), lease: v.string(), tenantId: v.string() },
  handler: async (ctx, args) => {
    const run = await leasedRun(ctx, args.runId, args.lease, "purge");
    if (!run || run.dryRun || run.tenantIds[0] !== args.tenantId) return { ok: false as const, lostLease: true, failures: ["lost the run lease"] };
    const failures = await purgeFailures(ctx, args.tenantId, { stage: "gate", selfRunId: args.runId });
    const drives = await ctx.db.query("drives").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).take(MAX_PURGE_DRIVES + 1);
    if (drives.length > MAX_PURGE_DRIVES) failures.push(`the workspace has more than ${MAX_PURGE_DRIVES} drives.`);
    if (failures.length) return { ok: false as const, lostLease: false, failures };
    const now = Date.now();
    let marked = 0;
    for (const drive of drives) {
      if (drive.tursoCatalogAt !== undefined || !drive.machineId) continue;
      const own = await ctx.db.query("files").withIndex("by_drive_catalog_owner", q =>
        q.eq("driveId", String(drive._id)).eq("tenantId", args.tenantId).eq("machineId", drive.machineId)).first();
      if (own) { await ctx.db.patch(drive._id, { tursoCatalogAt: now }); marked++; }
    }
    const row = (await registryRow(ctx, args.tenantId))!;
    const backupRef: string | undefined = run.position?.backupRef;
    const startedAt = row.convexPurge?.runId === args.runId ? row.convexPurge.startedAt : now;
    await ctx.db.patch(row._id, { convexPurge: { runId: args.runId, startedAt, ...(backupRef !== undefined ? { backupRef } : {}) }, updatedAt: now });
    await ctx.db.patch(run._id, { position: { ...run.position, gateAt: now }, updatedAt: now });
    return { ok: true as const, gateAt: now, marked };
  },
});

/**
 * Deletes up to 500 rows of one segment, after the gate. Each row is re-read
 * and deleted only if this workspace still owns it the segment's way
 * ("stamped" for files/cloud, "legacy" for the legacy segments); anything else
 * is counted as skipped.
 */
export const purgeDeleteRows = internalMutation({
  args: { runId: v.string(), lease: v.string(), tenantId: v.string(), segment: segmentValidator, ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const run = await leasedRun(ctx, args.runId, args.lease, "purge");
    if (!run || run.dryRun || run.tenantIds[0] !== args.tenantId) return { ok: false as const, lostLease: true, reason: "lost the run lease", deleted: 0, skipped: 0 };
    if (typeof run.position?.gateAt !== "number") return { ok: false as const, lostLease: false, reason: "the purge gate has not passed", deleted: 0, skipped: 0 };
    const row = await registryRow(ctx, args.tenantId);
    if (!isTursoPrimary(row)) return { ok: false as const, lostLease: false, reason: "the workspace is no longer on Turso", deleted: 0, skipped: 0 };
    if (row.writeFreeze) return { ok: false as const, lostLease: false, reason: "the workspace's catalog is paused", deleted: 0, skipped: 0 };
    // Only the run whose gate is the latest may delete: a reverse run clears the
    // marker and a newer purge's gate replaces it, so a stale resumed run stops.
    if (row.convexPurge?.runId !== args.runId) return { ok: false as const, lostLease: false, reason: "this run's purge gate is no longer current; start a new purge", deleted: 0, skipped: 0 };
    const table = args.segment === "files" || args.segment === "legacyFiles" ? "files" : "cloudFiles";
    const want = args.segment === "files" || args.segment === "cloud" ? "stamped" : "legacy";
    let deleted = 0, skipped = 0;
    for (const raw of args.ids.slice(0, PAGE_ROWS)) {
      const id = ctx.db.normalizeId(table, raw);
      const doc: any = id ? await ctx.db.get(id) : null;
      if (doc && await catalogDocOwner(ctx, table, doc, args.tenantId) === want) { await ctx.db.delete(doc._id); deleted++; }
      else skipped++;
    }
    return { ok: true as const, lostLease: false, reason: null, deleted, skipped };
  },
});

/** The check found rows Turso cannot account for: audited, nothing deleted. */
export const recordPurgeRefused = internalMutation({
  args: { runId: v.string(), lease: v.string(), tenantId: v.string(), unexplained: v.number(), mismatch: v.number() },
  handler: async (ctx, args) => {
    if (!(await leasedRun(ctx, args.runId, args.lease, "purge"))) return { ok: false };
    await ctx.db.insert("auditLogs", { tenantId: args.tenantId, action: "files_store_purge_refused", entityType: "filesStore", entityId: args.runId,
      message: `Purge refused: ${args.unexplained} old Convex file row(s) are missing in Turso without a removed drive to explain them, ` +
        `${args.mismatch} have another identity there. Nothing was deleted.`, createdAt: Date.now() });
    return { ok: true };
  },
});

// Completes the purge only when no row of this workspace is left: none stamped
// with it (files, cloud files) and no legacy file row on any of its drives.
export const finishPurge = internalMutation({
  args: { runId: v.string(), lease: v.string(), tenantId: v.string(), deleted: v.number() },
  handler: async (ctx, args) => {
    const run = await leasedRun(ctx, args.runId, args.lease, "purge");
    if (!run || run.dryRun || run.tenantIds[0] !== args.tenantId) return { ok: false as const, lostLease: true, reason: "lost the run lease" };
    if (typeof run.position?.gateAt !== "number") return { ok: false as const, lostLease: false, reason: "the purge gate has not passed" };
    const tenantId = args.tenantId;
    if (await ctx.db.query("files").withIndex("by_tenant_active", q => q.eq("tenantId", tenantId)).first())
      return { ok: false as const, lostLease: false, reason: "file rows stamped with this workspace remain" };
    if (await ctx.db.query("cloudFiles").withIndex("by_tenant", q => q.eq("tenantId", tenantId)).first())
      return { ok: false as const, lostLease: false, reason: "cloud file rows stamped with this workspace remain" };
    const drives = await ctx.db.query("drives").withIndex("by_tenant", q => q.eq("tenantId", tenantId)).take(MAX_PURGE_DRIVES + 1);
    if (drives.length > MAX_PURGE_DRIVES) return { ok: false as const, lostLease: false, reason: `the workspace has more than ${MAX_PURGE_DRIVES} drives` };
    for (const drive of drives) {
      if (await ctx.db.query("files").withIndex("by_drive_catalog_owner", q => q.eq("driveId", String(drive._id)).eq("tenantId", undefined)).first())
        return { ok: false as const, lostLease: false, reason: `legacy file rows remain on drive ${drive._id}` };
    }
    const row = await registryRow(ctx, tenantId);
    if (!isTursoPrimary(row)) return { ok: false as const, lostLease: false, reason: "the workspace is no longer on Turso" };
    if (row.convexPurge?.runId !== args.runId) return { ok: false as const, lostLease: false, reason: "this run's purge gate is no longer current; start a new purge" };
    const now = Date.now();
    const backupRef: string | undefined = run.position?.backupRef;
    await ctx.db.patch(row._id, { convexPurge: { runId: args.runId, startedAt: row.convexPurge?.startedAt ?? run.position.gateAt, completedAt: now,
      ...(backupRef !== undefined ? { backupRef } : {}) }, updatedAt: now });
    await ctx.db.insert("auditLogs", { tenantId, action: "files_store_purge", entityType: "filesStore", entityId: args.runId,
      message: `Deleted ${args.deleted} old Convex file row(s) of this workspace in run ${args.runId}${backupRef !== undefined ? ` (backup ${backupRef})` : ""}. Its file rows live in Turso.`,
      createdAt: now });
    return { ok: true as const, lostLease: false, reason: null };
  },
});
