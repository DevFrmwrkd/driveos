// Row shapes, validation and SQL builders for the per-workspace Turso file
// store. Shared by the agent (mirror writes) and Convex (backfill, verify).
import type { SqlValue, Stmt } from "./pipeline";

export interface FileRow {
  id: string;
  driveId: string | null;
  machineId: string | null;
  projectId: string | null;
  source: string;
  path: string;
  name: string;
  extension: string;
  sizeBytes: number;
  createdAtFile: number;
  modifiedAtFile: number;
  lastSeenAt: number;
  deletedAt: number | null;
  observationRevision: number;
  quickHash: string | null;
  fullHash: string | null;
  classification: string;
  riskLevel: string;
  storageTier: string;
  isGenerated: boolean;
  isRaw: boolean;
  isFinal: boolean;
  isProjectFile: boolean;
  /** Canonical JSON text (sorted keys), or null. */
  metadata: string | null;
  syncedAt: number;
}

export interface CloudFileRow {
  id: string;
  provider: string;
  providerFileId: string;
  cloudConnectionId: string;
  name: string;
  path: string;
  parentId: string;
  sizeBytes: number;
  mimeType: string;
  md5Checksum: string | null;
  modifiedTime: number;
  trashed: boolean;
  projectId: string | null;
  classification: string;
  metadata: string | null;
  syncedAt: number;
}

type Kind = "id" | "string" | "nstring" | "number" | "nnumber" | "revision" | "bool" | "json" | "synced";
// [field, column, kind]. Order is the column order of every statement and of
// the checksum canonicalization, so never reorder; append new fields only.
export const FILE_FIELDS: readonly (readonly [keyof FileRow, string, Kind])[] = [
  ["id", "id", "id"],
  ["driveId", "drive_id", "nstring"],
  ["machineId", "machine_id", "nstring"],
  ["projectId", "project_id", "nstring"],
  ["source", "source", "string"],
  ["path", "path", "string"],
  ["name", "name", "string"],
  ["extension", "extension", "string"],
  ["sizeBytes", "size_bytes", "number"],
  ["createdAtFile", "created_at_file", "number"],
  ["modifiedAtFile", "modified_at_file", "number"],
  ["lastSeenAt", "last_seen_at", "number"],
  ["deletedAt", "deleted_at", "nnumber"],
  ["observationRevision", "observation_revision", "revision"],
  ["quickHash", "quick_hash", "nstring"],
  ["fullHash", "full_hash", "nstring"],
  ["classification", "classification", "string"],
  ["riskLevel", "risk_level", "string"],
  ["storageTier", "storage_tier", "string"],
  ["isGenerated", "is_generated", "bool"],
  ["isRaw", "is_raw", "bool"],
  ["isFinal", "is_final", "bool"],
  ["isProjectFile", "is_project_file", "bool"],
  ["metadata", "metadata", "json"],
  ["syncedAt", "synced_at", "synced"],
] as const;

export const CLOUD_FILE_FIELDS: readonly (readonly [keyof CloudFileRow, string, Kind])[] = [
  ["id", "id", "id"],
  ["provider", "provider", "string"],
  ["providerFileId", "provider_file_id", "string"],
  ["cloudConnectionId", "cloud_connection_id", "string"],
  ["name", "name", "string"],
  ["path", "path", "string"],
  ["parentId", "parent_id", "string"],
  ["sizeBytes", "size_bytes", "number"],
  ["mimeType", "mime_type", "string"],
  ["md5Checksum", "md5_checksum", "nstring"],
  ["modifiedTime", "modified_time", "number"],
  ["trashed", "trashed", "bool"],
  ["projectId", "project_id", "nstring"],
  ["classification", "classification", "string"],
  ["metadata", "metadata", "json"],
  ["syncedAt", "synced_at", "synced"],
] as const;

export const FILE_COLUMNS = FILE_FIELDS.map(([, column]) => column);
export const CLOUD_FILE_COLUMNS = CLOUD_FILE_FIELDS.map(([, column]) => column);

export class FileRowError extends Error {
  constructor(message: string) { super(message); this.name = "FileRowError"; }
}

function checkValue(kind: Kind, value: unknown, field: string) {
  const fail = (what: string) => { throw new FileRowError(`Field ${field} ${what}.`); };
  switch (kind) {
    case "id":
      if (typeof value !== "string" || value.length < 1 || value.length > 64) fail("must be an id of 1 to 64 characters");
      return value;
    case "string":
      if (typeof value !== "string") fail("must be a string");
      return value;
    case "nstring":
      if (value !== null && typeof value !== "string") fail("must be a string or null");
      return value;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) fail("must be a finite number");
      return value;
    case "nnumber":
      if (value !== null && (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) fail("must be a finite number or null");
      return value;
    case "revision":
    case "synced":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail("must be a non-negative safe integer");
      return value;
    case "bool":
      if (typeof value !== "boolean") fail("must be a boolean");
      return value;
    case "json":
      if (value === null) return null;
      if (typeof value !== "string") fail("must be JSON text or null");
      try { JSON.parse(value as string); } catch { fail("must be valid JSON"); }
      return value;
  }
}

function validate<T>(fields: readonly (readonly [keyof T, string, Kind])[], input: unknown, label: string): T {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new FileRowError(`${label} must be an object.`);
  const source = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [field, , kind] of fields) {
    if (!Object.prototype.hasOwnProperty.call(source, field)) throw new FileRowError(`${label} is missing ${String(field)}.`);
    out[field as string] = checkValue(kind, source[field as string], String(field));
  }
  return out as T;
}

/** Validates a row (for example one returned by the server) and keeps known fields only. */
export function validateFileRow(input: unknown): FileRow { return validate<FileRow>(FILE_FIELDS, input, "File row"); }
export function validateCloudFileRow(input: unknown): CloudFileRow { return validate<CloudFileRow>(CLOUD_FILE_FIELDS, input, "Cloud file row"); }

function sqlValue(kind: Kind, value: unknown): SqlValue {
  if (kind === "bool") return value ? 1 : 0;
  return value as SqlValue;
}

function upsertStatements<T>(table: string, fields: readonly (readonly [keyof T, string, Kind])[], rows: T[], perStmt: number, fence: string): Stmt[] {
  if (!Number.isSafeInteger(perStmt) || perStmt < 1 || perStmt > 100) throw new FileRowError("Rows per statement must be 1 to 100.");
  const columns = fields.map(([, column]) => column);
  const placeholders = `(${columns.map(() => "?").join(",")})`;
  const updates = columns.filter(column => column !== "id").map(column => `${column}=excluded.${column}`).join(",");
  const differs = columns.filter(column => column !== "id" && column !== "synced_at")
    .map(column => `${table}.${column} IS NOT excluded.${column}`).join(" OR ");
  const where = fence.replace("{differs}", differs);
  const statements: Stmt[] = [];
  for (let i = 0; i < rows.length; i += perStmt) {
    const chunk = rows.slice(i, i + perStmt);
    const args: SqlValue[] = [];
    for (const row of chunk) for (const [field, , kind] of fields) args.push(sqlValue(kind, (row as any)[field]));
    statements.push({
      sql: `INSERT INTO ${table} (${columns.join(",")}) VALUES ${chunk.map(() => placeholders).join(",")} ` +
        `ON CONFLICT(id) DO UPDATE SET ${updates} WHERE ${where}`,
      args,
    });
  }
  return statements;
}

// A higher observation revision always wins. At an equal revision the newer
// sync wins, but only when a column actually differs, so an unchanged row
// writes nothing (quarantine sets deletedAt without bumping the revision).
const FILE_FENCE = "excluded.observation_revision > files.observation_revision OR " +
  "(excluded.observation_revision = files.observation_revision AND excluded.synced_at >= files.synced_at AND ({differs}))";
const CLOUD_FENCE = "excluded.synced_at >= cloud_files.synced_at AND ({differs})";

export function upsertFileRowsStatements(rows: FileRow[], perStmt = 100): Stmt[] {
  return upsertStatements<FileRow>("files", FILE_FIELDS, rows, perStmt, FILE_FENCE);
}
export function upsertCloudFileRowsStatements(rows: CloudFileRow[], perStmt = 100): Stmt[] {
  return upsertStatements<CloudFileRow>("cloud_files", CLOUD_FILE_FIELDS, rows, perStmt, CLOUD_FENCE);
}

function fromSql<T>(fields: readonly (readonly [keyof T, string, Kind])[], row: Record<string, string | number | null>, label: string): T {
  const out: Record<string, unknown> = {};
  for (const [field, column, kind] of fields) {
    const value = row[column];
    out[field as string] = kind === "bool" ? (value === 1 ? true : value === 0 ? false : value) : value;
  }
  return validate<T>(fields, out, label);
}
export function fileRowFromSql(row: Record<string, string | number | null>): FileRow { return fromSql<FileRow>(FILE_FIELDS, row, "Turso file row"); }
export function cloudFileRowFromSql(row: Record<string, string | number | null>): CloudFileRow { return fromSql<CloudFileRow>(CLOUD_FILE_FIELDS, row, "Turso cloud file row"); }

/** JSON array of every field except syncedAt, in column order. Checksum input. */
export function canonicalFileRow(row: FileRow): string {
  return JSON.stringify(FILE_FIELDS.filter(([field]) => field !== "syncedAt").map(([field]) => row[field]));
}
export function canonicalCloudFileRow(row: CloudFileRow): string {
  return JSON.stringify(CLOUD_FILE_FIELDS.filter(([field]) => field !== "syncedAt").map(([field]) => row[field]));
}

/** Field names that differ (syncedAt excluded). null equals undefined; numbers compare with Object.is. */
export function differingFields<T extends FileRow | CloudFileRow>(a: T, b: T): string[] {
  const fields = ("driveId" in a ? FILE_FIELDS : CLOUD_FILE_FIELDS) as readonly (readonly [string, string, Kind])[];
  const out: string[] = [];
  for (const [field] of fields) {
    if (field === "syncedAt") continue;
    const left = (a as any)[field] ?? null, right = (b as any)[field] ?? null;
    if (!Object.is(left, right)) out.push(field);
  }
  return out;
}

// Must stay identical to the key logic in convex/duplicates.ts (stageDuplicates).
export const MAX_DUPLICATE_HASH_LENGTH = 512;
export function duplicateKey(row: Pick<FileRow, "sizeBytes" | "fullHash" | "quickHash" | "deletedAt">): string | null {
  if (row.deletedAt !== null && row.deletedAt !== undefined) return null;
  if (!(row.sizeBytes > 0)) return null;
  const type = row.fullHash ? "exact" : row.quickHash ? "likely" : null;
  if (!type) return null;
  const hash = (row.fullHash || row.quickHash)!;
  if (hash.length > MAX_DUPLICATE_HASH_LENGTH) return null;
  return `${type}:${hash}`;
}

/** One row per duplicate group: k, n, min_id, max_id, bytes. */
export const DUPLICATE_GROUPS_SQL = `SELECT k, COUNT(*) AS n, MIN(id) AS min_id, MAX(id) AS max_id, SUM(size_bytes) AS bytes FROM (
  SELECT id, size_bytes, CASE WHEN NULLIF(full_hash,'') IS NOT NULL THEN 'exact:'||full_hash ELSE 'likely:'||quick_hash END AS k
  FROM files WHERE deleted_at IS NULL AND size_bytes > 0
    AND COALESCE(NULLIF(full_hash,''), NULLIF(quick_hash,'')) IS NOT NULL
    AND length(COALESCE(NULLIF(full_hash,''), quick_hash)) <= ${MAX_DUPLICATE_HASH_LENGTH}
) GROUP BY k HAVING COUNT(*) >= 2 ORDER BY k`;

export interface DuplicateGroup { k: string; n: number; minId: string; maxId: string; bytes: number }

/** The same groups as DUPLICATE_GROUPS_SQL, computed in memory. */
export function duplicateGroupsOf(rows: Iterable<Pick<FileRow, "id" | "sizeBytes" | "fullHash" | "quickHash" | "deletedAt">>): DuplicateGroup[] {
  const groups = new Map<string, DuplicateGroup>();
  for (const row of rows) {
    const k = duplicateKey(row);
    if (!k) continue;
    const group = groups.get(k);
    if (!group) groups.set(k, { k, n: 1, minId: row.id, maxId: row.id, bytes: row.sizeBytes });
    else {
      group.n++; group.bytes += row.sizeBytes;
      if (row.id < group.minId) group.minId = row.id;
      if (row.id > group.maxId) group.maxId = row.id;
    }
  }
  return [...groups.values()].filter(group => group.n >= 2).sort((a, b) => a.k < b.k ? -1 : a.k > b.k ? 1 : 0);
}

function escapeRegex(text: string) { return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/** True when host is <dbName>-<org>[.region...].turso.io. */
export function isTursoHostname(host: string, dbName: string, org: string): boolean {
  if (typeof host !== "string" || !dbName || !org) return false;
  return new RegExp(`^${escapeRegex(dbName)}-${escapeRegex(org)}(\\.[a-z0-9-]+)*\\.turso\\.io$`).test(host);
}

/** Agent-side check: an https URL whose host is under turso.io, with no path, credentials or port. */
export function isTursoDatabaseUrl(url: string): boolean {
  if (typeof url !== "string") return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  return parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.port &&
    (parsed.pathname === "/" || parsed.pathname === "") && !parsed.search && !parsed.hash &&
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.turso\.io$/.test(parsed.hostname);
}
