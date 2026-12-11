// Duplicate and recommendation analysis for workspaces on Turso (PR B, §2.9).
//
// analysisRunner.begin saves a checkpoint with engine "sql" and schedules
// `step`. Each step does one bounded unit of work in this action (at most
// about 60 s of Turso time), then commits through `commitStep`, which checks
// run ownership, the single-use token, the deadline, an unchanged Convex
// catalog generation and an empty outbox; applies the unit's writes in a
// subtransaction (`applyPhase`, so a failed unit rolls back alone); rotates
// the token, saves the cursor and schedules the next step — the same pattern
// as analysisRunner.advance, with the same failure and completion functions.
//
// Turso changes are detected with catalog_state.generation: every analysis
// read returns it, and a change since the count phase stops the run (D7).
//
// Phases: count -> exact -> likely -> prune -> recStart -> recScan ->
// recProjects -> recDuplicates -> finish.
//
// "Same groups" as the Convex engine: same keys, counts, totals, member sets
// and keeper; on an exact score tie SQL keeps the lower id. Recommendations
// may select files in a different order; eligibility, caps and totals match.
import { ConvexError, getConvexSize, v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { analysisStateForTenant, catalogGeneration, ownsAnalysisRun } from "./catalogAnalysis";
import { outboxPending } from "./catalogOutboxQueue";
import { writeCluster } from "./duplicates";
import { MAX_STORED_MEMBERS, storedMember } from "./duplicateMembers";
import { unmarkedUserDecision, USER_RESOLUTION } from "./duplicateResolution";
import { protectedFile } from "./jobUtils";
import { workspaceSettings } from "./settings";
import { safeError } from "./filesStoreConfig";
import { docFromFileRow, readFilesByIds, tenantDatabase, type CatalogDoc } from "./fileCatalog";
import {
  archiveRecommendation, cacheRecommendation, cloudBackupRecommendation, duplicateRecommendation, MAX_OPEN_CLUSTER_ROWS, MAX_PROJECT_BYTES,
  MAX_REC_FILE_IDS, MAX_REC_PROJECTS, moveToWarmRecommendation, projectLimitNotes, proxyRecommendation, type Aggregate,
} from "./recommendations";
import type { PipelineClient } from "../packages/shared/src/filesStore/pipeline";
import { fileRowFromSql } from "../packages/shared/src/filesStore/rows";
import {
  COUNT_ACTIVE_FILES, duplicateGroupPage, generationOf, MAX_PAGE_GROUPS, projectSelection, projectTotals, READ_GENERATION, recommendationCandidates,
} from "../packages/shared/src/filesStore/catalog";

const STEP_BUDGET_MS = 60_000;
const PRUNE_PAGE = 64;
const PROJECT_PAGE_ROWS = 8;
const CLUSTERS_PER_STEP = 8;
const CHANGED = "The catalog changed during analysis. Run Scan & Analyze again after scanning finishes.";
const scopeArgs = { tenantId: v.string(), analysisRunId: v.number(), token: v.string() };

type Agg = Aggregate & { ids: string[] };
const emptyAgg = (): Agg => ({ count: 0, totalBytes: 0, selectedCount: 0, selectedBytes: 0, ids: [] });
function addToAgg(agg: Agg, file: { _id: string; sizeBytes: number }, select = true) {
  if (!Number.isFinite(file.sizeBytes) || file.sizeBytes < 0) return; // A malformed size cannot be suggested.
  agg.count++;
  agg.totalBytes += file.sizeBytes;
  if (!select || agg.selectedCount >= MAX_REC_FILE_IDS) return;
  agg.ids.push(file._id);
  agg.selectedCount++;
  agg.selectedBytes += file.sizeBytes;
}
const selectionOf = (agg: Agg) => ({ aggregate: agg, affectedFileIds: agg.ids, affectedBytes: agg.selectedBytes });

// ---- Convex reads used by steps ------------------------------------------------

export const stepState = internalQuery({
  args: scopeArgs,
  handler: async (ctx, args) => {
    const state = await analysisStateForTenant(ctx, args.tenantId);
    const checkpoint: any = state?.analysisCheckpoint;
    if (!ownsAnalysisRun(state, args.analysisRunId) || checkpoint?.token !== args.token || checkpoint.engine !== "sql") return null;
    return checkpoint;
  },
});

/** Cleanup rules of the projects a page of files belongs to (this workspace only; oversized projects are flagged). */
export const projectRules = internalQuery({
  args: { tenantId: v.string(), projectIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const out: Record<string, any> = {};
    for (const projectId of [...new Set(args.projectIds)].slice(0, 200)) {
      const id = ctx.db.normalizeId("projects", projectId);
      const project = id ? await ctx.db.get(id) : null;
      if (project && getConvexSize(project) > MAX_PROJECT_BYTES) out[projectId] = { oversized: true };
      else if (project?.tenantId === args.tenantId) out[projectId] = { oversized: false, status: project.status,
        cacheDelete: project.cleanupRules?.cacheDelete, proxyDelete: project.cleanupRules?.proxyDelete };
      else out[projectId] = null;
    }
    return out;
  },
});

export const projectPage = internalQuery({
  args: { tenantId: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("projects").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId))
      .paginate({ cursor: args.cursor, numItems: PROJECT_PAGE_ROWS, maximumRowsRead: PROJECT_PAGE_ROWS, maximumBytesRead: 128 * 1024 } as any);
    return {
      isDone: page.isDone, continueCursor: page.continueCursor,
      projects: page.page.map(project => getConvexSize(project) > MAX_PROJECT_BYTES ? { _id: String(project._id), oversized: true }
        : { _id: String(project._id), oversized: false, name: project.name, status: project.status, tier: project.tier, storageHealthScore: project.storageHealthScore }),
    };
  },
});

/** Open exact groups by wasted size, and the files reserved by active quarantine jobs (D6). */
export const clusterPage = internalQuery({
  args: { tenantId: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("duplicateClusters")
      .withIndex("by_tenant_status_wasted", q => q.eq("tenantId", args.tenantId).eq("status", "open"))
      .order("desc").paginate({ cursor: args.cursor, numItems: CLUSTERS_PER_STEP } as any);
    const reserved = new Set<string>();
    let overflow = false;
    for (const status of ["approved", "queued", "running"]) {
      const jobs = await ctx.db.query("cleanupJobs").withIndex("by_tenant_status", q => q.eq("tenantId", args.tenantId).eq("status", status)).take(201);
      if (jobs.length > 200) overflow = true;
      for (const job of jobs) if (job.action === "quarantine") for (const id of job.affectedFileIds) reserved.add(id);
    }
    return {
      isDone: page.isDone, continueCursor: page.continueCursor, reserved: [...reserved], overflow,
      clusters: page.page.map(c => ({ _id: String(c._id), tenantId: c.tenantId, type: c.type, status: c.status, hashKey: c.hashKey,
        recommendedKeepFileId: c.recommendedKeepFileId ?? null, fileIds: c.fileIds })),
    };
  },
});

// ---- One unit of work per step (action side) --------------------------------------

const capNoteOf = (listed: number, total: number) => {
  const unlisted = Math.max(0, total - listed);
  return unlisted > 0 ? ` This group lists the ${listed.toLocaleString()} most trusted copies; ${unlisted.toLocaleString()} more are listed after these are cleaned up.` : "";
};

export function clustersFromRows(rows: Record<string, any>[], type: "exact" | "likely", tenantId: string) {
  const groups = new Map<string, Record<string, any>[]>();
  for (const raw of rows) {
    const list = groups.get(String(raw.h));
    if (list) list.push(raw); else groups.set(String(raw.h), [raw]);
  }
  return [...groups.entries()].map(([hashKey, members]) => {
    const docs = members.map(raw => docFromFileRow(fileRowFromSql(raw), tenantId));
    const keep = docs[0]; // rank 1 of the same statement
    const total = Number(members[0].total);
    const wastedBytes = keep.sizeBytes * (docs.length - 1);
    return {
      type, hashKey, fileIds: docs.map(doc => doc._id), projectIds: Array.from(new Set(docs.map(doc => doc.projectId).filter(Boolean))) as string[],
      totalBytes: keep.sizeBytes * docs.length, wastedBytes, fileCount: docs.length, recommendedKeepFileId: keep._id,
      riskLevel: type === "exact" ? keep.riskLevel : "yellow",
      explanation: (type === "exact"
        ? `Found ${docs.length} exact duplicates of "${keep.name}" across different locations. Wasting ${(wastedBytes / (1024 ** 3)).toFixed(1)} GB. Keep recommended: "${keep.path}"`
        : `Found ${docs.length} likely duplicates of "${keep.name}" based on quick hashing. Needs review.`) + capNoteOf(docs.length, total),
      members: docs.slice(0, MAX_STORED_MEMBERS).map(storedMember),
    };
  });
}

async function groupsUnit(client: PipelineClient, kind: "exact" | "likely", cursor: string, tenantId: string) {
  const [result] = await client.execute([duplicateGroupPage(kind, cursor)]);
  const rows = result.rows;
  if (!rows.length) return { kind: "groups", clusters: [], nextCursor: cursor, done: true, generation: null };
  const keyed = Number(rows[0].keyed_groups), paged = Number(rows[0].page_groups);
  return {
    kind: "groups", clusters: clustersFromRows(rows, kind, tenantId), nextCursor: String(rows[rows.length - 1].h),
    done: keyed < MAX_PAGE_GROUPS && paged === keyed, generation: Number(rows[0].generation),
  };
}

async function readGeneration(client: PipelineClient) {
  const [result] = await client.execute([READ_GENERATION]);
  return generationOf(result.rows);
}

async function scanUnit(ctx: any, client: PipelineClient, tenantId: string, rec: any, deadline: number) {
  const next = { ...rec, cache: { ...rec.cache, ids: [...rec.cache.ids] }, proxies: { ...rec.proxies, ids: [...rec.proxies.ids] } };
  const settings = rec.settings;
  let generation: number | null = null;
  for (;;) {
    const [page, current] = await client.execute([recommendationCandidates(next.cursor), READ_GENERATION]);
    generation = generationOf(current.rows);
    const docs = page.rows.map(raw => docFromFileRow(fileRowFromSql(raw), tenantId));
    const projectIds = [...new Set(docs.flatMap(doc => doc.projectId ? [doc.projectId] : []))];
    const rules: Record<string, any> = {};
    for (let i = 0; i < projectIds.length; i += 200)
      Object.assign(rules, await ctx.runQuery(internal.analysisSql.projectRules, { tenantId, projectIds: projectIds.slice(i, i + 200) }));
    for (const doc of docs) {
      let project: any = null;
      if (doc.projectId) {
        project = rules[doc.projectId] ?? null;
        // Skip an oversized project and its files rather than apply its rules unread.
        if (project?.oversized) continue;
      }
      if (settings.cacheDelete && project?.cacheDelete !== false && !protectedFile(doc) && ["CACHE", "RENDER_PREVIEW"].includes(doc.classification))
        addToAgg(next.cache, doc);
      if (!project) continue;
      const delivered = project.status === "delivered" || project.status === "archived";
      if (delivered && settings.proxyDelete && project.proxyDelete !== false && !protectedFile(doc) && doc.classification === "PROXY")
        addToAgg(next.proxies, doc);
    }
    if (docs.length) next.cursor = docs[docs.length - 1]._id;
    if (docs.length < 2000) return { kind: "recScan", rec: next, done: true, generation };
    if (Date.now() > deadline) return { kind: "recScan", rec: next, done: false, generation };
  }
}

async function aggregateOf(client: PipelineClient, scope: { projectId: string; classification?: string; source?: string }, select: boolean): Promise<Agg> {
  const [totals, selection] = await client.execute(select ? [projectTotals(scope), projectSelection(scope)] : [projectTotals(scope)]);
  const ids = select ? selection.rows.map(row => String(row.id)) : [];
  const selectedBytes = select ? selection.rows.reduce((sum, row) => sum + Number(row.size_bytes), 0) : 0;
  return { count: Number(totals.rows[0].n), totalBytes: Number(totals.rows[0].bytes), selectedCount: ids.length, selectedBytes, ids };
}

async function projectsUnit(ctx: any, client: PipelineClient, tenantId: string, rec: any) {
  const page = await ctx.runQuery(internal.analysisSql.projectPage, { tenantId, cursor: rec.projectCursor ?? null });
  const projects = page.projects.slice(0, Math.max(0, MAX_REC_PROJECTS - rec.projectCount));
  const projectsOverLimit = rec.projectsOverLimit || projects.length < page.projects.length;
  let oversizedProjects = rec.oversizedProjects ?? 0;
  const outputs = [];
  for (const project of projects) {
    if (project.oversized) { oversizedProjects++; continue; }
    const projectId = project._id;
    if (project.status === "delivered" && (project.tier === "hot" || project.storageHealthScore >= 80)) {
      const selection = selectionOf(await aggregateOf(client, { projectId }, true));
      if (project.tier === "hot") outputs.push(moveToWarmRecommendation(project, projectId, selection));
      if (project.storageHealthScore >= 80) outputs.push(archiveRecommendation(project, projectId, selection));
    }
    if (project.status === "active" || project.status === "review") {
      const local = await aggregateOf(client, { projectId, classification: "EXPORT_FINAL", source: "local" }, true);
      const cloud = await aggregateOf(client, { projectId, classification: "EXPORT_FINAL", source: "cloud" }, false);
      if (local.count > 0 && cloud.count === 0) outputs.push(cloudBackupRecommendation(project, projectId, selectionOf(local)));
    }
  }
  return { kind: "recProjects", outputs, projectCursor: page.continueCursor, projectCount: rec.projectCount + projects.length,
    projectsOverLimit, oversizedProjects, done: page.isDone || projectsOverLimit, generation: await readGeneration(client) };
}

async function duplicatesUnit(ctx: any, client: PipelineClient, tenantId: string, rec: any) {
  const dup: Agg = { ...rec.dup, ids: [...rec.dup.ids] };
  let clustersRead = rec.clustersRead ?? 0;
  if (dup.selectedCount >= MAX_REC_FILE_IDS || clustersRead >= MAX_OPEN_CLUSTER_ROWS)
    return { kind: "recDuplicates", dup, clusterCursor: rec.clusterCursor ?? null, clustersRead, done: true, generation: await readGeneration(client) };
  const page = await ctx.runQuery(internal.analysisSql.clusterPage, { tenantId, cursor: rec.clusterCursor ?? null });
  const reserved = new Set<string>(page.reserved);
  const selected = new Set<string>(dup.ids);
  const clusters = page.clusters.slice(0, MAX_OPEN_CLUSTER_ROWS - clustersRead);
  const rows = await readFilesByIds(client, clusters.flatMap((c: any) => c.recommendedKeepFileId ? [c.recommendedKeepFileId, ...c.fileIds] : []), tenantId);
  const live = (id: string): CatalogDoc | null => { const doc = rows.get(id); return doc && doc.deletedAt === undefined ? doc : null; };
  for (const cluster of clusters) {
    clustersRead++;
    if (page.overflow || cluster.tenantId !== tenantId || cluster.status !== "open" || cluster.type !== "exact" || typeof cluster.recommendedKeepFileId !== "string") continue;
    const keep = live(cluster.recommendedKeepFileId);
    if (!keep || reserved.has(keep._id) || !keep.fullHash || keep.fullHash !== cluster.hashKey) continue;
    for (const id of cluster.fileIds) {
      if (id === cluster.recommendedKeepFileId || selected.has(id)) continue;
      const file = live(id);
      if (file?.source === "local" && !reserved.has(id) && file.fullHash === cluster.hashKey && !protectedFile(file) && selected.size < MAX_REC_FILE_IDS) {
        addToAgg(dup, file);
        selected.add(id);
      }
    }
  }
  const done = page.isDone || clustersRead >= MAX_OPEN_CLUSTER_ROWS || dup.selectedCount >= MAX_REC_FILE_IDS;
  return { kind: "recDuplicates", dup, clusterCursor: page.continueCursor, clustersRead, done, generation: await readGeneration(client) };
}

export async function runUnit(ctx: any, client: PipelineClient, tenantId: string, checkpoint: any): Promise<any> {
  const deadline = Date.now() + STEP_BUDGET_MS;
  switch (checkpoint.phase) {
    case "count": {
      const [result] = await client.execute([COUNT_ACTIVE_FILES]);
      return { kind: "count", total: Number(result.rows[0].n), generation: Number(result.rows[0].generation) };
    }
    case "exact": case "likely": return await groupsUnit(client, checkpoint.phase, checkpoint.cursor ?? "", tenantId);
    case "prune": return { kind: "prune", generation: await readGeneration(client) };
    case "recStart": return { kind: "recStart" };
    case "recScan": return await scanUnit(ctx, client, tenantId, checkpoint.rec, deadline);
    case "recProjects": return await projectsUnit(ctx, client, tenantId, checkpoint.rec);
    case "recDuplicates": return await duplicatesUnit(ctx, client, tenantId, checkpoint.rec);
    case "finish": return { kind: "finish", generation: await readGeneration(client) };
    default: throw new ConvexError("Invalid SQL analysis phase.");
  }
}

export const step = internalAction({
  args: scopeArgs,
  handler: async (ctx, args): Promise<any> => {
    const checkpoint = await ctx.runQuery(internal.analysisSql.stepState, args);
    if (!checkpoint) return { ignored: true };
    let secrets: string[] = [];
    try {
      const db = await tenantDatabase(ctx, args.tenantId);
      secrets = db.secrets;
      const result = await runUnit(ctx, db.client, args.tenantId, checkpoint);
      return await ctx.runMutation(internal.analysisSql.commitStep, { ...args, result });
    } catch (error) {
      return await ctx.runMutation(internal.analysisSql.failStep, { ...args, error: error instanceof ConvexError ? String(error.data ?? error.message) : safeError(error, secrets) });
    }
  },
});

// ---- Commit (mutation side) --------------------------------------------------------

async function failRun(ctx: any, args: { tenantId: string; analysisRunId: number; token: string }, checkpoint: any, error: string) {
  if (checkpoint.automatic) await ctx.runMutation(internal.scans.restoreAnalysisAfterFailure, { tenantId: args.tenantId, analysisRunId: args.analysisRunId,
    checkpointToken: args.token, claimedDirtyCount: checkpoint.claimedDirtyCount ?? 0, catalogGeneration: checkpoint.generation, error });
  else await ctx.runMutation(internal.scans.finishManualAnalysis, { tenantId: args.tenantId, analysisRunId: args.analysisRunId,
    checkpointToken: args.token, catalogGeneration: checkpoint.generation, success: false, error });
}

export const failStep = internalMutation({
  args: { ...scopeArgs, error: v.string() },
  handler: async (ctx, args) => {
    const state = await analysisStateForTenant(ctx, args.tenantId);
    const checkpoint: any = state?.analysisCheckpoint;
    if (!ownsAnalysisRun(state, args.analysisRunId) || checkpoint?.token !== args.token || checkpoint.engine !== "sql") return { ignored: true };
    await failRun(ctx, args, checkpoint, args.error.slice(0, 500));
    return { failed: true, error: args.error };
  },
});

function requireSqlGeneration(checkpoint: any, generation: number | null | undefined) {
  if (generation !== null && generation !== undefined && checkpoint.sqlGeneration !== undefined && generation !== checkpoint.sqlGeneration)
    throw new ConvexError(CHANGED);
}

async function insertOutputs(ctx: any, tenantId: string, rec: any, outputs: any[]) {
  for (const output of outputs) await ctx.db.insert("recommendations", { ...output, tenantId, status: "open", createdAt: rec.timestamp, updatedAt: rec.timestamp });
}

/** The unit's writes, in a subtransaction of commitStep. Returns the next checkpoint and whether the run is done. */
export const applyPhase = internalMutation({
  args: { tenantId: v.string(), checkpoint: v.any(), result: v.any() },
  handler: async (ctx, args): Promise<any> => {
    const cp: any = { ...args.checkpoint };
    const r: any = args.result;
    const tenantId = args.tenantId;
    const now = Date.now();
    const state = (await analysisStateForTenant(ctx, tenantId))!;
    switch (cp.phase) {
      case "count": {
        if (r.kind !== "count") throw new ConvexError("Invalid SQL analysis step.");
        if (r.total > cp.maxFiles) throw new ConvexError(`Catalog exceeds the explicit analysis limit of ${cp.maxFiles} files. No partial duplicate results were published.`);
        Object.assign(cp, { sqlGeneration: r.generation, phase: "exact", cursor: "" });
        return { checkpoint: cp, done: false };
      }
      case "exact": case "likely": {
        if (r.kind !== "groups") throw new ConvexError("Invalid SQL analysis step.");
        requireSqlGeneration(cp, r.generation);
        if (!cp.published) {
          // The first commit starts publication: hide the previous group set.
          await ctx.db.patch(state._id, { resultBuildRunId: `sql:${cp.runToken}`, duplicateResultGeneration: undefined });
          cp.published = true;
        }
        for (const cluster of r.clusters) await writeCluster(ctx, tenantId, cluster, now, `sql:${cp.runToken}`);
        if (!r.done) cp.cursor = r.nextCursor;
        else Object.assign(cp, cp.phase === "exact" ? { phase: "likely", cursor: "" } : { phase: "prune", cursor: null });
        return { checkpoint: cp, done: false };
      }
      case "prune": {
        const page = await ctx.db.query("duplicateClusters").withIndex("by_tenant", q => q.eq("tenantId", tenantId))
          .paginate({ cursor: cp.cursor ?? null, numItems: PRUNE_PAGE } as any);
        for (const cluster of page.page) {
          if (cluster.seenWorkspaceId === `sql:${cp.runToken}`) continue;
          if (cluster.resolution === USER_RESOLUTION || cluster.status === "ignored" || unmarkedUserDecision(cluster)) {
            if (cluster.resolution !== USER_RESOLUTION) await ctx.db.patch(cluster._id, { resolution: USER_RESOLUTION });
          } else await ctx.db.delete(cluster._id);
        }
        if (!page.isDone) { cp.cursor = page.continueCursor; return { checkpoint: cp, done: false }; }
        // The last page re-checks the Turso generation before groups count as current.
        requireSqlGeneration(cp, r.generation);
        await ctx.db.patch(state._id, { duplicateResultGeneration: cp.generation });
        Object.assign(cp, { phase: "recStart", cursor: null, purpose: "recommendations" });
        return { checkpoint: cp, done: false };
      }
      case "recStart": {
        const rows = await ctx.db.query("recommendations").withIndex("by_tenant_status", q => q.eq("tenantId", tenantId).eq("status", "open")).take(8);
        for (const row of rows) await ctx.db.delete(row._id);
        if (rows.length < 8) {
          const settings = await workspaceSettings(ctx, tenantId);
          cp.rec = { settings: { cacheDelete: settings.cleanupRules.cacheDelete, proxyDelete: settings.cleanupRules.proxyDelete }, timestamp: now,
            cursor: "", cache: emptyAgg(), proxies: emptyAgg(), projectCursor: null, projectCount: 0, projectsOverLimit: false, oversizedProjects: 0,
            dup: emptyAgg(), clusterCursor: null, clustersRead: 0 };
          cp.phase = "recScan";
        }
        return { checkpoint: cp, done: false };
      }
      case "recScan": {
        requireSqlGeneration(cp, r.generation);
        cp.rec = { ...cp.rec, cursor: r.rec.cursor, cache: r.rec.cache, proxies: r.rec.proxies };
        if (r.done) {
          if (cp.rec.cache.count > 0) await insertOutputs(ctx, tenantId, cp.rec, [cacheRecommendation(selectionOf(cp.rec.cache))]);
          if (cp.rec.proxies.count > 0) await insertOutputs(ctx, tenantId, cp.rec, [proxyRecommendation(selectionOf(cp.rec.proxies))]);
          cp.rec = { ...cp.rec, cache: emptyAgg(), proxies: emptyAgg() }; // published; keep the checkpoint small
          cp.phase = "recProjects";
        }
        return { checkpoint: cp, done: false };
      }
      case "recProjects": {
        requireSqlGeneration(cp, r.generation);
        await insertOutputs(ctx, tenantId, cp.rec, r.outputs);
        Object.assign(cp.rec, { projectCursor: r.projectCursor, projectCount: r.projectCount, projectsOverLimit: r.projectsOverLimit, oversizedProjects: r.oversizedProjects });
        if (r.done) {
          const notes = projectLimitNotes(cp.rec);
          // Checkpointed in this transaction, so a replayed step cannot log twice.
          if (notes.length) await ctx.db.insert("auditLogs", { tenantId, action: "analysis_limited", entityType: "analysis", message: notes.join(" "), createdAt: now });
          cp.phase = "recDuplicates";
        }
        return { checkpoint: cp, done: false };
      }
      case "recDuplicates": {
        requireSqlGeneration(cp, r.generation);
        Object.assign(cp.rec, { dup: r.dup, clusterCursor: r.clusterCursor, clustersRead: r.clustersRead });
        if (r.done) {
          if (cp.rec.dup.selectedCount > 0) await insertOutputs(ctx, tenantId, cp.rec, [duplicateRecommendation(selectionOf(cp.rec.dup))]);
          cp.rec = { ...cp.rec, dup: emptyAgg() };
          cp.phase = "finish";
        }
        return { checkpoint: cp, done: false };
      }
      case "finish": {
        requireSqlGeneration(cp, r.generation);
        return { checkpoint: cp, done: true };
      }
      default: throw new ConvexError("Invalid SQL analysis phase.");
    }
  },
});

export const commitStep = internalMutation({
  args: { ...scopeArgs, result: v.any() },
  handler: async (ctx, args): Promise<any> => {
    const state = await analysisStateForTenant(ctx, args.tenantId);
    const saved: any = state?.analysisCheckpoint;
    if (!ownsAnalysisRun(state, args.analysisRunId) || saved?.token !== args.token || saved.engine !== "sql") return { ignored: true };
    const checkpoint: any = { ...saved };
    try {
      const owner: any = state.analysisFunctionId ? await ctx.db.system.get(state.analysisFunctionId) : null;
      if (!owner || !["pending", "inProgress"].includes(owner.state?.kind))
        throw new ConvexError("The analysis worker was canceled or stopped before its next page.");
      if (Date.now() >= checkpoint.deadline)
        throw new ConvexError("Analysis exceeded its two-hour runtime limit. Previous complete results were preserved where publication had not begun.");
      if (catalogGeneration(state) !== checkpoint.generation) throw new ConvexError(CHANGED);
      // Every publish step needs an empty outbox: a pending change is not in Turso yet.
      if (await outboxPending(ctx, args.tenantId)) throw new ConvexError("Recent file changes were still being saved during analysis. Run analysis again.");
      const applied: any = await ctx.runMutation(internal.analysisSql.applyPhase, { tenantId: args.tenantId, checkpoint, result: args.result });
      if (applied.done) {
        if (checkpoint.automatic) await ctx.runMutation(internal.scans.recordAnalysisComplete, { tenantId: args.tenantId, analysisRunId: args.analysisRunId,
          checkpointToken: args.token, catalogGeneration: checkpoint.generation, scanSessionId: checkpoint.scanSessionId, machineId: checkpoint.machineId });
        else await ctx.runMutation(internal.scans.finishManualAnalysis, { tenantId: args.tenantId, analysisRunId: args.analysisRunId,
          checkpointToken: args.token, catalogGeneration: checkpoint.generation, success: true });
        return { completed: true };
      }
      const next = { ...applied.checkpoint, token: crypto.randomUUID() };
      const analysisFunctionId = await ctx.scheduler.runAfter(0, internal.analysisSql.step,
        { tenantId: args.tenantId, analysisRunId: args.analysisRunId, token: next.token });
      await ctx.db.patch(state._id, { analysisFunctionId, analysisCheckpoint: next });
      return { continued: true, phase: next.phase };
    } catch (error) {
      const message = error instanceof ConvexError ? String(error.data ?? error.message) : String(error);
      await failRun(ctx, args, checkpoint, message);
      return { failed: true, error: message };
    }
  },
});
