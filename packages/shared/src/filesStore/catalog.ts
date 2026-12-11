// Catalog statements for workspaces whose file rows live in Turso (PR B,
// "turso" mode). Values are always passed as parameters; table and column
// names come from the constants below, never from input.
import { FilesStoreError, type SqlValue, type Stmt } from "./pipeline";
import { CLOUD_FILE_FIELDS, FILE_FIELDS, MAX_DUPLICATE_HASH_LENGTH, type CloudFileRow, type FileRow } from "./rows";

export const MAX_IDS_PER_SELECT = 200;
export const MAX_LIST_LIMIT = 500;

/** Bumped in the same transaction as every catalog change that matters to analysis. */
export const BUMP_GENERATION: Stmt = { sql: "UPDATE catalog_state SET generation = generation + 1 WHERE id = 1" };
export const READ_GENERATION: Stmt = { sql: "SELECT generation FROM catalog_state WHERE id = 1" };
/** Inlined into analysis reads so a page and the generation come from one statement. */
export const GENERATION_SUBQUERY = "(SELECT generation FROM catalog_state WHERE id = 1)";

const FILE_COLUMN_LIST = FILE_FIELDS.map(([, column]) => column);
const sqlBool = (value: boolean) => value ? 1 : 0;

function fileArgs(row: FileRow): SqlValue[] {
  return FILE_FIELDS.map(([field, , kind]) => kind === "bool" ? sqlBool(row[field] as boolean) : row[field] as SqlValue);
}

function clampLimit(limit: number, max = MAX_LIST_LIMIT) {
  if (!Number.isFinite(limit)) return 1;
  return Math.min(max, Math.max(1, Math.floor(limit)));
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(",");

/** One statement per 200 ids. Missing ids are simply absent from the results. */
export function selectFilesByIds(ids: string[]): Stmt[] {
  return chunks([...new Set(ids)], MAX_IDS_PER_SELECT).map(chunk => ({ sql: `SELECT * FROM files WHERE id IN (${placeholders(chunk.length)})`, args: chunk }));
}

/** Rows for exact (drive, path) keys, one statement per 200 paths. */
export function selectFilesByDrivePaths(driveId: string, paths: string[]): Stmt[] {
  return chunks([...new Set(paths)], MAX_IDS_PER_SELECT).map(chunk => ({
    sql: `SELECT * FROM files WHERE drive_id = ? AND path IN (${placeholders(chunk.length)})`, args: [driveId, ...chunk],
  }));
}

export interface ActiveFilesFilter {
  driveId?: string; projectId?: string; classification?: string; riskLevel?: string;
  /** Keyset cursor: only ids after this one. */
  afterId?: string;
  limit: number;
}

/** Active (not deleted) rows, ordered by id, at most 500. */
export function listActiveFiles(filter: ActiveFilesFilter): Stmt {
  const where = ["deleted_at IS NULL"], args: SqlValue[] = [];
  if (filter.driveId !== undefined) { where.push("drive_id = ?"); args.push(filter.driveId); }
  if (filter.projectId !== undefined) { where.push("project_id = ?"); args.push(filter.projectId); }
  if (filter.classification !== undefined) { where.push("classification = ?"); args.push(filter.classification); }
  if (filter.riskLevel !== undefined) { where.push("risk_level = ?"); args.push(filter.riskLevel); }
  if (filter.afterId !== undefined) { where.push("id > ?"); args.push(filter.afterId); }
  return { sql: `SELECT * FROM files WHERE ${where.join(" AND ")} ORDER BY id LIMIT ?`, args: [...args, clampLimit(filter.limit)] };
}

export const COUNT_ACTIVE_FILES: Stmt = { sql: `SELECT COUNT(*) AS n, ${GENERATION_SUBQUERY} AS generation FROM files WHERE deleted_at IS NULL` };

/** Inserts a new row; does nothing (0 rows affected) if (drive_id, path) already exists. */
export function insertFile(row: FileRow): Stmt {
  return {
    sql: `INSERT INTO files (${FILE_COLUMN_LIST.join(",")}) VALUES (${placeholders(FILE_COLUMN_LIST.length)}) ON CONFLICT(drive_id, path) DO NOTHING`,
    args: fileArgs(row),
  };
}

/** Replaces every column of an existing row, only while its revision is still `expectedRevision`. */
export function casUpdateFile(row: FileRow, expectedRevision: number): Stmt {
  const columns = FILE_FIELDS.filter(([field]) => field !== "id");
  return {
    sql: `UPDATE files SET ${columns.map(([, column]) => `${column} = ?`).join(", ")} WHERE id = ? AND observation_revision = ?`,
    args: [...columns.map(([field, , kind]) => kind === "bool" ? sqlBool(row[field] as boolean) : row[field] as SqlValue), row.id, expectedRevision],
  };
}

export interface CatalogFingerprintArgs { path: string; sizeBytes: number; modifiedAtFile: number; quickHash: string | null; fullHash: string | null }

/**
 * Deletion receipt: soft-deletes and bumps the revision only when the row is
 * still active, at `expectedRevision`, and matches the full fingerprint.
 */
export function casDeleteFile(args: { id: string; expectedRevision: number; fingerprint: CatalogFingerprintArgs; deletedAt: number; syncedAt: number }): Stmt {
  const f = args.fingerprint;
  return {
    sql: "UPDATE files SET deleted_at = ?, observation_revision = observation_revision + 1, synced_at = ? " +
      "WHERE id = ? AND observation_revision = ? AND deleted_at IS NULL AND path = ? AND size_bytes = ? AND modified_at_file = ? " +
      "AND quick_hash IS ? AND full_hash IS ?",
    args: [args.deletedAt, args.syncedAt, args.id, args.expectedRevision, f.path, f.sizeBytes, f.modifiedAtFile, f.quickHash, f.fullHash],
  };
}

/** A finished quarantine: soft-deletes an active row without a revision bump (Convex behaviour). */
export function markQuarantined(id: string, deletedAt: number, syncedAt: number): Stmt {
  return { sql: "UPDATE files SET deleted_at = ?, synced_at = ? WHERE id = ? AND deleted_at IS NULL", args: [deletedAt, syncedAt, id] };
}

/** A finished restore: back on disk, with a revision bump (Convex behaviour). */
export function restoreFile(id: string, lastSeenAt: number, syncedAt: number): Stmt {
  return {
    sql: "UPDATE files SET deleted_at = NULL, last_seen_at = ?, observation_revision = observation_revision + 1, synced_at = ? WHERE id = ?",
    args: [lastSeenAt, syncedAt, id],
  };
}

/** Deletes at most `limit` rows of one drive. Repeat until it affects fewer than `limit`. */
export function purgeDrivePage(driveId: string, limit = 500): Stmt {
  return { sql: "DELETE FROM files WHERE id IN (SELECT id FROM files WHERE drive_id = ? LIMIT ?)", args: [driveId, clampLimit(limit)] };
}

// The columns cloud.uploadCloudFileBatch patches on an existing row (it keeps
// provider, connection, trashed and metadata as they are).
const CLOUD_UPLOAD_UPDATES = ["name", "path", "parent_id", "size_bytes", "mime_type", "md5_checksum", "modified_time", "classification", "project_id", "synced_at"];

/** Cloud metadata keyed by (provider, provider_file_id); ids of new rows come from the caller. */
export function upsertCloudFiles(rows: CloudFileRow[]): Stmt[] {
  const columns = CLOUD_FILE_FIELDS.map(([, column]) => column);
  const updates = CLOUD_UPLOAD_UPDATES.map(column => `${column} = excluded.${column}`).join(", ");
  return chunks(rows, 50).map(chunk => ({
    sql: `INSERT INTO cloud_files (${columns.join(",")}) VALUES ${chunk.map(() => `(${placeholders(columns.length)})`).join(",")} ` +
      `ON CONFLICT(provider, provider_file_id) DO UPDATE SET ${updates}`,
    args: chunk.flatMap(row => CLOUD_FILE_FIELDS.map(([field, , kind]) => kind === "bool" ? sqlBool(row[field] as boolean) : row[field] as SqlValue)),
  }));
}

export interface CloudFilesFilter { connectionId?: string; afterId?: string; limit: number }
export function listCloudFiles(filter: CloudFilesFilter): Stmt {
  const where = ["trashed = 0"], args: SqlValue[] = [];
  if (filter.connectionId !== undefined) { where.push("cloud_connection_id = ?"); args.push(filter.connectionId); }
  if (filter.afterId !== undefined) { where.push("id > ?"); args.push(filter.afterId); }
  return { sql: `SELECT * FROM cloud_files WHERE ${where.join(" AND ")} ORDER BY id LIMIT ?`, args: [...args, clampLimit(filter.limit)] };
}

// ---- Ids for rows created in Turso ------------------------------------------

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * `t` + 31 base32 characters (155 random bits). These are not valid Convex
 * ids (Convex validates its own id encoding and table), so
 * `normalizeId("files", ...)` returns null and convex/dual code treats a
 * Turso-created id as not found.
 */
export function newCatalogId(random: (bytes: Uint8Array) => Uint8Array = bytes => globalThis.crypto.getRandomValues(bytes)): string {
  const bytes = random(new Uint8Array(31));
  let out = "t";
  for (const byte of bytes) out += BASE32[byte & 31];
  return out;
}

export function isCatalogId(id: string) { return /^t[a-z2-7]{31}$/.test(id); }

// ---- Statement results -------------------------------------------------------

export function generationOf(rows: Record<string, unknown>[]): number {
  const value = rows[0]?.generation;
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new FilesStoreError("invalid_response", "catalog_state is missing; the database is not at schema v2.");
  return value;
}

export { MAX_DUPLICATE_HASH_LENGTH };
