// Dashboard cleanup approvals as actions (PR B, decision D4). For a workspace
// on Turso the action:
//   1. checks the caller's role and collects the selected file ids,
//   2. reads those rows from Turso,
//   3. looks up the exact duplicate clusters for their hashes in Convex,
//   4. reads the keep candidates from Turso,
//   5. calls an internal mutation that runs the SAME queue/validation code as
//      the old mutation, with that copy of the rows (snapshotFileSource).
// Reservations are the active jobs themselves; no file row is patched. If the
// mutation needs a row the action did not read (a cluster changed in between)
// it rolls back with SNAPSHOT_MISS and the action reads that row and retries.
// For other workspaces the action simply runs the mutation code on Convex rows.
// The old public mutations refuse Turso workspaces ("refresh the page").
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { inTenant, requireRole } from "./access";
import { tenantFilesMode } from "./filesBackend";
import { safeError } from "./filesStoreConfig";
import {
  approveJobArgs, approveJobFor, convexAccess, createJobArgs, createJobFor, EDITORS, queueQuarantineArgs, queueQuarantineFor,
  queueRecommendationsArgs, queueRecommendationsFor, recommendationFileIds, REFRESH_FOR_TURSO, type CatalogAccess,
} from "./cleanup";
import { fileSnapshotValidator, readSnapshot, snapshotEntries, snapshotFromEntries, snapshotMissId, tenantDatabase, type CatalogDoc } from "./fileCatalog";

const kindValidator = v.union(v.literal("queueQuarantine"), v.literal("queueRecommendations"), v.literal("createJob"), v.literal("approveJob"));
type Kind = "queueQuarantine" | "queueRecommendations" | "createJob" | "approveJob";
const MAX_SNAPSHOT_RETRIES = 2;

export const selection = internalQuery({
  args: { kind: kindValidator, payload: v.any() },
  handler: async (ctx, args) => {
    const member = await requireRole(ctx, EDITORS);
    const turso = await tenantFilesMode(ctx, member.tenantId) === "turso";
    let fileIds: string[] = [];
    if (args.kind === "queueQuarantine") fileIds = args.payload.fileIds ?? [];
    else if (args.kind === "createJob") fileIds = args.payload.affectedFileIds ?? [];
    else if (args.kind === "queueRecommendations") fileIds = turso ? (await recommendationFileIds(ctx, member.tenantId, args.payload.recommendationIds ?? [])).ids : [];
    else {
      const id = ctx.db.normalizeId("cleanupJobs", String(args.payload.jobId ?? ""));
      const job = id ? inTenant(await ctx.db.get(id), member.tenantId) : null;
      fileIds = job?.action === "quarantine" ? job.affectedFileIds : [];
    }
    if (!Array.isArray(fileIds) || fileIds.length > 4000) throw new ConvexError("Select at most 4,000 files per cleanup request.");
    return { tenantId: member.tenantId, turso, fileIds: fileIds.map(String) };
  },
});

// Every exact cluster for these hashes: the keep candidates validatedFiles may read.
export const keepCandidates = internalQuery({
  args: { hashes: v.array(v.string()) },
  handler: async (ctx, args) => {
    const member = await requireRole(ctx, EDITORS);
    const ids = new Set<string>();
    for (const hash of [...new Set(args.hashes)].slice(0, 4000)) {
      const bucket = await ctx.db.query("duplicateClusters").withIndex("by_tenant_hashKey", q => q.eq("tenantId", member.tenantId).eq("hashKey", hash)).take(3);
      for (const cluster of bucket) if (cluster.type === "exact") {
        if (cluster.recommendedKeepFileId) ids.add(cluster.recommendedKeepFileId);
        for (const id of cluster.fileIds) ids.add(id);
      }
    }
    return [...ids];
  },
});

async function accessFor(ctx: any, tenantId: string, fileSnapshot: any): Promise<CatalogAccess> {
  if (await tenantFilesMode(ctx, tenantId) !== "turso") return convexAccess(ctx);
  if (!fileSnapshot) throw new ConvexError(REFRESH_FOR_TURSO);
  return { source: snapshotFromEntries(fileSnapshot), turso: true };
}

export const applyQueueQuarantine = internalMutation({
  args: { ...queueQuarantineArgs, fileSnapshot: v.optional(fileSnapshotValidator) },
  handler: async (ctx, { fileSnapshot, ...args }) => {
    const member = await requireRole(ctx, EDITORS);
    return await queueQuarantineFor(ctx, member, args, await accessFor(ctx, member.tenantId, fileSnapshot));
  },
});

export const applyQueueRecommendations = internalMutation({
  args: { ...queueRecommendationsArgs, fileSnapshot: v.optional(fileSnapshotValidator) },
  handler: async (ctx, { fileSnapshot, ...args }) => {
    const member = await requireRole(ctx, EDITORS);
    return await queueRecommendationsFor(ctx, member, args, await accessFor(ctx, member.tenantId, fileSnapshot));
  },
});

export const applyCreateJob = internalMutation({
  args: { ...createJobArgs, fileSnapshot: v.optional(fileSnapshotValidator) },
  handler: async (ctx, { fileSnapshot, ...args }) => {
    const member = await requireRole(ctx, EDITORS);
    return await createJobFor(ctx, member, args, await accessFor(ctx, member.tenantId, fileSnapshot));
  },
});

export const applyApproveJob = internalMutation({
  args: { ...approveJobArgs, fileSnapshot: v.optional(fileSnapshotValidator) },
  handler: async (ctx, { fileSnapshot, ...args }) => {
    const member = await requireRole(ctx, EDITORS);
    return await approveJobFor(ctx, member, args, await accessFor(ctx, member.tenantId, fileSnapshot));
  },
});

const APPLY: Record<Kind, any> = {
  queueQuarantine: internal.cleanupActions.applyQueueQuarantine,
  queueRecommendations: internal.cleanupActions.applyQueueRecommendations,
  createJob: internal.cleanupActions.applyCreateJob,
  approveJob: internal.cleanupActions.applyApproveJob,
};

async function run(ctx: any, kind: Kind, args: any): Promise<any> {
  const plan = await ctx.runQuery(internal.cleanupActions.selection, { kind, payload: args });
  if (!plan.turso) return await ctx.runMutation(APPLY[kind], args);
  const db = await tenantDatabase(ctx, plan.tenantId);
  try {
    const ids = new Set<string>(plan.fileIds);
    const snapshot: Record<string, CatalogDoc | null> = await readSnapshot(db.client, [...ids], plan.tenantId);
    const hashes = [...new Set(Object.values(snapshot).flatMap(doc => doc?.fullHash ? [doc.fullHash] : []))];
    if (hashes.length) for (const id of await ctx.runQuery(internal.cleanupActions.keepCandidates, { hashes })) ids.add(id);
    for (let attempt = 0; ; attempt++) {
      const missing = [...ids].filter(id => !Object.prototype.hasOwnProperty.call(snapshot, id));
      if (missing.length) Object.assign(snapshot, await readSnapshot(db.client, missing, plan.tenantId));
      try {
        return await ctx.runMutation(APPLY[kind], { ...args, fileSnapshot: snapshotEntries(snapshot) });
      } catch (error) {
        const miss = snapshotMissId(error);
        if (!miss || attempt >= MAX_SNAPSHOT_RETRIES) throw error;
        ids.add(miss);
      }
    }
  } catch (error) {
    // Validation messages pass through; Turso errors never carry a token.
    if (error instanceof ConvexError) throw error;
    throw new Error(safeError(error, db.secrets));
  }
}

export const queueQuarantine = action({ args: queueQuarantineArgs, handler: async (ctx, args): Promise<any> => await run(ctx, "queueQuarantine", args) });
export const queueRecommendations = action({ args: queueRecommendationsArgs, handler: async (ctx, args): Promise<any> => await run(ctx, "queueRecommendations", args) });
export const createJob = action({ args: createJobArgs, handler: async (ctx, args): Promise<any> => await run(ctx, "createJob", args) });
export const approveJob = action({ args: approveJobArgs, handler: async (ctx, args): Promise<any> => await run(ctx, "approveJob", args) });
