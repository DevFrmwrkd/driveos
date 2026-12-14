import { getConvexSize, v } from "convex/values";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { requireMember, inTenant } from "./access";
import { protectedFile } from "./jobUtils";
import { cachedDuplicatesAreCurrent } from "./catalogAnalysis";
import { resolvedByCleanup, unmarkedUserDecision, USER_RESOLUTION } from "./duplicateResolution";
import { ANALYSIS_PAGE_ROWS, ANALYSIS_PAGE_BYTES, requireWorkspace, findEntry, putEntry, beginPublication, finishPublication } from "./analysisWorkspace";
import { tenantFilesMode } from "./filesBackend";

import { MAX_STORED_MEMBERS, type StoredMember } from "./duplicateMembers";
export { MAX_STORED_MEMBERS, storedMember, type StoredMember } from "./duplicateMembers";

// Duplicate Center for a workspace on Turso: the same locations, built from
// the stored copy details instead of file rows (no Turso call, still live).
async function storedLocations(ctx: any, cluster: any, tenantId: string, machineNames: Map<string, string>) {
  const locations = [];
  for (const member of (cluster.members ?? []).slice(0, MAX_STORED_MEMBERS) as StoredMember[]) {
    if (!cluster.fileIds.includes(member.id)) continue;
    let drive = member.driveId || "";
    if (!drive && member.machineId) {
      if (!machineNames.has(member.machineId)) {
        const machineId = ctx.db.normalizeId("machines", member.machineId);
        const machine = machineId ? await ctx.db.get(machineId) : null;
        machineNames.set(member.machineId, machine?.name || "Local machine");
      }
      drive = machineNames.get(member.machineId)!;
    }
    if (!drive) drive = member.source === "cloud" ? "Cloud" : "Local";
    const isKeep = member.id === cluster.recommendedKeepFileId;
    const role = isKeep ? "keep" : member.protected || cluster.type !== "exact" ? "review" : "quarantine";
    locations.push({ fileId: member.id, path: member.path, tenantId, machineId: member.machineId, source: member.source, drive, role,
      tag: isKeep ? "Recommended keep" : member.protected ? "Protected " + member.classification : member.classification, sizeBytes: member.sizeBytes });
  }
  return locations;
}

// Mirrors the agent-side protection list: these classifications are never auto-quarantined.
const PROTECTED_CLASSIFICATIONS = new Set(["RAW", "EXPORT_FINAL", "PROJECT_FILE", "ADMIN", "ARCHIVE_MANIFEST"]);

export const list = query({
  args: {},
  handler: async (ctx) => {
    const { tenantId } = await requireMember(ctx);
    if (!await cachedDuplicatesAreCurrent(ctx, tenantId)) return [];
    // Only this tenant's open clusters appear in the Duplicate Center. Indexed +
    // capped: fetch the top clusters by wasted bytes and resolve a bounded number
    // of files per cluster (an uncapped version crashed once catalogs grew).
    const clusters = await ctx.db
      .query("duplicateClusters")
      .withIndex("by_tenant_status_wasted", (q) => q.eq("tenantId", tenantId).eq("status", "open"))
      .order("desc")
      .take(100);
    const machineNames = new Map<string, string>();
    if (await tenantFilesMode(ctx, tenantId) === "turso") {
      const stored = [];
      for (const cluster of clusters) stored.push({ ...cluster, locations: await storedLocations(ctx, cluster, tenantId, machineNames) });
      return stored;
    }

    const enriched = [];
    for (const cluster of clusters) {
      const locations = [];
      for (const fId of cluster.fileIds.slice(0, 20)) {
        const fileId = ctx.db.normalizeId("files", fId);
        if (!fileId) continue;
        const file = await ctx.db.get(fileId);
        if (!file || file.deletedAt || file.tenantId !== tenantId) continue;

        let drive = file.driveId || "";
        if (!drive && file.machineId) {
          if (!machineNames.has(file.machineId)) {
            const machineId = ctx.db.normalizeId("machines", file.machineId);
            const machine = machineId ? await ctx.db.get(machineId) : null;
            machineNames.set(file.machineId, machine?.name || "Local machine");
          }
          drive = machineNames.get(file.machineId)!;
        }
        if (!drive) drive = file.source === "cloud" ? "Cloud" : "Local";

        const isKeep = file._id === cluster.recommendedKeepFileId;
        const isProtected = protectedFile(file);
        const role = isKeep ? "keep" : isProtected || cluster.type !== "exact" ? "review" : "quarantine";

        locations.push({
          fileId: file._id,
          path: file.path,
          // Bind a desktop reveal link to the owning workspace and computer.
          // Names/platform/status come from the dashboard's existing scoped
          // machine/drive queries; no additional catalogue reads are needed.
          tenantId: file.tenantId,
          machineId: file.machineId,
          source: file.source,
          drive,
          role,
          tag: isKeep ? "Recommended keep" : isProtected ? "Protected " + file.classification : file.classification,
          sizeBytes: file.sizeBytes,
        });
      }
      enriched.push({ ...cluster, locations });
    }
    return enriched;
  },
});

export const getCluster = query({
  args: { clusterId: v.string() },
  handler: async (ctx, args) => {
    const { tenantId } = await requireMember(ctx);
    if (!await cachedDuplicatesAreCurrent(ctx, tenantId)) return null;
    const id = ctx.db.normalizeId("duplicateClusters", args.clusterId);
    if (!id) return null;
    const cluster = inTenant(await ctx.db.get(id), tenantId);
    if (!cluster) return null;
    if (await tenantFilesMode(ctx, tenantId) === "turso")
      return { ...cluster, files: (cluster.members ?? []).filter((m: StoredMember) => cluster.fileIds.includes(m.id))
        .map((m: StoredMember) => ({ _id: m.id, tenantId, path: m.path, machineId: m.machineId, driveId: m.driveId, source: m.source,
          classification: m.classification, sizeBytes: m.sizeBytes, protected: m.protected })) };

    const resolvedFiles = [];
    for (const fId of cluster.fileIds) {
      const fileIdObj = ctx.db.normalizeId("files", fId);
      if (fileIdObj) {
        const file = await ctx.db.get(fileIdObj);
        if (file && !file.deletedAt && file.tenantId === tenantId) {
          resolvedFiles.push(file);
        }
      }
    }

    return { ...cluster, files: resolvedFiles };
  },
});

interface TrustFile {
  path: string;
  modifiedAtFile: number;
  storageTier: string;
  source: string;
  isRaw: boolean;
  isFinal: boolean;
}

function getTrustScore(file: TrustFile) {
  let score = 0;
  if (file.storageTier === "cold") score += 100; // archive drives are trusted
  if (file.source === "cloud") score += 80;     // cloud copy is highly trusted
  if (file.isRaw && file.path.includes("/RAW/")) score += 60; // RAW folder is trusted
  if (file.isFinal) score += 50;                // Final deliverables are trusted
  score += file.modifiedAtFile * 0.0000000001;  // Tie breaker: prefer newer edits
  return score;
}

// A group lists at most this many copies: its most trusted ones, so the
// recommended keep copy is always listed. Cleaning the listed copies resolves
// the group, and the next analysis reopens it with the remaining copies. At 512
// members a page touching 64 full groups stays near 3.1 MiB, inside the page
// write budget below; 1,024 members would need about 6.2 MiB.
export const MAX_DUPLICATE_MEMBERS = 512;
export const DUPLICATE_PAGE_WRITE_BYTES = 4 * 1024 * 1024;
const MAX_DUPLICATE_HASH_LENGTH = 512;

// Each transaction owns a bounded catalog page and its durable checkpoint.
// Actions never retain a catalog-sized map, full file objects, or stale-ID set.
export const collectDuplicatePage = internalMutation({
  args: { workspaceId: v.string(), sequence: v.number() },
  handler: async (ctx, args): Promise<any> => {
    const work = await requireWorkspace(ctx, args.workspaceId, "duplicates");
    if (work.phase !== "collect" || work.sequence !== args.sequence) return work;
    const page = await ctx.db.query("files").withIndex("by_tenant_active", q =>
      q.eq("tenantId", work.tenantId).eq("deletedAt", undefined)).paginate({
        cursor: work.cursor, numItems: ANALYSIS_PAGE_ROWS, maximumBytesRead: ANALYSIS_PAGE_BYTES,
      });
    const filesRead = work.filesRead + page.page.length;
    if (filesRead > work.maxFiles) throw new Error(`Catalog exceeds the explicit analysis limit of ${work.maxFiles} files. No partial duplicate results were published.`);
    const aggregates = new Map<string, { entry: any; value: any; wasCandidate: boolean }>();
    for (const file of page.page) {
      // Every empty file has the same content hash, and removing one frees no space.
      if (!(file.sizeBytes > 0)) continue;
      const type = file.fullHash ? "exact" : file.quickHash ? "likely" : null;
      if (!type) continue;
      const hash = (file.fullHash || file.quickHash)!;
      // A malformed hash cannot match a real copy. Leave that file ungrouped
      // instead of failing every result for the tenant.
      if (hash.length > MAX_DUPLICATE_HASH_LENGTH) continue;
      const key = `${type}:${hash}`;
      let staged = aggregates.get(key);
      if (!staged) {
        const entry = await findEntry(ctx, args.workspaceId, "duplicate", key);
        staged = { entry, value: entry?.value ?? { type, hash, count: 0, members: [] }, wasCandidate: (entry?.value.members.length ?? 0) >= 2 };
        aggregates.set(key, staged);
      }
      const aggregate = staged.value;
      const member = { id: String(file._id), score: getTrustScore(file as any), ...(file.projectId ? { projectId: file.projectId } : {}) };
      aggregate.count = (aggregate.count ?? aggregate.members.length) + 1;
      if (aggregate.members.length < MAX_DUPLICATE_MEMBERS) aggregate.members.push(member);
      else {
        // Replace the least trusted listed copy. The most trusted copy is
        // never the one replaced, so the recommended keep copy stays listed.
        let lowest = 0;
        for (let index = 1; index < aggregate.members.length; index++)
          if (aggregate.members[index].score < aggregate.members[lowest].score) lowest = index;
        if (member.score > aggregate.members[lowest].score) aggregate.members[lowest] = member;
      }
    }
    let writtenBytes = 0;
    for (const [key, staged] of aggregates) {
      writtenBytes += getConvexSize(staged.value);
      if (writtenBytes > DUPLICATE_PAGE_WRITE_BYTES) throw new Error("Duplicate page exceeds the bounded staging-write budget. No complete results were published.");
      await putEntry(ctx, work, "duplicate", key, staged.value, staged.entry);
      // A second compact entry is created only when this hash becomes a real
      // group. Publication never pages through all singleton hashes. Aggregate
      // plus candidate entries cannot exceed the number of catalog files.
      if (!staged.wasCandidate && staged.value.members.length >= 2)
        await putEntry(ctx, work, "duplicate-candidate", key, true, null);
    }
    const patch = { filesRead, sequence: work.sequence + 1, cursor: page.isDone ? null : page.continueCursor, phase: page.isDone ? "publish" : "collect" };
    await ctx.db.patch(work._id, patch);
    return { ...work, ...patch };
  },
});

export async function writeCluster(ctx: any, tenantId: string, cluster: any, timestamp: number, workspaceId?: string) {
  const bucket = await ctx.db.query("duplicateClusters").withIndex("by_tenant_hashKey", (q: any) =>
    q.eq("tenantId", tenantId).eq("hashKey", cluster.hashKey)).take(3);
  const matching = bucket.filter((row: any) => row.type === cluster.type);
  if (bucket.length >= 3 || matching.length > 1) throw new Error("Ambiguous duplicate hash records require administrator review.");
  const existing = matching[0];
  if (existing) {
    const reopen = resolvedByCleanup(existing) && cluster.fileCount >= 2;
    await ctx.db.patch(existing._id, { fileIds: cluster.fileIds, projectIds: cluster.projectIds,
      totalBytes: cluster.totalBytes, wastedBytes: cluster.wastedBytes, fileCount: cluster.fileCount,
      recommendedKeepFileId: cluster.recommendedKeepFileId, explanation: cluster.explanation,
      // The SQL engine stores copy details; the Convex engine leaves them as they are.
      ...(cluster.members ? { members: cluster.members.slice(0, MAX_STORED_MEMBERS) } : {}),
      ...(workspaceId ? { seenWorkspaceId: workspaceId } : {}),
      ...(reopen ? { status: "open", resolution: undefined } : {}), updatedAt: timestamp });
  } else await ctx.db.insert("duplicateClusters", { ...cluster, tenantId, status: "open", createdAt: timestamp, updatedAt: timestamp,
    ...(workspaceId ? { seenWorkspaceId: workspaceId } : {}) });
}

export const publishDuplicatePage = internalMutation({
  args: { workspaceId: v.string(), sequence: v.number() },
  handler: async (ctx, args): Promise<any> => {
    const work = await requireWorkspace(ctx, args.workspaceId, "duplicates");
    if (work.phase !== "publish" || work.sequence !== args.sequence) return work;
    await beginPublication(ctx, work);
    const page = await ctx.db.query("analysisEntries").withIndex("by_workspace_kind_key", q =>
      q.eq("workspaceId", args.workspaceId).eq("kind", "duplicate-candidate")).paginate({ cursor: work.cursor, numItems: 4, maximumBytesRead: ANALYSIS_PAGE_BYTES });
    let count = work.resultCount ?? 0;
    for (const entry of page.page) {
      const aggregate = (await findEntry(ctx, args.workspaceId, "duplicate", entry.key))?.value;
      if (!aggregate || aggregate.members.length < 2) throw new Error("Duplicate staging is incomplete. Run analysis again.");
      const members = [...aggregate.members].sort((a: any, b: any) => b.score - a.score);
      const keeperId = ctx.db.normalizeId("files", members[0].id);
      const keep = keeperId ? await ctx.db.get(keeperId) : null;
      if (!keep || keep.tenantId !== work.tenantId || keep.deletedAt !== undefined ||
          (aggregate.type === "exact" ? keep.fullHash : keep.fullHash ? undefined : keep.quickHash) !== aggregate.hash)
        throw new Error("A duplicate keeper changed during analysis. Run analysis again.");
      // Counts and bytes describe the listed copies, which cleanup keeps in step
      // with fileIds. A capped group says how many copies it does not list.
      const wastedBytes = keep.sizeBytes * (members.length - 1);
      const unlisted = Math.max(0, (aggregate.count ?? members.length) - members.length);
      const capNote = unlisted > 0
        ? ` This group lists the ${members.length.toLocaleString()} most trusted copies; ${unlisted.toLocaleString()} more are listed after these are cleaned up.` : "";
      await writeCluster(ctx, work.tenantId, { type: aggregate.type, hashKey: aggregate.hash,
        fileIds: members.map((member: any) => member.id), projectIds: Array.from(new Set(members.map((member: any) => member.projectId).filter(Boolean))),
        totalBytes: keep.sizeBytes * members.length, wastedBytes, fileCount: members.length, recommendedKeepFileId: String(keep._id),
        riskLevel: aggregate.type === "exact" ? keep.riskLevel : "yellow",
        explanation: (aggregate.type === "exact"
          ? `Found ${members.length} exact duplicates of "${keep.name}" across different locations. Wasting ${(wastedBytes / (1024 ** 3)).toFixed(1)} GB. Keep recommended: "${keep.path}"`
          : `Found ${members.length} likely duplicates of "${keep.name}" based on quick hashing. Needs review.`) + capNote,
      }, Date.now(), args.workspaceId);
      count++;
    }
    const patch = { resultCount: count, sequence: work.sequence + 1, cursor: page.isDone ? null : page.continueCursor, phase: page.isDone ? "prune" : "publish" };
    await ctx.db.patch(work._id, patch); return { ...work, ...patch };
  },
});

export const pruneDuplicatePage = internalMutation({
  args: { workspaceId: v.string(), sequence: v.number() },
  handler: async (ctx, args): Promise<any> => {
    const work = await requireWorkspace(ctx, args.workspaceId, "duplicates");
    if (work.phase !== "prune" || work.sequence !== args.sequence) return work;
    const page = await ctx.db.query("duplicateClusters").withIndex("by_tenant", q => q.eq("tenantId", work.tenantId))
      .paginate({ cursor: work.cursor, numItems: ANALYSIS_PAGE_ROWS, maximumBytesRead: ANALYSIS_PAGE_BYTES });
    for (const cluster of page.page) {
      if (cluster.seenWorkspaceId === args.workspaceId) continue;
      if (cluster.resolution === USER_RESOLUTION || cluster.status === "ignored" || unmarkedUserDecision(cluster)) {
        if (cluster.resolution !== USER_RESOLUTION) await ctx.db.patch(cluster._id, { resolution: USER_RESOLUTION });
      } else await ctx.db.delete(cluster._id);
    }
    const patch = { sequence: work.sequence + 1, cursor: page.isDone ? null : page.continueCursor, phase: page.isDone ? "done" : "prune" };
    await ctx.db.patch(work._id, patch);
    if (page.isDone) await finishPublication(ctx, work);
    return { ...work, ...patch };
  },
});

export const runDuplicateDetection = internalAction({
  args: { tenantId: v.string(), maxFiles: v.optional(v.number()), analysisRunId: v.optional(v.number()), generation: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ success: boolean; clusterCount: number }> => {
    const workspaceApi = (internal as any).analysisWorkspace;
    let work: any = await ctx.runMutation(workspaceApi.startWorkspace, { ...args, purpose: "duplicates" });
    try {
      while (work.phase === "collect") work = await ctx.runMutation(internal.duplicates.collectDuplicatePage, { workspaceId: String(work._id), sequence: work.sequence });
      while (work.phase === "publish") work = await ctx.runMutation(internal.duplicates.publishDuplicatePage, { workspaceId: String(work._id), sequence: work.sequence });
      while (work.phase === "prune") work = await ctx.runMutation(internal.duplicates.pruneDuplicatePage, { workspaceId: String(work._id), sequence: work.sequence });
      return { success: true, clusterCount: work.resultCount ?? 0 };
    } finally { await ctx.runMutation(workspaceApi.discardWorkspace, { workspaceId: String(work._id) }); }
  },
});

export const pageClusterKeys = internalQuery({
  args: { tenantId: v.string(), cursor: v.union(v.string(), v.null()), numItems: v.number() },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("duplicateClusters")
      .withIndex("by_tenant", (q) => q.eq("tenantId", args.tenantId))
      .paginate({ cursor: args.cursor, numItems: args.numItems });
    return {
      isDone: page.isDone,
      continueCursor: page.continueCursor,
      clusters: page.page.map((c) => ({ _id: c._id, hashKey: c.hashKey })),
    };
  },
});

export const deleteClusters = internalMutation({
  args: { clusterIds: v.array(v.string()), tenantId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    for (const clusterId of args.clusterIds) {
      const id = ctx.db.normalizeId("duplicateClusters", clusterId);
      if (!id) continue;
      const doc = await ctx.db.get(id);
      if (!doc || doc.tenantId !== (args.tenantId || "")) continue;
      // A quarantined copy can return. Keep ignored/intentional decisions (and
      // record a legacy one's marker) so a later restore cannot reopen them.
      if (doc.resolution === USER_RESOLUTION || doc.status === "ignored" || unmarkedUserDecision(doc)) {
        if (doc.resolution !== USER_RESOLUTION) await ctx.db.patch(id, { resolution: USER_RESOLUTION });
        continue;
      }
      await ctx.db.delete(id);
    }
  },
});

export const upsertClusters = internalMutation({
  args: {
    tenantId: v.string(),
    timestamp: v.number(),
    clusters: v.array(
      v.object({
        type: v.string(),
        hashKey: v.string(),
        fileIds: v.array(v.string()),
        projectIds: v.array(v.string()),
        totalBytes: v.number(),
        wastedBytes: v.number(),
        fileCount: v.number(),
        recommendedKeepFileId: v.string(),
        riskLevel: v.string(),
        explanation: v.string(),
      })
    ),
  },
  handler: async (ctx, args) => {
    for (const cluster of args.clusters) {
      await writeCluster(ctx, args.tenantId, cluster, args.timestamp);
    }
  },
});

export const updateStatus = mutation({
  args: {
    clusterId: v.string(),
    status: v.string(), // "open" | "ignored" | "quarantined" | "resolved"
  },
  handler: async (ctx, args) => {
    const { tenantId } = await requireMember(ctx);
    const id = ctx.db.normalizeId("duplicateClusters", args.clusterId);
    if (!id) return;
    const cluster = inTenant(await ctx.db.get(id), tenantId);
    if (!cluster) return;
    await ctx.db.patch(id, {
      status: args.status,
      // Any explicit choice other than reopening is a user decision to preserve.
      resolution: args.status === "open" ? undefined : USER_RESOLUTION,
      updatedAt: Date.now(),
    });
  },
});
