// Agent catalog writes for a workspace on Turso (PR B, "turso" mode).
//
// The HTTP routes uploadBatch, getCatalogReceipts and reportMissingFiles first
// call the existing internal function; for a Turso workspace it returns
// { redirect: "turso" } before reading or writing anything, and the route
// hands off to the functions here:
//
//   1. a scope query runs today's catalogScope and project-ownership checks
//      (and returns the project list / reservations only when needed),
//   2. the action reads the existing rows from Turso,
//   3. the pure planner (catalogPlanner, shared with files.uploadBatch)
//      decides every write,
//   4. beginCatalogWrite bumps the Convex catalog generation when the change
//      matters to analysis (today's dirtyCatalog) and refuses during a write
//      freeze,
//   5. one Turso transaction applies the conditional writes plus a
//      catalog_state generation bump,
//   6. writes whose condition no longer held are re-read and re-planned once,
//      then answered with 503 (Retry-After 5),
//   7. finishCatalogWrite bumps catalogVersions so dashboard screens reload.
import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { catalogScope, cleanupReservations, dirtyCatalog } from "./files";
import { tenantFilesMode } from "./filesBackend";
import { safeError } from "./filesStoreConfig";
import { bumpCatalogVersion } from "./catalogOutboxQueue";
import { planCatalogUpload, type UploadFile } from "./catalogPlanner";
import { catalogFingerprintMatches, catalogKnownFingerprintMatches, catalogPathWithin, catalogReceipt, type CatalogReceipt } from "./catalogObservations";
import { readFilesByDrivePaths, readFilesByIds, rowFromDoc, tenantDatabase, type CatalogDoc } from "./fileCatalog";
import type { FetchLike } from "../packages/shared/src/filesStore/pipeline";
import { BUMP_GENERATION, casDeleteFile, casUpdateFile, insertFile, newCatalogId } from "../packages/shared/src/filesStore/catalog";

const FREEZE_RETRY_SECONDS = 300;
const CONFLICT_RETRY_SECONDS = 5;

function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });
}
const updateAgent = () => json({ error: "This workspace's catalog moved to the Turso file store. Update the DriveOS agent to keep scanning." }, 409);
const frozen = () => json({ error: "The catalog is paused for maintenance. Retry later." }, 503, { "Retry-After": String(FREEZE_RETRY_SECONDS) });
const retrySoon = (error: string) => json({ error }, 503, { "Retry-After": String(CONFLICT_RETRY_SECONDS) });

export async function writeFrozen(ctx: any, tenantId: string) {
  const row = await ctx.db.query("filesStoreDatabases").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).first();
  return Boolean(row?.writeFreeze);
}

export const writeScope = internalQuery({
  args: {
    kind: v.union(v.literal("upload"), v.literal("receipts"), v.literal("missing")),
    scanSessionId: v.string(), machineId: v.string(), driveId: v.optional(v.string()), tenantId: v.string(),
    catalogReceiptProtocol: v.optional(v.number()), projectIds: v.array(v.string()), needProjects: v.boolean(),
  },
  handler: async (ctx, args) => {
    if (await tenantFilesMode(ctx, args.tenantId) !== "turso") return { status: "not_turso" as const };
    // Turso rows are keyed by (drive, path); legacy no-drive and pre-receipt
    // uploads cannot be planned safely.
    if (!args.driveId || (args.kind === "upload" && args.catalogReceiptProtocol !== 1)) return { status: "update_agent" as const };
    if (args.kind !== "receipts" && await writeFrozen(ctx, args.tenantId)) return { status: "frozen" as const };
    const { drive, session } = await catalogScope(ctx, args, true);
    for (const projectId of new Set(args.projectIds)) {
      const id = ctx.db.normalizeId("projects", projectId);
      const project = id ? await ctx.db.get(id) : null;
      if (!project || project.tenantId !== args.tenantId) throw new Error("Unknown catalog project.");
    }
    const projects = args.needProjects
      ? (await ctx.db.query("projects").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).collect())
        .map(p => ({ _id: String(p._id), name: p.name, slug: p.slug, client: p.client }))
      : null;
    // D6: reservations in "turso" mode come only from active cleanup jobs.
    const reserved = args.kind === "upload" ? null : await cleanupReservations(ctx, args.tenantId, args.machineId);
    return {
      status: "ok" as const, driveId: String(drive._id), rootPath: session!.rootPath as string, projects,
      reserved: reserved ? { files: [...reserved.files], overflow: reserved.overflow } : null,
      tursoCatalog: drive.tursoCatalogAt !== undefined,
    };
  },
});

/**
 * PR C: records that this drive's rows are in Turso, so drive registration
 * reports hasCatalog without Convex rows (otherwise the agent clears its
 * upload stamps and re-sends the whole drive on every scan). At most one write
 * per drive: only while unset, for a drive of this workspace, in Turso mode.
 */
export const markDriveCatalog = internalMutation({
  args: { tenantId: v.string(), driveId: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("drives", args.driveId);
    const drive = id ? await ctx.db.get(id) : null;
    if (!drive || drive.tenantId !== args.tenantId || drive.tursoCatalogAt !== undefined) return { marked: false };
    if (await tenantFilesMode(ctx, args.tenantId) !== "turso") return { marked: false };
    await ctx.db.patch(drive._id, { tursoCatalogAt: Date.now() });
    return { marked: true };
  },
});

/** Step 4: moves the Convex catalog generation (analysis-relevant changes only) and refuses during a freeze. */
export const beginCatalogWrite = internalMutation({
  args: { tenantId: v.string(), changed: v.number() },
  handler: async (ctx, args) => {
    if (await tenantFilesMode(ctx, args.tenantId) !== "turso") return { ok: false as const, reason: "not_turso" as const };
    if (await writeFrozen(ctx, args.tenantId)) return { ok: false as const, reason: "frozen" as const };
    await dirtyCatalog(ctx, args.tenantId, Math.max(0, Math.floor(args.changed)));
    return { ok: true as const };
  },
});

/** Step 7: dashboard screens reading files through actions reload on this. */
export const finishCatalogWrite = internalMutation({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => { await bumpCatalogVersion(ctx, args.tenantId); },
});

type Outcome = "ignored" | "unchanged" | "forced" | "changed" | "new";

function outcomesOf(plan: ReturnType<typeof planCatalogUpload>, indexes: number[]) {
  const out = new Map<number, Outcome>();
  const written = new Map(plan.writes.map(write => [write.index, write]));
  for (const index of indexes) {
    const write = written.get(index);
    out.set(index, write ? write.kind === "insert" ? "new" : write.analysisRelevant ? "changed" : "forced"
      : plan.receipts.has(index) ? "unchanged" : "ignored");
  }
  return out;
}

export interface TursoUploadArgs {
  scanSessionId: string; machineId: string; driveId?: string; tenantId: string; catalogReceiptProtocol?: number; files: UploadFile[];
}

/** uploadBatch for a workspace on Turso. Same response as files.uploadBatch, without mirror rows. */
export async function tursoUploadBatch(ctx: any, args: TursoUploadArgs, deps: { fetch?: FetchLike } = {}): Promise<any> {
  const files = args.files;
  const scope = await ctx.runQuery(internal.catalogWrites.writeScope, {
    kind: "upload", scanSessionId: args.scanSessionId, machineId: args.machineId, driveId: args.driveId, tenantId: args.tenantId,
    catalogReceiptProtocol: args.catalogReceiptProtocol, projectIds: [...new Set(files.flatMap(f => f.projectId === undefined ? [] : [f.projectId]))],
    needProjects: files.some(f => !f.projectId),
  });
  if (scope.status === "update_agent") return updateAgent();
  if (scope.status === "frozen") return frozen();
  if (scope.status === "not_turso") return retrySoon("The workspace's file store changed. Retry shortly.");
  const db = await tenantDatabase(ctx, args.tenantId, deps);
  try {
    const timestamp = Date.now();
    const base = { files, tenantId: args.tenantId, machineId: args.machineId, driveId: scope.driveId, rootPath: scope.rootPath, timestamp,
      projects: scope.projects, newId: () => newCatalogId() };
    const allIndexes = files.map((_f, i) => i);
    let plan = planCatalogUpload({ ...base, existingByPath: await readFilesByDrivePaths(db.client, scope.driveId, files.map(f => f.path), args.tenantId) });
    const receipts = new Map<number, CatalogReceipt>(plan.receipts);
    const outcomes = outcomesOf(plan, allIndexes);
    let wrote = false;
    for (let attempt = 0; plan.writes.length; attempt++) {
      const begun = await ctx.runMutation(internal.catalogWrites.beginCatalogWrite, { tenantId: args.tenantId, changed: plan.dirtyDelta });
      if (!begun.ok) {
        if (wrote) await ctx.runMutation(internal.catalogWrites.finishCatalogWrite, { tenantId: args.tenantId });
        return begun.reason === "frozen" ? frozen() : retrySoon("The workspace's file store changed. Retry shortly.");
      }
      const statements = plan.writes.map(write => write.kind === "insert" ? insertFile(rowFromDoc(write.doc, timestamp))
        : casUpdateFile(rowFromDoc(write.doc, timestamp), write.expectedRevision!));
      // Forced observations do not move the generation (they never marked the catalog dirty).
      const results = await db.client.executeTransaction(plan.dirtyDelta > 0 ? [...statements, BUMP_GENERATION] : statements);
      const conflicted = plan.writes.filter((_write, i) => results[i].affectedRowCount === 0).map(write => write.index);
      if (results.slice(0, statements.length).some(result => result.affectedRowCount > 0)) wrote = true;
      if (!conflicted.length) break;
      if (attempt >= 1) {
        if (wrote) await ctx.runMutation(internal.catalogWrites.finishCatalogWrite, { tenantId: args.tenantId });
        return retrySoon("Catalog rows changed while this batch was saved. Retry shortly.");
      }
      // Re-read and re-plan the conflicted files, and later files with the same path.
      const first = new Map<string, number>();
      for (const index of conflicted) if (!first.has(files[index].path)) first.set(files[index].path, index);
      const indexes = allIndexes.filter(index => first.has(files[index].path) && index >= first.get(files[index].path)!);
      const fresh = await readFilesByDrivePaths(db.client, scope.driveId, [...first.keys()], args.tenantId);
      plan = planCatalogUpload({ ...base, indexes, existingByPath: fresh });
      for (const index of indexes) receipts.delete(index);
      for (const [index, receipt] of plan.receipts) receipts.set(index, receipt);
      for (const [index, outcome] of outcomesOf(plan, indexes)) outcomes.set(index, outcome);
    }
    if (wrote) await ctx.runMutation(internal.catalogWrites.finishCatalogWrite, { tenantId: args.tenantId });
    // Receipts (new, changed or unchanged rows) prove this drive's catalog is in Turso.
    if (receipts.size && !scope.tursoCatalog) await ctx.runMutation(internal.catalogWrites.markDriveCatalog, { tenantId: args.tenantId, driveId: scope.driveId });
    const count = (kind: Outcome) => [...outcomes.values()].filter(outcome => outcome === kind).length;
    return {
      success: true, uploaded: files.length, newFiles: count("new"), changedFiles: count("changed"), ignoredSmallFiles: count("ignored"),
      receipts: allIndexes.filter(index => receipts.has(index)).map(index => receipts.get(index)!),
    };
  } catch (error) {
    throw new Error(safeError(error, db.secrets));
  }
}

export interface TursoReceiptArgs {
  scanSessionId: string; machineId: string; driveId: string; tenantId: string;
  files: { path: string; sizeBytes: number; modifiedAtFile: number; quickHash?: string; fullHash?: string;
    fileId?: string; catalogVersion?: number; driveId?: string; machineId?: string }[];
}

async function receiptScope(ctx: any, kind: "receipts" | "missing", args: TursoReceiptArgs) {
  return await ctx.runQuery(internal.catalogWrites.writeScope, {
    kind, scanSessionId: args.scanSessionId, machineId: args.machineId, driveId: args.driveId, tenantId: args.tenantId, projectIds: [], needProjects: false,
  });
}

/** getCatalogReceipts for a workspace on Turso (read-only). */
export async function tursoCatalogReceipts(ctx: any, args: TursoReceiptArgs, deps: { fetch?: FetchLike } = {}): Promise<any> {
  const scope = await receiptScope(ctx, "receipts", args);
  if (scope.status === "update_agent") return updateAgent();
  if (scope.status !== "ok") return retrySoon("The workspace's file store changed. Retry shortly.");
  const db = await tenantDatabase(ctx, args.tenantId, deps);
  try {
    const reserved = new Set<string>(scope.reserved.files);
    const byPath = await readFilesByDrivePaths(db.client, scope.driveId, args.files.map(f => f.path), args.tenantId);
    const receipts: CatalogReceipt[] = [], rejected: { path: string; status: string }[] = [];
    for (const expected of args.files) {
      if (!catalogPathWithin(expected.path, scope.rootPath)) { rejected.push({ path: expected.path, status: "conflict" }); continue; }
      const file = byPath.get(expected.path);
      if (!file || file.machineId !== args.machineId || file.source !== "local") { rejected.push({ path: expected.path, status: "not_found" }); continue; }
      if (scope.reserved.overflow || reserved.has(file._id)) { rejected.push({ path: expected.path, status: "deferred" }); continue; }
      if (!catalogKnownFingerprintMatches(file, expected)) { rejected.push({ path: expected.path, status: "conflict" }); continue; }
      receipts.push(catalogReceipt(file));
    }
    return { success: true, receipts, rejected };
  } catch (error) {
    throw new Error(safeError(error, db.secrets));
  }
}

/** reportMissingFiles for a workspace on Turso: revision- and fingerprint-checked soft deletes. */
export async function tursoReportMissingFiles(ctx: any, args: TursoReceiptArgs, deps: { fetch?: FetchLike } = {}): Promise<any> {
  const scope = await receiptScope(ctx, "missing", args);
  if (scope.status === "update_agent") return updateAgent();
  if (scope.status === "frozen") return frozen();
  if (scope.status !== "ok") return retrySoon("The workspace's file store changed. Retry shortly.");
  const db = await tenantDatabase(ctx, args.tenantId, deps);
  try {
    const reserved = new Set<string>(scope.reserved.files);
    const byId = await readFilesByIds(db.client, args.files.flatMap(f => typeof f.fileId === "string" ? [f.fileId] : []), args.tenantId);
    const receipts: { path: string; status: string }[] = [];
    const planned: { slot: number; statement: ReturnType<typeof casDeleteFile> }[] = [];
    const now = Date.now();
    for (const expected of args.files) {
      if (!Number.isSafeInteger(expected.catalogVersion) || expected.catalogVersion! < 0 || !catalogPathWithin(expected.path, scope.rootPath) ||
        (expected.driveId !== undefined && expected.driveId !== args.driveId) ||
        (expected.machineId !== undefined && expected.machineId !== args.machineId)) {
        receipts.push({ path: expected.path, status: "conflict" }); continue;
      }
      const file: CatalogDoc | undefined = byId.get(expected.fileId ?? "");
      if (!file || file.machineId !== args.machineId || file.driveId !== scope.driveId || file.path !== expected.path || file.source !== "local") {
        receipts.push({ path: expected.path, status: "not_found" }); continue;
      }
      if (scope.reserved.overflow || reserved.has(file._id)) { receipts.push({ path: expected.path, status: "deferred" }); continue; }
      if (file.deletedAt !== undefined) { receipts.push({ path: expected.path, status: "already_deleted" }); continue; }
      if ((file.observationRevision ?? 0) !== expected.catalogVersion || !catalogFingerprintMatches(file, expected)) {
        receipts.push({ path: expected.path, status: "conflict" }); continue;
      }
      planned.push({ slot: receipts.length, statement: casDeleteFile({ id: file._id, expectedRevision: expected.catalogVersion!,
        fingerprint: { path: file.path, sizeBytes: file.sizeBytes, modifiedAtFile: file.modifiedAtFile, quickHash: expected.quickHash ?? null, fullHash: expected.fullHash ?? null },
        deletedAt: now, syncedAt: now }) });
      receipts.push({ path: expected.path, status: "pending" });
      // A repeated id in the same request sees the planned deletion, like the Convex loop.
      byId.set(file._id, { ...file, deletedAt: now });
    }
    if (planned.length) {
      const begun = await ctx.runMutation(internal.catalogWrites.beginCatalogWrite, { tenantId: args.tenantId, changed: planned.length });
      if (!begun.ok) return begun.reason === "frozen" ? frozen() : retrySoon("The workspace's file store changed. Retry shortly.");
      const results = await db.client.executeTransaction([...planned.map(entry => entry.statement), BUMP_GENERATION]);
      planned.forEach((entry, i) => { receipts[entry.slot].status = results[i].affectedRowCount === 1 ? "deleted" : "conflict"; });
      if (planned.some((_entry, i) => results[i].affectedRowCount === 1))
        await ctx.runMutation(internal.catalogWrites.finishCatalogWrite, { tenantId: args.tenantId });
    }
    return { success: true, receipts };
  } catch (error) {
    throw new Error(safeError(error, db.secrets));
  }
}
