// File rows for workspaces on Turso, in the shape Convex code already uses.
//
// Convex queries and mutations cannot call Turso (decision D4). An action
// reads the rows first, then calls the same mutation code with that copy of
// the rows as a FileSource; every Convex check and write still happens in one
// transaction, only the freshness of the file rows changes. This module
// registers no functions.
import { ConvexError, jsonToConvex, v } from "convex/values";
import { serverDatabaseClient, type ServerDatabase } from "./filesStoreTokens";
import { safeError } from "./filesStoreConfig";
import { toFileRow } from "./filesStoreRows";
import type { FetchLike, PipelineClient } from "../packages/shared/src/filesStore/pipeline";
import { fileRowFromSql, type FileRow } from "../packages/shared/src/filesStore/rows";
import { selectFilesByDrivePaths, selectFilesByIds } from "../packages/shared/src/filesStore/catalog";

/** A Turso file row as a Convex-style document: SQL nulls are absent fields, never null. */
export interface CatalogDoc {
  _id: string; tenantId: string; driveId?: string; machineId?: string; projectId?: string;
  source: string; path: string; name: string; extension: string; sizeBytes: number;
  createdAtFile: number; modifiedAtFile: number; lastSeenAt: number; deletedAt?: number;
  observationRevision: number; quickHash?: string; fullHash?: string;
  classification: string; riskLevel: string; storageTier: string;
  isGenerated: boolean; isRaw: boolean; isFinal: boolean; isProjectFile: boolean;
  metadata?: any;
}

export const catalogDocValidator = v.object({
  _id: v.string(), tenantId: v.string(), driveId: v.optional(v.string()), machineId: v.optional(v.string()), projectId: v.optional(v.string()),
  source: v.string(), path: v.string(), name: v.string(), extension: v.string(), sizeBytes: v.number(),
  createdAtFile: v.number(), modifiedAtFile: v.number(), lastSeenAt: v.number(), deletedAt: v.optional(v.number()),
  observationRevision: v.number(), quickHash: v.optional(v.string()), fullHash: v.optional(v.string()),
  classification: v.string(), riskLevel: v.string(), storageTier: v.string(),
  isGenerated: v.boolean(), isRaw: v.boolean(), isFinal: v.boolean(), isProjectFile: v.boolean(),
  metadata: v.optional(v.any()),
});

/**
 * SQL nulls become absent fields. This matters: fingerprint, receipt and
 * duplicate code compares with ===, where null !== undefined.
 */
export function docFromFileRow(row: FileRow, tenantId: string): CatalogDoc {
  const doc: Record<string, unknown> = {
    _id: row.id, tenantId, source: row.source, path: row.path, name: row.name, extension: row.extension, sizeBytes: row.sizeBytes,
    createdAtFile: row.createdAtFile, modifiedAtFile: row.modifiedAtFile, lastSeenAt: row.lastSeenAt,
    observationRevision: row.observationRevision, classification: row.classification, riskLevel: row.riskLevel, storageTier: row.storageTier,
    isGenerated: row.isGenerated, isRaw: row.isRaw, isFinal: row.isFinal, isProjectFile: row.isProjectFile,
  };
  const optional: [keyof CatalogDoc, unknown][] = [["driveId", row.driveId], ["machineId", row.machineId], ["projectId", row.projectId],
    ["deletedAt", row.deletedAt], ["quickHash", row.quickHash], ["fullHash", row.fullHash]];
  for (const [key, value] of optional) if (value !== null && value !== undefined) doc[key] = value;
  if (row.metadata !== null) doc.metadata = jsonToConvex(JSON.parse(row.metadata));
  return doc as unknown as CatalogDoc;
}

/** The Turso row for a document (the same mapping backfill and verify use). */
export function rowFromDoc(doc: any, syncedAt: number): FileRow {
  return toFileRow(doc, syncedAt);
}

export type TenantDatabase = ServerDatabase;

/**
 * The workspace database with the server's cached token. `tenantId` must come
 * from the authenticated caller (machine token or dashboard member); the
 * database comes from that workspace's registry row only.
 */
export async function tenantDatabase(ctx: any, tenantId: string, deps: { fetch?: FetchLike } = {}): Promise<TenantDatabase> {
  return await serverDatabaseClient(ctx, tenantId, deps);
}

export async function readFilesByIds(client: PipelineClient, ids: string[], tenantId: string): Promise<Map<string, CatalogDoc>> {
  const out = new Map<string, CatalogDoc>();
  const statements = selectFilesByIds(ids);
  if (!statements.length) return out;
  for (const result of await client.execute(statements))
    for (const raw of result.rows) { const doc = docFromFileRow(fileRowFromSql(raw), tenantId); out.set(doc._id, doc); }
  return out;
}

export async function readFilesByDrivePaths(client: PipelineClient, driveId: string, paths: string[], tenantId: string): Promise<Map<string, CatalogDoc>> {
  const out = new Map<string, CatalogDoc>();
  const statements = selectFilesByDrivePaths(driveId, paths);
  if (!statements.length) return out;
  for (const result of await client.execute(statements))
    for (const raw of result.rows) { const doc = docFromFileRow(fileRowFromSql(raw), tenantId); out.set(doc.path, doc); }
  return out;
}

// ---- File sources -------------------------------------------------------------

export const SNAPSHOT_MISS = "SNAPSHOT_MISS";

/**
 * Thrown when mutation code asks a snapshot for a row the action did not read.
 * A ConvexError, so the transaction rolls back and the calling action sees
 * `data.code === "SNAPSHOT_MISS"` and retries with that id read as well.
 */
export function snapshotMiss(fileId: string) {
  return new ConvexError({ code: SNAPSHOT_MISS, fileId, message: "A file changed while this request was prepared. Try again." });
}

export function snapshotMissId(error: unknown): string | null {
  const data = (error as any)?.data;
  return data && typeof data === "object" && data.code === SNAPSHOT_MISS && typeof data.fileId === "string" ? data.fileId : null;
}

/** Validator for the snapshot an action passes to a mutation: [id, row or null] pairs. */
export const fileSnapshotValidator = v.array(v.object({ id: v.string(), doc: v.union(catalogDocValidator, v.null()) }));
export type FileSnapshotEntries = { id: string; doc: CatalogDoc | null }[];
export const snapshotEntries = (snapshot: Record<string, CatalogDoc | null>): FileSnapshotEntries =>
  Object.entries(snapshot).map(([id, doc]) => ({ id, doc }));
export const snapshotFromEntries = (entries: FileSnapshotEntries) => snapshotFileSource(Object.fromEntries(entries.map(entry => [entry.id, entry.doc])));

export interface FileSource {
  /** The row (deleted or not), or null if it does not exist. */
  get(fileId: string): Promise<any | null>;
}

/** Today's behaviour: Convex rows ("convex" and "dual" modes). */
export function convexFileSource(ctx: any): FileSource {
  return {
    async get(fileId: string) {
      const id = ctx.db.normalizeId("files", fileId);
      return id ? await ctx.db.get(id) : null;
    },
  };
}

/**
 * Rows an action read from Turso: id -> row, or null when it read the id and
 * found nothing. A row filed under another id is refused, never served.
 */
export function snapshotFileSource(entries: Record<string, CatalogDoc | null>): FileSource {
  return {
    async get(fileId: string) {
      if (!Object.prototype.hasOwnProperty.call(entries, fileId)) throw snapshotMiss(fileId);
      const doc = entries[fileId];
      if (!doc) return null;
      if (doc._id !== fileId) throw new ConvexError("A file row does not match the requested file.");
      return { ...doc };
    },
  };
}

/** Builds the snapshot for exactly these ids (missing rows map to null). */
export async function readSnapshot(client: PipelineClient, ids: string[], tenantId: string): Promise<Record<string, CatalogDoc | null>> {
  const found = await readFilesByIds(client, ids, tenantId);
  const out: Record<string, CatalogDoc | null> = {};
  for (const id of new Set(ids)) out[id] = found.get(id) ?? null;
  return out;
}

/** For HTTP actions: the rows for these ids from the caller's workspace database, as snapshot entries. */
export async function tursoSnapshot(ctx: any, tenantId: string, ids: string[], deps: { fetch?: FetchLike } = {}): Promise<FileSnapshotEntries> {
  if (!ids.length) return [];
  const db = await tenantDatabase(ctx, tenantId, deps);
  try {
    return snapshotEntries(await readSnapshot(db.client, ids, tenantId));
  } catch (error) {
    throw new Error(safeError(error, db.secrets));
  }
}
