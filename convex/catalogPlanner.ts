// The catalog upload rules, as pure functions shared by both write paths:
// files.uploadBatch (Convex rows, "convex" and "dual" modes) and
// catalogWrites (Turso rows, "turso" mode). Neither path may re-implement a
// rule: the sub-1 MB backstop, the scan-root check, project guessing, the
// ownership check, the hash-keeping rules, "write nothing for an unchanged
// file" and forced observations all live here.
//
// This module must stay free of database access and of imports beyond
// catalogObservations, so test loaders of files.ts keep working.
import { ConvexError } from "convex/values";
import { catalogPathWithin, catalogReceipt, type CatalogReceipt } from "./catalogObservations";

export const MIN_GENERIC_CATALOG_FILE_SIZE_BYTES = 1024 * 1024;

export interface UploadFile {
  path: string; name: string; extension: string; sizeBytes: number; createdAtFile: number; modifiedAtFile: number;
  quickHash?: string; fullHash?: string; classification: string; riskLevel: string;
  isGenerated: boolean; isRaw: boolean; isFinal: boolean; isProjectFile: boolean;
  projectId?: string; forceObservation?: boolean; normalizedPath?: string; parentPath?: string;
}

/**
 * The scan-root check (receipt protocol only) and the backstop for pre-1.1
 * agents and legacy configs: no row per cache crumb or sidecar. Small project
 * files stay, because they are product-critical and relatively rare.
 * Returns false for a file that must be ignored; throws outside the root.
 */
export function admitCatalogFile(f: UploadFile, receiptProtocol: boolean, rootPath: string | undefined): boolean {
  if (receiptProtocol && !catalogPathWithin(f.path, rootPath ?? "")) throw new ConvexError("File is outside the active scan root.");
  return !(f.sizeBytes < MIN_GENERIC_CATALOG_FILE_SIZE_BYTES && !f.isProjectFile);
}

/** Guesses a project from the path; only this workspace's projects may be passed in. */
export function guessProjectId(path: string, projects: { _id: unknown; name: string; slug: string; client: string }[]): string | undefined {
  const pathLower = path.toLowerCase();
  const matchedProject = projects.find((p) => {
    const namePart = p.name.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const slugPart = p.slug.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const clientPart = p.client.toLowerCase().replace(/[^a-z0-9]+/g, "");
    return (
      (namePart && pathLower.includes(namePart)) ||
      (slugPart && pathLower.includes(slugPart)) ||
      (clientPart && pathLower.includes(clientPart))
    );
  });
  return matchedProject ? matchedProject._id as string : undefined;
}

/** A row under this path that belongs to another workspace, source or machine fails closed. */
export function assertCatalogOwner(existing: any, tenantId: string, machineId: string) {
  if (existing && (existing.tenantId !== tenantId || existing.source !== "local" || (existing.machineId && existing.machineId !== machineId)))
    throw new ConvexError("File does not belong to this catalog machine.");
}

export type CatalogDecision =
  | { kind: "unchanged" }
  | { kind: "forced"; patch: { observationRevision: number } }
  | { kind: "changed"; patch: Record<string, unknown> }
  | { kind: "new"; doc: Record<string, unknown> };

/** What one admitted, owned file does to its row. Pure: the caller writes. */
export function decideCatalogFile(input: {
  f: UploadFile; existing: any; resolvedProjectId: string | undefined; machineId: string; tenantId: string;
  driveId: string | undefined; timestamp: number; receiptProtocol: boolean;
}): CatalogDecision {
  const { f, existing, resolvedProjectId, timestamp } = input;
  if (existing) {
    // An unchanged quick scan keeps the stored full hash; changed content
    // invalidates it. A scan guess never CLEARS a projectId —
    // it may have been assigned manually in the dashboard.
    const nextQuickHash = f.quickHash || existing.quickHash;
    const sameContentFingerprint = existing.sizeBytes === f.sizeBytes &&
      existing.modifiedAtFile === f.modifiedAtFile &&
      (!f.quickHash || existing.quickHash === f.quickHash);
    // A quick rescan cannot vouch for the previous full checksum after a
    // content/stat change. Keeping it could classify an edited unique file
    // as an exact duplicate until a full hash is recomputed.
    const nextFullHash = f.fullHash || (sameContentFingerprint ? existing.fullHash : undefined);
    const nextProjectId = resolvedProjectId ?? existing.projectId;

    const unchanged =
      existing.sizeBytes === f.sizeBytes &&
      existing.modifiedAtFile === f.modifiedAtFile &&
      existing.quickHash === nextQuickHash &&
      existing.fullHash === nextFullHash &&
      existing.projectId === nextProjectId &&
      existing.classification === f.classification &&
      existing.riskLevel === f.riskLevel &&
      existing.isGenerated === f.isGenerated &&
      existing.isRaw === f.isRaw &&
      existing.isFinal === f.isFinal &&
      existing.isProjectFile === f.isProjectFile &&
      existing.machineId === input.machineId &&
      !existing.deletedAt;

    // Nothing material changed → write nothing. lastSeenAt intentionally
    // goes stale on unchanged rows; nothing queries it.
    if (unchanged) {
      if (input.receiptProtocol && f.forceObservation) return { kind: "forced", patch: { observationRevision: (existing.observationRevision ?? 0) + 1 } };
      return { kind: "unchanged" };
    }
    return {
      kind: "changed",
      patch: {
        machineId: input.machineId,
        observationRevision: (existing.observationRevision ?? 0) + 1,
        projectId: nextProjectId,
        sizeBytes: f.sizeBytes,
        modifiedAtFile: f.modifiedAtFile,
        lastSeenAt: timestamp,
        quickHash: nextQuickHash,
        fullHash: nextFullHash,
        classification: f.classification,
        riskLevel: f.riskLevel,
        isGenerated: f.isGenerated,
        isRaw: f.isRaw,
        isFinal: f.isFinal,
        isProjectFile: f.isProjectFile,
        // Opportunistically compact legacy rows whenever they genuinely
        // change; setting optional fields to undefined removes them.
        normalizedPath: undefined,
        parentPath: undefined,
        scanSessionId: undefined,
        // A re-appearing file that was quarantined/soft-deleted is back on disk.
        deletedAt: undefined,
      },
    };
  }
  return {
    kind: "new",
    doc: {
      tenantId: input.tenantId,
      projectId: resolvedProjectId,
      driveId: input.driveId,
      machineId: input.machineId,
      source: "local",
      path: f.path,
      name: f.name,
      extension: f.extension,
      sizeBytes: f.sizeBytes,
      createdAtFile: f.createdAtFile,
      modifiedAtFile: f.modifiedAtFile,
      lastSeenAt: timestamp,
      quickHash: f.quickHash,
      fullHash: f.fullHash,
      classification: f.classification,
      riskLevel: f.riskLevel,
      storageTier: "hot", // Defaults to drive/local storage tier
      isGenerated: f.isGenerated,
      isRaw: f.isRaw,
      isFinal: f.isFinal,
      isProjectFile: f.isProjectFile,
      observationRevision: 1,
    },
  };
}

/** `existing` with `patch` applied the way ctx.db.patch applies it (undefined removes a field). */
export function applyCatalogPatch<T extends Record<string, unknown>>(existing: T, patch: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(patch)) if (value === undefined) delete out[key]; else out[key] = value;
  return out as T;
}

const withoutUndefined = (doc: Record<string, unknown>) => applyCatalogPatch({}, doc);

export interface PlannedCatalogWrite {
  /** Index of the uploaded file this write belongs to. */
  index: number;
  kind: "insert" | "update";
  /** The complete row after the write. */
  doc: any;
  /** For updates: the revision the stored row must still have. */
  expectedRevision?: number;
  /** Counts toward dirtyDelta (forced observations do not). */
  analysisRelevant: boolean;
}

export interface CatalogUploadPlan {
  writes: PlannedCatalogWrite[];
  /** One receipt per admitted file (receipt protocol), by file index. */
  receipts: Map<number, CatalogReceipt>;
  newFiles: number; changedFiles: number; ignoredSmallFiles: number; forcedObservations: number;
  dirtyDelta: number;
}

/**
 * The whole batch for a path that read every existing row up front ("turso"
 * mode: one read by drive and path). Files are planned in order and repeated
 * paths see the row the earlier file planned, exactly like the sequential
 * Convex loop. `projects` is required when some file has no projectId.
 */
export function planCatalogUpload(input: {
  files: UploadFile[]; indexes?: number[]; existingByPath: Map<string, any>; tenantId: string; machineId: string; driveId: string;
  rootPath: string; timestamp: number; projects: { _id: unknown; name: string; slug: string; client: string }[] | null;
  newId: () => string;
}): CatalogUploadPlan {
  const plan: CatalogUploadPlan = { writes: [], receipts: new Map(), newFiles: 0, changedFiles: 0, ignoredSmallFiles: 0, forcedObservations: 0, dirtyDelta: 0 };
  const indexes = input.indexes ?? input.files.map((_f, i) => i);
  for (const index of indexes) {
    const f = input.files[index];
    if (!admitCatalogFile(f, true, input.rootPath)) { plan.ignoredSmallFiles++; continue; }
    let resolvedProjectId = f.projectId;
    if (!resolvedProjectId) {
      if (!input.projects) throw new ConvexError("Project list missing for project guessing.");
      resolvedProjectId = guessProjectId(f.path, input.projects);
    }
    const existing = input.existingByPath.get(f.path) ?? null;
    assertCatalogOwner(existing, input.tenantId, input.machineId);
    const decision = decideCatalogFile({ f, existing, resolvedProjectId, machineId: input.machineId, tenantId: input.tenantId,
      driveId: input.driveId, timestamp: input.timestamp, receiptProtocol: true });
    if (decision.kind === "unchanged") { plan.receipts.set(index, catalogReceipt(existing)); continue; }
    let doc: any;
    if (decision.kind === "new") {
      doc = { ...withoutUndefined(decision.doc), _id: input.newId() };
      plan.newFiles++;
      plan.writes.push({ index, kind: "insert", doc, analysisRelevant: true });
    } else {
      doc = applyCatalogPatch(existing, decision.patch);
      if (decision.kind === "forced") plan.forcedObservations++; else plan.changedFiles++;
      plan.writes.push({ index, kind: "update", doc, expectedRevision: existing.observationRevision ?? 0, analysisRelevant: decision.kind === "changed" });
    }
    input.existingByPath.set(f.path, doc);
    plan.receipts.set(index, catalogReceipt(doc));
  }
  plan.dirtyDelta = plan.newFiles + plan.changedFiles;
  return plan;
}
