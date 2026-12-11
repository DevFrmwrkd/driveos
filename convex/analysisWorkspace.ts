import { ConvexError, getConvexSize, v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { analysisStateForTenant, catalogGeneration, ownsAnalysisRun } from "./catalogAnalysis";
import { tenantFilesMode } from "./filesBackend";

export const ANALYSIS_PAGE_ROWS = 64;
export const ANALYSIS_PAGE_BYTES = 256 * 1024;
export const MAX_ANALYSIS_ENTRY_BYTES = 192 * 1024;
export const MAX_ANALYSIS_STAGE_BYTES = 256 * 1024 * 1024;
export const MAX_ANALYSIS_ENTRIES = 300000;
const WORKSPACE_LIFETIME_MS = 20 * 60 * 1000;
const CLEANUP_DELAY_MS = 30 * 60 * 1000;
const cleanupReference = () => (internal as any).analysisWorkspace.discardWorkspace;

function boundedLimit(value: number | undefined) {
  return value === undefined ? 250000 : Number.isSafeInteger(value) && value >= 1 && value <= 1000000
    ? value : (() => { throw new ConvexError("Invalid explicit analysis file limit."); })();
}

export async function requireWorkspace(ctx: any, workspaceId: string, purpose?: string): Promise<any> {
  const id = ctx.db.normalizeId("analysisWorkspaces", workspaceId);
  const work = id ? await ctx.db.get(id) : null;
  if (!work || work.status !== "active" || (purpose && work.purpose !== purpose))
    throw new ConvexError("Analysis workspace is no longer active.");
  if (Date.now() > work.deadline) throw new ConvexError("Analysis exceeded its bounded runtime. No complete results were published.");
  const state = await analysisStateForTenant(ctx, work.tenantId);
  if (catalogGeneration(state) !== work.generation)
    throw new ConvexError("The catalog changed during analysis. Run Scan & Analyze again after scanning finishes.");
  if (work.owned ? !ownsAnalysisRun(state, work.analysisRunId) : Boolean(state?.scheduled))
    throw new ConvexError("Analysis workspace owner was superseded or canceled.");
  if (work.ownerFunctionId) {
    const owner = await ctx.db.system.get(work.ownerFunctionId);
    if (state?.analysisFunctionId !== work.ownerFunctionId || !owner || !["pending", "inProgress"].includes(owner.state?.kind))
      throw new ConvexError("Analysis workspace owner was superseded or canceled.");
  }
  return work;
}

export async function findEntry(ctx: any, workspaceId: string, kind: string, key: string): Promise<any> {
  return await ctx.db.query("analysisEntries").withIndex("by_workspace_kind_key", (q: any) =>
    q.eq("workspaceId", workspaceId).eq("kind", kind).eq("key", key)).first();
}

export async function putEntry(ctx: any, work: any, kind: string, key: string, value: any, knownEntry?: any): Promise<any> {
  if (kind.length > 64 || key.length > 1024) throw new ConvexError("Analysis staging key exceeds its bounded size.");
  const bytes = getConvexSize(value) + key.length * 3 + kind.length * 3 + 192;
  if (bytes > MAX_ANALYSIS_ENTRY_BYTES) throw new ConvexError("An analysis aggregate exceeded its bounded size. No complete results were published.");
  const existing = knownEntry === undefined ? await findEntry(ctx, String(work._id), kind, key) : knownEntry;
  const nextBytes = work.stageBytes - (existing?.bytes ?? 0) + bytes;
  const nextEntries = work.entryCount + (existing ? 0 : 1);
  if (nextBytes > MAX_ANALYSIS_STAGE_BYTES || nextEntries > MAX_ANALYSIS_ENTRIES)
    throw new ConvexError("Analysis exceeded its staging budget. No complete results were published.");
  if (existing) await ctx.db.patch(existing._id, { value, bytes });
  else await ctx.db.insert("analysisEntries", { workspaceId: String(work._id), tenantId: work.tenantId, kind, key, value, bytes });
  work.stageBytes = nextBytes; work.entryCount = nextEntries;
  await ctx.db.patch(work._id, { stageBytes: nextBytes, entryCount: nextEntries });
  return value;
}

export async function beginPublication(ctx: any, work: any): Promise<void> {
  await requireWorkspace(ctx, String(work._id), work.purpose);
  const state = await analysisStateForTenant(ctx, work.tenantId);
  if (!state) throw new ConvexError("Analysis publication requires its catalog state.");
  if (!work.owned && state.resultBuildRunId && state.resultBuildRunId !== String(work._id))
    throw new ConvexError("Incomplete results require a full analysis before rebuilding standalone results.");
  // Rewriting duplicate groups also hides the previous complete group set.
  await ctx.db.patch(state._id, { resultBuildRunId: String(work._id),
    ...(work.purpose === "duplicates" ? { duplicateResultGeneration: undefined } : {}) });
}

export async function finishPublication(ctx: any, work: any): Promise<void> {
  await requireWorkspace(ctx, String(work._id), work.purpose);
  const state = await analysisStateForTenant(ctx, work.tenantId);
  // Every duplicate group for this generation is now written and pruned. The
  // groups may be shown even if the recommendations that follow fail.
  if (state && work.purpose === "duplicates") await ctx.db.patch(state._id, { duplicateResultGeneration: work.generation });
  if (work.owned) return; // The parent publishes duplicate + recommendation results together.
  if (state && !state.scheduled && state.resultBuildRunId === String(work._id) && catalogGeneration(state) === work.generation)
    await ctx.db.patch(state._id, { resultBuildRunId: undefined });
}

export const startWorkspace = internalMutation({
  args: { tenantId: v.string(), purpose: v.string(), maxFiles: v.optional(v.number()), analysisRunId: v.optional(v.number()), generation: v.optional(v.number()), checkpointToken: v.optional(v.string()) },
  handler: async (ctx, args): Promise<any> => {
    if (!args.tenantId || !["duplicates", "recommendations"].includes(args.purpose)) throw new ConvexError("Invalid analysis workspace scope.");
    // The Convex engine (and the standalone runDuplicateDetection /
    // generateRecommendations entry points) read Convex file rows, which a
    // workspace on Turso no longer keeps current. analysisSql.ts analyses it.
    if (await tenantFilesMode(ctx, args.tenantId) === "turso")
      throw new ConvexError("This workspace's file rows live in Turso; its analysis runs on the SQL engine.");
    let state = await analysisStateForTenant(ctx, args.tenantId);
    if (state?.analysisCheckpoint && state.analysisCheckpoint.token !== args.checkpointToken)
      throw new ConvexError("A durable analysis owner is already active.");
    const generation = args.generation ?? catalogGeneration(state);
    if (generation !== catalogGeneration(state)) throw new ConvexError("The catalog changed before analysis started.");
    if (args.analysisRunId !== undefined && !ownsAnalysisRun(state, args.analysisRunId)) throw new ConvexError("Analysis owner is no longer current.");
    if (args.analysisRunId === undefined && state?.scheduled && !ownsAnalysisRun(state, undefined)) throw new ConvexError("Another analysis owner is active.");
    if (!state) {
      const value = { tenantId: args.tenantId, catalogGeneration: generation, analyzedGeneration: generation, dirtyCount: 0, scheduled: false, lastRunAt: 0 };
      state = { ...value, _id: await ctx.db.insert("analysisState", value) };
    }
    if (!state.scheduled) {
      // Standalone internal callers share the same publication marker. They
      // must not rebuild different result types concurrently and release one
      // another's fence while either result set is still incomplete.
      const otherPurpose = args.purpose === "duplicates" ? "recommendations" : "duplicates";
      const other = await ctx.db.query("analysisWorkspaces").withIndex("by_tenant_purpose_status", q =>
        q.eq("tenantId", args.tenantId).eq("purpose", otherPurpose).eq("status", "active")).take(3);
      for (const work of other) {
        if (!work.owned && work.generation === generation && work.deadline > Date.now())
          throw new ConvexError("Another standalone analysis workspace is already active.");
        await ctx.db.patch(work._id, { status: "discarding" });
        await ctx.scheduler.runAfter(0, cleanupReference(), { workspaceId: String(work._id) });
      }
    }
    const previous = await ctx.db.query("analysisWorkspaces").withIndex("by_tenant_purpose_status", q =>
      q.eq("tenantId", args.tenantId).eq("purpose", args.purpose).eq("status", "active")).take(3);
    for (const work of previous) {
      const sameOwner = work.analysisRunId === args.analysisRunId && work.generation === generation && work.owned === Boolean(state.scheduled)
        && work.ownerFunctionId === (state.scheduled ? state.analysisFunctionId : undefined);
      if (sameOwner && work.deadline > Date.now()) {
        if (!work.owned) throw new ConvexError("Another standalone analysis workspace is already active.");
        return work;
      }
      await ctx.db.patch(work._id, { status: "discarding" });
      await ctx.scheduler.runAfter(0, cleanupReference(), { workspaceId: String(work._id) });
    }
    const now = Date.now();
    const deadline = state.analysisCheckpoint?.deadline ?? now + WORKSPACE_LIFETIME_MS;
    if (!Number.isFinite(deadline) || deadline <= now) throw new ConvexError("Analysis exceeded its bounded runtime.");
    const expiresAt = state.analysisCheckpoint ? deadline + 10 * 60 * 1000 : now + CLEANUP_DELAY_MS;
    const value = { tenantId: args.tenantId, purpose: args.purpose, generation, ...(args.analysisRunId === undefined ? {} : { analysisRunId: args.analysisRunId }),
      owned: Boolean(state.scheduled), ...(state.scheduled && state.analysisFunctionId ? { ownerFunctionId: state.analysisFunctionId } : {}),
      maxFiles: boundedLimit(args.maxFiles), cursor: null, sequence: 0, filesRead: 0,
      stageBytes: 0, entryCount: 0, phase: "collect", status: "active", deadline, expiresAt };
    const id = await ctx.db.insert("analysisWorkspaces", value);
    await ctx.scheduler.runAfter(expiresAt - now, cleanupReference(), { workspaceId: String(id), expiredOnly: true });
    return { ...value, _id: id };
  },
});

// Run-scoped scratch only. An expired/canceled worker can discard its own
// staging, but can never clear publication fences or delete catalog documents.
export const discardWorkspace = internalMutation({
  args: { workspaceId: v.string(), expiredOnly: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("analysisWorkspaces", args.workspaceId);
    const work = id ? await ctx.db.get(id) : null;
    if (!work) return { done: true };
    if (args.expiredOnly && work.status === "active" && work.expiresAt > Date.now()) {
      await ctx.scheduler.runAfter(work.expiresAt - Date.now(), cleanupReference(), args);
      return { done: false };
    }
    await ctx.db.patch(work._id, { status: "discarding" });
    const page = await ctx.db.query("analysisEntries").withIndex("by_workspace_kind_key", q => q.eq("workspaceId", args.workspaceId))
      .paginate({ cursor: null, numItems: ANALYSIS_PAGE_ROWS, maximumBytesRead: ANALYSIS_PAGE_BYTES });
    for (const row of page.page) await ctx.db.delete(row._id);
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, cleanupReference(), args);
      return { done: false };
    }
    await ctx.db.delete(work._id);
    return { done: true };
  },
});

// PR B: a workspace on Turso never uses these scratch tables (analysisSql.ts).
// Before PR C drops them, this empties one workspace's leftovers. It deletes
// only workspaces that are no longer active or whose deadline has passed;
// call until done is true. Each call discards at most one workspace's page.
export const drainTenant = internalMutation({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => {
    const now = Date.now();
    let remaining = 0;
    for (const purpose of ["duplicates", "recommendations"]) {
      for (const status of ["active", "discarding", "completed", "failed"]) {
        const rows = await ctx.db.query("analysisWorkspaces").withIndex("by_tenant_purpose_status", q =>
          q.eq("tenantId", args.tenantId).eq("purpose", purpose).eq("status", status)).take(50);
        for (const work of rows) {
          if (work.status === "active" && work.deadline > now && work.expiresAt > now) { remaining++; continue; }
          const page = await ctx.db.query("analysisEntries").withIndex("by_workspace_kind_key", q => q.eq("workspaceId", String(work._id)))
            .paginate({ cursor: null, numItems: ANALYSIS_PAGE_ROWS, maximumBytesRead: ANALYSIS_PAGE_BYTES });
          for (const row of page.page) await ctx.db.delete(row._id);
          if (page.isDone) await ctx.db.delete(work._id);
          else if (work.status !== "discarding") await ctx.db.patch(work._id, { status: "discarding" });
          return { done: false, activeKept: remaining };
        }
      }
    }
    return { done: true, activeKept: remaining };
  },
});
