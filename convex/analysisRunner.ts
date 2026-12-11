import { ConvexError, v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { analysisStateForTenant, catalogGeneration, ownsAnalysisRun } from "./catalogAnalysis";
import { tenantFilesMode } from "./filesBackend";

// One transaction advances one already bounded analysis page. The successor is
// scheduled in the same commit as its checkpoint; no action accumulates the
// thousands of system calls needed by a large catalog.
export const MAX_DURABLE_ANALYSIS_MS = 2 * 60 * 60 * 1000;
const runner = () => (internal as any).analysisRunner;
const workspaceApi = () => (internal as any).analysisWorkspace;
const scopeArgs = { tenantId: v.string(), analysisRunId: v.optional(v.number()) };

export const begin = internalMutation({
  args: { ...scopeArgs, generation: v.number(), claimedDirtyCount: v.optional(v.number()),
    scanSessionId: v.optional(v.string()), machineId: v.optional(v.string()), automatic: v.boolean(), maxFiles: v.number() },
  handler: async (ctx, args): Promise<any> => {
    const state = await analysisStateForTenant(ctx, args.tenantId);
    if (!ownsAnalysisRun(state, args.analysisRunId) || !state.analysisClaimed || state.analysisCheckpoint) return { started: false };
    // Promote a legacy unnumbered starter once. Its delayed completion/error
    // can no longer settle the numbered durable run.
    const analysisRunId = state.analysisRunId ?? 1;
    const checkpoint = { generation: args.generation, purpose: "duplicates" as const, token: crypto.randomUUID(),
      deadline: Date.now() + MAX_DURABLE_ANALYSIS_MS, automatic: args.automatic, maxFiles: args.maxFiles,
      ...(args.claimedDirtyCount === undefined ? {} : { claimedDirtyCount: args.claimedDirtyCount }),
      ...(args.scanSessionId === undefined ? {} : { scanSessionId: args.scanSessionId }),
      ...(args.machineId === undefined ? {} : { machineId: args.machineId }) };
    // A workspace on Turso: the SQL engine (analysisSql.ts) reads its rows; the
    // temporary analysis tables are never used for it.
    if (await tenantFilesMode(ctx, args.tenantId) === "turso") {
      const sqlCheckpoint = { ...checkpoint, engine: "sql" as const, phase: "count", cursor: null, runToken: crypto.randomUUID() };
      const analysisFunctionId = await ctx.scheduler.runAfter(0, (internal as any).analysisSql.step,
        { tenantId: args.tenantId, analysisRunId, token: sqlCheckpoint.token });
      await ctx.db.patch(state._id, { analysisRunId, analysisFunctionId, analysisCheckpoint: sqlCheckpoint });
      return { started: true, engine: "sql" };
    }
    const analysisFunctionId = await ctx.scheduler.runAfter(0, runner().advance,
      { tenantId: args.tenantId, analysisRunId, token: checkpoint.token });
    await ctx.db.patch(state._id, { analysisRunId, analysisFunctionId, analysisCheckpoint: checkpoint });
    return { started: true };
  },
});

async function retireWorkspace(ctx: any, workspaceId: string | undefined, scope: { tenantId: string; analysisRunId: number }) {
  if (!workspaceId) return;
  const id = ctx.db.normalizeId("analysisWorkspaces", workspaceId), work = id ? await ctx.db.get(id) : null;
  if (!work || work.tenantId !== scope.tenantId || work.analysisRunId !== scope.analysisRunId || !work.owned) return;
  await ctx.db.patch(work._id, { status: "discarding" });
  await ctx.scheduler.runAfter(0, workspaceApi().discardWorkspace, { workspaceId });
}

export const advance = internalMutation({
  args: { tenantId: v.string(), analysisRunId: v.number(), token: v.string() },
  handler: async (ctx, args): Promise<any> => {
    const state = await analysisStateForTenant(ctx, args.tenantId), saved = state?.analysisCheckpoint;
    if (!ownsAnalysisRun(state, args.analysisRunId) || saved?.token !== args.token) return { ignored: true };
    const checkpoint: any = { ...saved };
    let workspaceId: string | undefined = checkpoint.workspaceId;
    try {
      const owner: any = state.analysisFunctionId ? await ctx.db.system.get(state.analysisFunctionId) : null;
      if (!owner || !["pending", "inProgress"].includes(owner.state?.kind))
        throw new ConvexError("The analysis worker was canceled or stopped before its next page.");
      if (Date.now() >= checkpoint.deadline)
        throw new ConvexError("Analysis exceeded its two-hour runtime limit. Previous complete results were preserved where publication had not begun.");
      if (catalogGeneration(state) !== checkpoint.generation)
        throw new ConvexError("The catalog changed during analysis. Run Scan & Analyze again after scanning finishes.");
      let work: any;
      if (!workspaceId) {
        work = await ctx.runMutation(workspaceApi().startWorkspace, { tenantId: args.tenantId,
          purpose: checkpoint.purpose, analysisRunId: args.analysisRunId, generation: checkpoint.generation,
          maxFiles: checkpoint.maxFiles, checkpointToken: args.token });
        workspaceId = String(work._id);
        checkpoint.workspaceId = workspaceId;
      } else {
        const id = ctx.db.normalizeId("analysisWorkspaces", workspaceId);
        work = id ? await ctx.db.get(id) : null;
      }
      if (!work || work.tenantId !== args.tenantId || work.analysisRunId !== args.analysisRunId ||
          work.generation !== checkpoint.generation || work.purpose !== checkpoint.purpose || !work.owned)
        throw new ConvexError("Analysis checkpoint no longer belongs to this run.");
      const duplicateSteps: Record<string, any> = { collect: internal.duplicates.collectDuplicatePage,
        publish: internal.duplicates.publishDuplicatePage, prune: internal.duplicates.pruneDuplicatePage };
      const recommendationSteps: Record<string, any> = { collect: work.sequence === 0
        ? internal.recommendations.initRecommendationWorkspace : internal.recommendations.collectRecommendationPage,
        projects: internal.recommendations.stageRecommendationProjects, duplicates: internal.recommendations.collectDuplicateRecommendationPage,
        ready: internal.recommendations.beginRecommendationPublication, delete: internal.recommendations.publishRecommendationBatch,
        insert: internal.recommendations.publishRecommendationBatch };
      const next = (checkpoint.purpose === "duplicates" ? duplicateSteps : recommendationSteps)[work.phase];
      if (!next) throw new ConvexError("Invalid durable analysis phase.");
      // Convex 1.40 executes this in a subtransaction. A bounded-page exception
      // rolls back that page before the outer mutation records failure.
      const progress: any = await ctx.runMutation(next, { workspaceId, sequence: work.sequence });
      if (progress.phase === "done") {
        await retireWorkspace(ctx, workspaceId, args);
        if (checkpoint.purpose === "duplicates") {
          checkpoint.purpose = "recommendations";
          delete checkpoint.workspaceId;
          workspaceId = undefined;
        } else {
          if (checkpoint.automatic) await ctx.runMutation(internal.scans.recordAnalysisComplete, {
            tenantId: args.tenantId, analysisRunId: args.analysisRunId, checkpointToken: args.token,
            catalogGeneration: checkpoint.generation, scanSessionId: checkpoint.scanSessionId, machineId: checkpoint.machineId });
          else await ctx.runMutation(internal.scans.finishManualAnalysis, { tenantId: args.tenantId,
            analysisRunId: args.analysisRunId, checkpointToken: args.token, catalogGeneration: checkpoint.generation, success: true });
          return { completed: true };
        }
      }
      checkpoint.token = crypto.randomUUID();
      const analysisFunctionId = await ctx.scheduler.runAfter(0, runner().advance,
        { tenantId: args.tenantId, analysisRunId: args.analysisRunId, token: checkpoint.token });
      if (workspaceId) await ctx.db.patch(work._id, { ownerFunctionId: analysisFunctionId });
      await ctx.db.patch(state._id, { analysisFunctionId, analysisCheckpoint: checkpoint });
      return { continued: true, purpose: checkpoint.purpose };
    } catch (error) {
      await retireWorkspace(ctx, workspaceId, args);
      if (checkpoint.automatic) await ctx.runMutation(internal.scans.restoreAnalysisAfterFailure, {
        tenantId: args.tenantId, analysisRunId: args.analysisRunId, checkpointToken: args.token,
        claimedDirtyCount: checkpoint.claimedDirtyCount ?? 0, catalogGeneration: checkpoint.generation, error: String(error) });
      else await ctx.runMutation(internal.scans.finishManualAnalysis, { tenantId: args.tenantId,
        analysisRunId: args.analysisRunId, checkpointToken: args.token, catalogGeneration: checkpoint.generation, success: false, error: String(error) });
      return { failed: true, error: String(error) };
    }
  },
});
