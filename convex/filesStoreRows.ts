// Convex document -> Turso row mapping. One function, used by the upload
// mirror (files.ts), backfill and verify, so all three agree byte for byte.
import { convexToJson } from "convex/values";
import type { CloudFileRow, FileRow } from "../packages/shared/src/filesStore/rows";

function sortKeys(value: any): any {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, any> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

/** Canonical JSON text of a Convex value (sorted keys), or null when absent. */
export function canonicalMetadata(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(sortKeys(convexToJson(value as any)));
}

const optional = <T>(value: T | undefined | null): T | null => value === undefined ? null : value;

export function toFileRow(doc: any, syncedAt: number): FileRow {
  return {
    id: String(doc._id),
    driveId: optional(doc.driveId),
    machineId: optional(doc.machineId),
    projectId: optional(doc.projectId),
    source: doc.source,
    path: doc.path,
    name: doc.name,
    extension: doc.extension,
    sizeBytes: doc.sizeBytes,
    createdAtFile: doc.createdAtFile,
    modifiedAtFile: doc.modifiedAtFile,
    lastSeenAt: doc.lastSeenAt,
    deletedAt: optional(doc.deletedAt),
    observationRevision: doc.observationRevision ?? 0,
    quickHash: optional(doc.quickHash),
    fullHash: optional(doc.fullHash),
    classification: doc.classification,
    riskLevel: doc.riskLevel,
    storageTier: doc.storageTier,
    isGenerated: doc.isGenerated,
    isRaw: doc.isRaw,
    isFinal: doc.isFinal,
    isProjectFile: doc.isProjectFile,
    metadata: canonicalMetadata(doc.metadata),
    syncedAt,
  };
}

export function toCloudFileRow(doc: any, syncedAt: number): CloudFileRow {
  return {
    id: String(doc._id),
    provider: doc.provider,
    providerFileId: doc.providerFileId,
    cloudConnectionId: doc.cloudConnectionId,
    name: doc.name,
    path: doc.path,
    parentId: doc.parentId,
    sizeBytes: doc.sizeBytes,
    mimeType: doc.mimeType,
    md5Checksum: optional(doc.md5Checksum),
    modifiedTime: doc.modifiedTime,
    trashed: doc.trashed,
    projectId: optional(doc.projectId),
    classification: doc.classification,
    metadata: canonicalMetadata(doc.metadata),
    syncedAt,
  };
}
