import { ConvexError, getConvexSize, v } from "convex/values";
import { internalAction, internalMutation, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { requireMember, inTenant } from "./access";
import { protectedFile } from "./jobUtils";
import { cachedAnalysisIsCurrent } from "./catalogAnalysis";
import { workspaceSettings } from "./settings";
import { ANALYSIS_PAGE_BYTES, ANALYSIS_PAGE_ROWS, MAX_ANALYSIS_STAGE_BYTES, beginPublication, findEntry, finishPublication, putEntry, requireWorkspace } from "./analysisWorkspace";

// Cleanup screen recommendations. Only "open" recommendations belong here — once
// a recommendation has been acted on (a cleanup job was created/approved/run) it
// must drop off the list, otherwise a file the user already quarantined keeps
// reappearing on the Cleanup page. Terminal/in-flight statuses are excluded;
// anything else (pending/new/undefined) is still actionable and shown.
const HIDDEN_REC_STATUSES = new Set([
  "approved",
  "completed",
  "dismissed",
  "ignored",
  "quarantined",
]);

export const list = query({
  args: {},
  handler: async (ctx) => {
    const { tenantId } = await requireMember(ctx);
    if (!await cachedAnalysisIsCurrent(ctx, tenantId)) return [];
    const all = await ctx.db
      .query("recommendations")
      .withIndex("by_tenant", (q) => q.eq("tenantId", tenantId))
      .collect();
    return all.filter((r) => !HIDDEN_REC_STATUSES.has(r.status));
  },
});

export const get = query({
  args: { recommendationId: v.string() },
  handler: async (ctx, args) => {
    const { tenantId } = await requireMember(ctx);
    if (!await cachedAnalysisIsCurrent(ctx, tenantId)) return null;
    const id = ctx.db.normalizeId("recommendations", args.recommendationId);
    if (!id) return null;
    return inTenant(await ctx.db.get(id), tenantId);
  },
});

// Keep the existing 4,000-file selection limit, but store IDs in small scratch
// chunks. A project can have several aggregates without making every catalog
// page reread/rewrite several hundred kilobytes per project.
// Recommendations run after duplicate groups publish, so a limit here never
// fails the run: project suggestions stop after 1,000 projects, an oversized
// project or file is skipped, and an audit entry reports the project limits.
export const MAX_REC_FILE_IDS = 4000;
const IDS_PER_ENTRY = 256;
export const MAX_REC_PROJECTS = 1000;
// Resume a partially processed file page before its ninth distinct project read.
// Eight maximum-size project documents fit below the transaction read budget.
export const RECOMMENDATION_FILE_PAGE_ROWS = 64;
const MAX_PROJECT_LOOKUPS_PER_STEP = 8;
const PROJECT_PAGE_ROWS = 8;
const DUPLICATE_LOOKUP_ROWS = 32;
const MAX_LOOKUP_FILE_BYTES = 64 * 1024;
export const MAX_PROJECT_BYTES = 16 * 1024;
export const MAX_OPEN_CLUSTER_ROWS = 1000;
const PUBLICATION_HEADROOM_BYTES = 128 * 1024;
const OVERSIZED = Symbol("oversized"); // A project or file above its metadata limit.
const recRefs = () => (internal as any).recommendations;
const workspaceRefs = () => (internal as any).analysisWorkspace;
const stepArgs = { workspaceId: v.string(), sequence: v.number() };

export type Aggregate = { count: number; totalBytes: number; selectedCount: number; selectedBytes: number };
type AggregateEdit = { key: string; value: Aggregate; chunks: Map<number, string[]> };
const emptyAggregate = (): Aggregate => ({ count: 0, totalBytes: 0, selectedCount: 0, selectedBytes: 0 });
const aggregateKey = (kind: string, projectId: string) => `${kind}:${projectId}`;

async function readAggregate(ctx: any, work: any, key: string): Promise<Aggregate> {
  return (await findEntry(ctx, String(work._id), "rec-aggregate", key))?.value ?? emptyAggregate();
}

async function editAggregate(ctx: any, work: any, edits: Map<string, AggregateEdit>, key: string): Promise<AggregateEdit> {
  let edit = edits.get(key);
  if (!edit) {
    edit = { key, value: await readAggregate(ctx, work, key), chunks: new Map() };
    edits.set(key, edit);
  }
  return edit;
}

async function addFile(ctx: any, work: any, edits: Map<string, AggregateEdit>, key: string, file: any, select = true) {
  if (!Number.isFinite(file.sizeBytes) || file.sizeBytes < 0) return; // A malformed size cannot be suggested.
  const edit = await editAggregate(ctx, work, edits, key);
  edit.value.count++;
  edit.value.totalBytes += file.sizeBytes;
  if (!select || edit.value.selectedCount >= MAX_REC_FILE_IDS) return;
  const chunk = Math.floor(edit.value.selectedCount / IDS_PER_ENTRY);
  let ids = edit.chunks.get(chunk);
  if (!ids) {
    ids = ((await findEntry(ctx, String(work._id), "rec-ids", `${key}:${chunk}`))?.value ?? []) as string[];
    edit.chunks.set(chunk, ids);
  }
  ids.push(String(file._id));
  edit.value.selectedCount++;
  edit.value.selectedBytes += file.sizeBytes;
}

async function flushAggregates(ctx: any, work: any, edits: Map<string, AggregateEdit>) {
  for (const edit of edits.values()) {
    for (const [chunk, ids] of edit.chunks) await putEntry(ctx, work, "rec-ids", `${edit.key}:${chunk}`, ids);
    await putEntry(ctx, work, "rec-aggregate", edit.key, edit.value);
  }
}

async function selectedIds(ctx: any, work: any, key: string, aggregate: Aggregate): Promise<string[]> {
  const ids: string[] = [];
  for (let chunk = 0; chunk < Math.ceil(aggregate.selectedCount / IDS_PER_ENTRY); chunk++) {
    const row = await findEntry(ctx, String(work._id), "rec-ids", `${key}:${chunk}`);
    if (!row || !Array.isArray(row.value)) throw new ConvexError("Recommendation staging is incomplete. No complete results were published.");
    ids.push(...row.value);
  }
  if (ids.length !== aggregate.selectedCount || ids.length > MAX_REC_FILE_IDS) throw new ConvexError("Recommendation staging exceeded its file-selection limit.");
  return ids;
}

async function controlFor(ctx: any, work: any) {
  const row = await findEntry(ctx, String(work._id), "control", "recommendations");
  if (!row) throw new ConvexError("Recommendation analysis is not initialized.");
  return row.value;
}

function progress(work: any, control?: any) {
  return { sequence: work.sequence, phase: work.phase, filesRead: work.filesRead, count: control?.recommendationCount ?? 0 };
}

async function checkpoint(ctx: any, work: any, control: any) {
  await putEntry(ctx, work, "control", "recommendations", control);
  work.sequence++;
  await ctx.db.patch(work._id, { sequence: work.sequence, cursor: work.cursor, filesRead: work.filesRead, phase: work.phase });
  return progress(work, control);
}

async function guardedStep(ctx: any, args: { workspaceId: string; sequence: number }) {
  const work = await requireWorkspace(ctx, args.workspaceId, "recommendations");
  if (!Number.isSafeInteger(args.sequence) || args.sequence < 0 || args.sequence > work.sequence) throw new ConvexError("Invalid recommendation checkpoint.");
  return work;
}

async function stageOutput(ctx: any, work: any, control: any, value: any) {
  await putEntry(ctx, work, "rec-output", String(control.recommendationCount).padStart(8, "0"), value);
  control.recommendationCount++;
}

function selectionNote(aggregate: Aggregate) {
  return aggregate.count > aggregate.selectedCount
    ? ` This suggestion lists ${aggregate.selectedCount.toLocaleString()} files; remaining files can be reviewed after the next analysis.` : "";
}

// The suggestion texts, shared with the SQL engine (analysisSql.ts) so both
// engines publish identical recommendations.
export type Selection = { aggregate: Aggregate; affectedFileIds: string[]; affectedBytes: number };
export const cacheRecommendation = (selection: Selection) => ({
  type: "delete_cache", title: "Premiere & DaVinci cache",
  explanation: `Regenerable cache and peak files from video editing. Selected files total ${(selection.affectedBytes / (1024 ** 3)).toFixed(1)} GB and will rebuild when the active projects reopen.${selectionNote(selection.aggregate)}`,
  affectedFileIds: selection.affectedFileIds, affectedBytes: selection.affectedBytes, riskLevel: "green", confidence: 1.0,
});
export const proxyRecommendation = (selection: Selection) => ({
  type: "delete_proxies", title: "Proxies of delivered projects",
  explanation: `Generated proxy files for delivered projects. Verify that originals remain available before removing proxies; no archive or cloud backup is implied. Selected catalog files total ${(selection.affectedBytes / (1024 ** 3)).toFixed(1)} GB.${selectionNote(selection.aggregate)}`,
  affectedFileIds: selection.affectedFileIds, affectedBytes: selection.affectedBytes, riskLevel: "green", confidence: 0.95,
});
export const moveToWarmRecommendation = (project: any, projectId: string, selection: Selection) => ({
  type: "move_to_warm", title: `Staging: Move completed "${project.name}" to Warm`, projectId,
  explanation: `Project "${project.name}" was marked as completed/delivered, but is currently sitting on your fast, active editing SSDs. Moving it to nearline storage preserves it while freeing up local workspace.${selectionNote(selection.aggregate)}`,
  affectedFileIds: selection.affectedFileIds, affectedBytes: selection.affectedBytes, riskLevel: "green", confidence: 0.9,
});
export const archiveRecommendation = (project: any, projectId: string, selection: Selection) => ({
  type: "archive_project", title: `Archive: Cold archive "${project.name}"`, projectId,
  explanation: `Project "${project.name}" is fully delivered and has a storage health score of ${project.storageHealthScore}%. It is ready to be written to cold offline archive drives and marked complete.${selectionNote(selection.aggregate)}`,
  affectedFileIds: selection.affectedFileIds, affectedBytes: selection.affectedBytes, riskLevel: "yellow", confidence: 0.85,
});
export const cloudBackupRecommendation = (project: any, projectId: string, selection: Selection) => ({
  type: "copy_to_cloud", title: `Backup final exports of "${project.name}" to Cloud`, projectId,
  explanation: `Project "${project.name}" final exports do not exist on Google Drive. Uploading these masters ensures safe collaborative reviews and client handoffs.${selectionNote(selection.aggregate)}`,
  affectedFileIds: selection.affectedFileIds, affectedBytes: selection.affectedBytes, riskLevel: "yellow", confidence: 0.9,
});
export const duplicateRecommendation = (selection: Selection) => ({
  type: "remove_duplicate", title: "Remove exact duplicate media files",
  explanation: `Selected non-protected files match separate catalog copies by full checksum. Keep the reference copies available; this does not verify an archive or cloud backup. Selected files total ${(selection.affectedBytes / (1024 ** 4)).toFixed(2)} TB.`,
  affectedFileIds: selection.affectedFileIds, affectedBytes: selection.affectedBytes, riskLevel: "green", confidence: 0.98,
});
export function projectLimitNotes(control: { projectsOverLimit?: boolean; oversizedProjects?: number }) {
  return [
    ...(control.projectsOverLimit ? [`Project suggestions (move, archive and cloud backup) cover the first ${MAX_REC_PROJECTS.toLocaleString()} projects; later projects get none from this analysis.`] : []),
    ...(control.oversizedProjects ? [`${control.oversizedProjects.toLocaleString()} project(s) with oversized metadata were skipped.`] : []),
  ];
}

async function aggregateRecommendation(ctx: any, work: any, key: string) {
  const aggregate = await readAggregate(ctx, work, key);
  return { aggregate, affectedFileIds: await selectedIds(ctx, work, key, aggregate), affectedBytes: aggregate.selectedBytes };
}

export const initRecommendationWorkspace = internalMutation({
  args: stepArgs,
  handler: async (ctx, args): Promise<any> => {
    const work = await guardedStep(ctx, args);
    const existing = await findEntry(ctx, args.workspaceId, "control", "recommendations");
    if (existing) return progress(work, existing.value);
    if (args.sequence !== work.sequence || work.phase !== "collect") throw new ConvexError("Invalid recommendation initialization.");
    const settings = await workspaceSettings(ctx, work.tenantId);
    const control = { settings, timestamp: Date.now(), recommendationCount: 0, projectCount: 0,
      projectCursor: null, projectsOverLimit: false, oversizedProjects: 0, globalsStaged: false, clusterCursor: null, clustersRead: 0,
      currentClusterId: null, clusterOffset: 0, clusterPageDone: false, outputCursor: null, filePageOffset: 0 };
    return checkpoint(ctx, work, control);
  },
});

export const collectRecommendationPage = internalMutation({
  args: stepArgs,
  handler: async (ctx, args): Promise<any> => {
    const work = await guardedStep(ctx, args), control = await controlFor(ctx, work);
    if (args.sequence < work.sequence || work.phase !== "collect") return progress(work, control);
    const page = await ctx.db.query("files")
      .withIndex("by_tenant_active", (q: any) => q.eq("tenantId", work.tenantId).eq("deletedAt", undefined))
      .paginate({ cursor: work.cursor, numItems: RECOMMENDATION_FILE_PAGE_ROWS, maximumRowsRead: RECOMMENDATION_FILE_PAGE_ROWS, maximumBytesRead: ANALYSIS_PAGE_BYTES });
    const offset = control.filePageOffset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && offset >= page.page.length))
      throw new ConvexError("Invalid recommendation file-page checkpoint.");
    const edits = new Map<string, AggregateEdit>(), projects = new Map<string, any>();
    let nextOffset = offset;
    for (; nextOffset < page.page.length; nextOffset++) {
      const file = page.page[nextOffset];
      if (file.projectId && !projects.has(file.projectId) && projects.size >= MAX_PROJECT_LOOKUPS_PER_STEP) break;
      if (work.filesRead + nextOffset - offset + 1 > work.maxFiles)
        throw new ConvexError(`Catalog exceeds the explicit analysis limit of ${work.maxFiles} files. No partial recommendations were published.`);
      if (file.deletedAt !== undefined || file.tenantId !== work.tenantId) continue;
      let project: any = null;
      if (file.projectId) {
        if (!projects.has(file.projectId)) {
          const id = ctx.db.normalizeId("projects", file.projectId);
          const candidate = id ? await ctx.db.get(id) : null;
          // Skip an oversized project and its files rather than apply its
          // cleanup rules unread. The projects phase reports the skip.
          projects.set(file.projectId, candidate && getConvexSize(candidate) > MAX_PROJECT_BYTES ? OVERSIZED
            : candidate?.tenantId === work.tenantId ? candidate : null);
        }
        project = projects.get(file.projectId);
        if (project === OVERSIZED) continue;
      }
      const rules = project?.cleanupRules;
      if (control.settings.cleanupRules.cacheDelete && rules?.cacheDelete !== false && !protectedFile(file) && ["CACHE", "RENDER_PREVIEW"].includes(file.classification))
        await addFile(ctx, work, edits, "cache", file);
      if (!project) continue;
      const delivered = project.status === "delivered" || project.status === "archived";
      if (delivered && control.settings.cleanupRules.proxyDelete && rules?.proxyDelete !== false && !protectedFile(file) && file.classification === "PROXY")
        await addFile(ctx, work, edits, "proxies", file);
      if (project.status === "delivered" && (project.tier === "hot" || project.storageHealthScore >= 80))
        await addFile(ctx, work, edits, aggregateKey("project", String(project._id)), file);
      if ((project.status === "active" || project.status === "review") && file.classification === "EXPORT_FINAL") {
        if (file.source === "local") await addFile(ctx, work, edits, aggregateKey("local-finals", String(project._id)), file);
        else if (file.source === "cloud") await addFile(ctx, work, edits, aggregateKey("cloud-finals", String(project._id)), file, false);
      }
    }
    await flushAggregates(ctx, work, edits);
    if (nextOffset === offset && page.page.length) throw new ConvexError("Recommendation collection made no progress.");
    work.filesRead += nextOffset - offset;
    control.filePageOffset = nextOffset === page.page.length ? 0 : nextOffset;
    if (nextOffset === page.page.length) {
      work.cursor = page.continueCursor;
      if (page.isDone) work.phase = "projects";
    }
    return checkpoint(ctx, work, control);
  },
});

export const stageRecommendationProjects = internalMutation({
  args: stepArgs,
  handler: async (ctx, args): Promise<any> => {
    const work = await guardedStep(ctx, args), control = await controlFor(ctx, work);
    if (args.sequence < work.sequence || work.phase !== "projects") return progress(work, control);
    if (!control.globalsStaged) {
      for (const key of ["cache", "proxies"]) {
        const selection = await aggregateRecommendation(ctx, work, key);
        if (selection.aggregate.count > 0) await stageOutput(ctx, work, control, key === "cache" ? cacheRecommendation(selection) : proxyRecommendation(selection));
      }
      control.globalsStaged = true;
    }
    const page = await ctx.db.query("projects").withIndex("by_tenant", (q: any) => q.eq("tenantId", work.tenantId))
      .paginate({ cursor: control.projectCursor, numItems: PROJECT_PAGE_ROWS, maximumRowsRead: PROJECT_PAGE_ROWS, maximumBytesRead: 128 * 1024 });
    const projects = page.page.slice(0, Math.max(0, MAX_REC_PROJECTS - control.projectCount));
    if (projects.length < page.page.length) control.projectsOverLimit = true;
    for (const project of projects) {
      if (getConvexSize(project) > MAX_PROJECT_BYTES) { control.oversizedProjects = (control.oversizedProjects ?? 0) + 1; continue; }
      const projectId = String(project._id);
      if (project.status === "delivered" && (project.tier === "hot" || project.storageHealthScore >= 80)) {
        const selection = await aggregateRecommendation(ctx, work, aggregateKey("project", projectId));
        if (project.tier === "hot") await stageOutput(ctx, work, control, moveToWarmRecommendation(project, projectId, selection));
        if (project.storageHealthScore >= 80) await stageOutput(ctx, work, control, archiveRecommendation(project, projectId, selection));
      }
      if (project.status === "active" || project.status === "review") {
        const local = await readAggregate(ctx, work, aggregateKey("local-finals", projectId));
        const cloud = await readAggregate(ctx, work, aggregateKey("cloud-finals", projectId));
        if (local.count > 0 && cloud.count === 0) {
          const selection = await aggregateRecommendation(ctx, work, aggregateKey("local-finals", projectId));
          await stageOutput(ctx, work, control, cloudBackupRecommendation(project, projectId, selection));
        }
      }
    }
    control.projectCount += projects.length;
    control.projectCursor = page.continueCursor;
    if (page.isDone || control.projectsOverLimit) {
      work.phase = "duplicates";
      const notes = projectLimitNotes(control);
      // Checkpointed in this transaction, so a replayed step cannot log twice.
      if (notes.length) await ctx.db.insert("auditLogs", { tenantId: work.tenantId, action: "analysis_limited",
        entityType: "analysis", message: notes.join(" "), createdAt: Date.now() });
    }
    return checkpoint(ctx, work, control);
  },
});

// An oversized file is never selected. The caller ends its step after one, so
// a step still reads a bounded number of bytes.
async function lookupLiveFile(ctx: any, work: any, value: string) {
  const id = ctx.db.normalizeId("files", value);
  const file = id ? await ctx.db.get(id) : null;
  if (file && getConvexSize(file) > MAX_LOOKUP_FILE_BYTES) return OVERSIZED;
  return file?.tenantId === work.tenantId && file.deletedAt === undefined ? file : null;
}

export const collectDuplicateRecommendationPage = internalMutation({
  args: stepArgs,
  handler: async (ctx, args): Promise<any> => {
    const work = await guardedStep(ctx, args), control = await controlFor(ctx, work);
    if (args.sequence < work.sequence || work.phase !== "duplicates") return progress(work, control);
    const aggregate = await readAggregate(ctx, work, "duplicates");
    if (aggregate.selectedCount >= MAX_REC_FILE_IDS || (!control.currentClusterId && control.clustersRead >= MAX_OPEN_CLUSTER_ROWS)) {
      work.phase = "ready";
    } else {
      let cluster: any = null;
      if (control.currentClusterId) {
        const id = ctx.db.normalizeId("duplicateClusters", control.currentClusterId);
        cluster = id ? await ctx.db.get(id) : null;
      } else {
        const page = await ctx.db.query("duplicateClusters")
          .withIndex("by_tenant_status_wasted", (q: any) => q.eq("tenantId", work.tenantId).eq("status", "open"))
          .order("desc").paginate({ cursor: control.clusterCursor, numItems: 1, maximumRowsRead: 1, maximumBytesRead: ANALYSIS_PAGE_BYTES });
        cluster = page.page[0] ?? null;
        control.clusterCursor = page.continueCursor;
        control.clusterPageDone = page.isDone;
        control.clustersRead += page.page.length;
        control.currentClusterId = cluster ? String(cluster._id) : null;
        control.clusterOffset = 0;
        if (!cluster && page.isDone) work.phase = "ready";
      }
      if (cluster?.tenantId === work.tenantId && cluster.status === "open" && cluster.type === "exact" && typeof cluster.recommendedKeepFileId === "string") {
        const keep = await lookupLiveFile(ctx, work, cluster.recommendedKeepFileId);
        if (keep && keep !== OVERSIZED && !keep.pendingCleanupJobId && keep.fullHash && keep.fullHash === cluster.hashKey) {
          const selected = new Set(await selectedIds(ctx, work, "duplicates", aggregate));
          const edits = new Map<string, AggregateEdit>();
          const end = Math.min(cluster.fileIds.length, control.clusterOffset + DUPLICATE_LOOKUP_ROWS);
          let next = control.clusterOffset;
          for (const id of cluster.fileIds.slice(control.clusterOffset, end)) {
            next++;
            if (id === cluster.recommendedKeepFileId || selected.has(id)) continue;
            const file = await lookupLiveFile(ctx, work, id);
            if (file === OVERSIZED) break;
            if (file?.source === "local" && !file.pendingCleanupJobId && file.fullHash === cluster.hashKey && !protectedFile(file) && selected.size < MAX_REC_FILE_IDS) {
              await addFile(ctx, work, edits, "duplicates", file);
              selected.add(id);
            }
          }
          await flushAggregates(ctx, work, edits);
          control.clusterOffset = next;
        } else control.clusterOffset = cluster.fileIds.length;
      } else control.clusterOffset = cluster?.fileIds?.length ?? 0;
      if (!cluster || control.clusterOffset >= cluster.fileIds.length) {
        control.currentClusterId = null;
        control.clusterOffset = 0;
        if (control.clusterPageDone) work.phase = "ready";
      }
    }
    if (work.phase === "ready") {
      const selection = await aggregateRecommendation(ctx, work, "duplicates");
      if (selection.aggregate.selectedCount > 0) await stageOutput(ctx, work, control, duplicateRecommendation(selection));
    }
    return checkpoint(ctx, work, control);
  },
});

export const beginRecommendationPublication = internalMutation({
  args: stepArgs,
  handler: async (ctx, args): Promise<any> => {
    const work = await guardedStep(ctx, args), control = await controlFor(ctx, work);
    if (args.sequence < work.sequence || work.phase !== "ready") return progress(work, control);
    // Publication only rewrites the small cursor/control entry. Reserve its
    // growth before opening the visibility fence or deleting previous output.
    if (work.stageBytes > MAX_ANALYSIS_STAGE_BYTES - PUBLICATION_HEADROOM_BYTES)
      throw new ConvexError("Recommendation staging has insufficient publication headroom. No partial recommendations were published.");
    await beginPublication(ctx, work);
    work.phase = "delete";
    return checkpoint(ctx, work, control);
  },
});

export const publishRecommendationBatch = internalMutation({
  args: stepArgs,
  handler: async (ctx, args): Promise<any> => {
    const work = await guardedStep(ctx, args), control = await controlFor(ctx, work);
    if (args.sequence < work.sequence || !["delete", "insert"].includes(work.phase)) return progress(work, control);
    if (work.phase === "delete") {
      const rows = await ctx.db.query("recommendations")
        .withIndex("by_tenant_status", (q: any) => q.eq("tenantId", work.tenantId).eq("status", "open")).take(8);
      for (const row of rows) await ctx.db.delete(row._id);
      if (rows.length < 8) work.phase = "insert";
    } else {
      const page = await ctx.db.query("analysisEntries")
        .withIndex("by_workspace_kind_key", (q: any) => q.eq("workspaceId", args.workspaceId).eq("kind", "rec-output"))
        .paginate({ cursor: control.outputCursor, numItems: 8, maximumRowsRead: 8, maximumBytesRead: ANALYSIS_PAGE_BYTES });
      for (const row of page.page) await ctx.db.insert("recommendations", { ...row.value, tenantId: work.tenantId,
        status: "open", createdAt: control.timestamp, updatedAt: control.timestamp });
      control.outputCursor = page.continueCursor;
      if (page.isDone) { work.phase = "done"; await finishPublication(ctx, work); }
    }
    return checkpoint(ctx, work, control);
  },
});

// The action keeps only a small checkpoint. All catalog reads, aggregation and
// checkpoints are committed together in bounded, replay-safe mutations.
export const generateRecommendations = internalAction({
  args: { tenantId: v.string(), maxFiles: v.optional(v.number()), analysisRunId: v.optional(v.number()), generation: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ success: boolean; count: number }> => {
    const work: any = await ctx.runMutation(workspaceRefs().startWorkspace, { ...args, purpose: "recommendations" });
    try {
      let status: any = await ctx.runMutation(recRefs().initRecommendationWorkspace, { workspaceId: String(work._id), sequence: work.sequence });
      while (status.phase === "collect") status = await ctx.runMutation(recRefs().collectRecommendationPage, { workspaceId: String(work._id), sequence: status.sequence });
      while (status.phase === "projects") status = await ctx.runMutation(recRefs().stageRecommendationProjects, { workspaceId: String(work._id), sequence: status.sequence });
      while (status.phase === "duplicates") status = await ctx.runMutation(recRefs().collectDuplicateRecommendationPage, { workspaceId: String(work._id), sequence: status.sequence });
      if (status.phase === "ready") status = await ctx.runMutation(recRefs().beginRecommendationPublication, { workspaceId: String(work._id), sequence: status.sequence });
      while (["delete", "insert"].includes(status.phase)) status = await ctx.runMutation(recRefs().publishRecommendationBatch, { workspaceId: String(work._id), sequence: status.sequence });
      if (status.phase !== "done") throw new ConvexError("Recommendation analysis did not complete.");
      return { success: true, count: status.count };
    } finally {
      await ctx.runMutation(workspaceRefs().discardWorkspace, { workspaceId: String(work._id) });
    }
  },
});

export const updateStatus = mutation({
  args: {
    recommendationId: v.string(),
    status: v.string(), // "open" | "approved" | "ignored" | "completed" | "failed"
  },
  handler: async (ctx, args) => {
    const { tenantId } = await requireMember(ctx);
    const id = ctx.db.normalizeId("recommendations", args.recommendationId);
    if (!id) return;
    const rec = inTenant(await ctx.db.get(id), tenantId);
    if (!rec) return;
    await ctx.db.patch(id, {
      status: args.status,
      updatedAt: Date.now(),
    });
  },
});
