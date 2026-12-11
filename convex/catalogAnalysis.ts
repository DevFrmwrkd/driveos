interface CatalogAnalysisState {
  dirtyCount?: number;
  catalogGeneration?: number;
  analyzedGeneration?: number;
  scheduled?: boolean;
  analysisRunId?: number;
  analysisFunctionId?: string;
  analysisCheckpoint?: { deadline: number };
  scanAnalysisRequestVersion?: number;
  scanAnalysisResolvedVersion?: number;
  resultBuildRunId?: string;
  duplicateResultGeneration?: number;
  restoreAnalysisRequestVersion?: number;
  restoreAnalysisResolvedVersion?: number;
}

export const ANALYSIS_DEBOUNCE_MS = 5 * 60 * 1000;
export const ANALYSIS_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function hasRequestedScanAnalysis(state: CatalogAnalysisState | null | undefined): boolean {
  return (state?.scanAnalysisRequestVersion ?? 0) > (state?.scanAnalysisResolvedVersion ?? 0);
}

// A confirmed restore asks for the same explicit analysis as a scan. Missing
// versions describe workspaces that never restored a file.
export function hasRequestedRestoreAnalysis(state: CatalogAnalysisState | null | undefined): boolean {
  return (state?.restoreAnalysisRequestVersion ?? 0) > (state?.restoreAnalysisResolvedVersion ?? 0);
}

export function analysisFollowUpDelay(lastRunAt: number, now: number): number {
  return Math.max(ANALYSIS_DEBOUNCE_MS, lastRunAt + ANALYSIS_MIN_INTERVAL_MS - now);
}

export function ownsAnalysisRun(state: CatalogAnalysisState | null | undefined, runId: number | undefined): boolean {
  return Boolean(state?.scheduled && (runId === undefined
    ? state.analysisRunId === undefined && !state.analysisFunctionId
    : state.analysisRunId === runId));
}

// Missing generations describe the legacy catalog and its existing analysis.
export function catalogGeneration(state: CatalogAnalysisState | null | undefined): number {
  return state?.catalogGeneration ?? 0;
}

export function catalogAnalysisIsCurrent(state: CatalogAnalysisState | null | undefined): boolean {
  // Publication is batched. Even an unchanged catalog must not expose a mix of
  // old and newly rebuilt rows, or let a cached client approve partial results.
  return !state?.resultBuildRunId && catalogGeneration(state) <= (state?.analyzedGeneration ?? 0);
}

// Duplicate groups publish before recommendations. Once every group for the
// current generation is written and pruned, the Duplicate Center may show them
// while recommendations are still rebuilding, or after recommendations failed.
export function duplicateResultsAreCurrent(state: CatalogAnalysisState | null | undefined): boolean {
  return catalogAnalysisIsCurrent(state) ||
    (state?.duplicateResultGeneration !== undefined && state.duplicateResultGeneration === catalogGeneration(state));
}

export async function analysisStateForTenant(ctx: any, tenantId: string) {
  return await ctx.db.query("analysisState").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).first();
}

// Recommendations also depend on project state and cleanup rules. Advance the
// same publication fence as file changes, using one indexed read and write.
export async function invalidateAnalysisInputs(ctx: any, tenantId: string) {
  const state = await analysisStateForTenant(ctx, tenantId);
  if (state) {
    await ctx.db.patch(state._id, { dirtyCount: state.dirtyCount + 1,
      catalogGeneration: catalogGeneration(state) + 1 });
  } else {
    await ctx.db.insert("analysisState", { tenantId, dirtyCount: 1, catalogGeneration: 1,
      analyzedGeneration: 0, scheduled: false, lastRunAt: 0 });
  }
}

// Deleting a file invalidates all cached aggregate claims in one write. Public
// readers do not fan out over every recommendation/cluster to discover ghosts.
export async function cachedAnalysisIsCurrent(ctx: any, tenantId: string): Promise<boolean> {
  return catalogAnalysisIsCurrent(await analysisStateForTenant(ctx, tenantId));
}

export async function cachedDuplicatesAreCurrent(ctx: any, tenantId: string): Promise<boolean> {
  return duplicateResultsAreCurrent(await analysisStateForTenant(ctx, tenantId));
}

// The publication fence hides partly rebuilt results until a complete analysis
// clears it. It blocks cleanup approval only while its builder can still write.
// A failed, canceled or expired build leaves its partial results hidden, but
// approval stays available because it revalidates every file and keep copy.
export async function publicationInProgress(ctx: any, state: CatalogAnalysisState | null | undefined): Promise<boolean> {
  if (!state?.resultBuildRunId) return false;
  if (state.analysisCheckpoint) {
    const owner = state.analysisFunctionId ? await ctx.db.system.get(state.analysisFunctionId) : null;
    if (state.analysisCheckpoint.deadline <= Date.now() || !owner || !["pending", "inProgress"].includes(owner.state?.kind)) return false;
  }
  // The SQL engine (workspaces on Turso) fences with "sql:<runToken>": in
  // progress while its checkpoint exists, before its deadline, and its owning
  // function is pending or running (checked above).
  if (state.resultBuildRunId.startsWith("sql:"))
    return Boolean(state.analysisCheckpoint && (state.analysisCheckpoint as any).runToken === state.resultBuildRunId.slice(4));
  const id = ctx.db.normalizeId("analysisWorkspaces", state.resultBuildRunId);
  const work = id ? await ctx.db.get(id) : null;
  if (work?.status !== "active" || work.deadline <= Date.now()) return false;
  if (work.owned) {
    if (!ownsAnalysisRun(state, work.analysisRunId)) return false;
    if (work.ownerFunctionId) {
      if (state.analysisFunctionId !== work.ownerFunctionId) return false;
      const owner = await ctx.db.system.get(work.ownerFunctionId);
      if (!owner || !["pending", "inProgress"].includes(owner.state?.kind)) return false;
    }
  }
  return true;
}

export function canPublishAnalysis(state: CatalogAnalysisState | null | undefined, capturedGeneration: number | undefined): boolean {
  // An older in-flight action has no generation receipt. It must not clear an
  // invalidation created by a newer deletion.
  return capturedGeneration !== undefined && catalogGeneration(state) === capturedGeneration;
}
