import { ConvexError } from "convex/values";
import { classifyFile } from "../packages/shared/src/index";
import { queuedJobMessage } from "./activityMessage";
import { tenantFilesMode } from "./filesBackend";

export const PROTECTED_CLASSES = new Set(["RAW", "EXPORT_FINAL", "PROJECT_FILE", "ADMIN", "ARCHIVE_MANIFEST"]);
export const CLEANUP_RECOMMENDATION_TYPES = new Set(["delete_cache", "delete_proxies", "remove_duplicate"]);
export const MAX_JOB_FILES = 4000;

export function protectedFile(file: any) {
  return file.isRaw || file.isFinal || file.isProjectFile || file.riskLevel === "red" ||
    PROTECTED_CLASSES.has(file.classification) || PROTECTED_CLASSES.has(classifyFile(file.path, file.name));
}

export async function fileMachine(ctx: any, file: any, tenantId: string): Promise<string> {
  let machineId = file.machineId;
  if (!machineId && file.driveId) {
    const driveId = ctx.db.normalizeId("drives", file.driveId);
    const drive = driveId ? await ctx.db.get(driveId) : null;
    if (drive?.tenantId === tenantId) machineId = drive.machineId;
  }
  if (machineId) {
    const id = ctx.db.normalizeId("machines", machineId);
    const machine = id ? await ctx.db.get(id) : null;
    if (machine?.tenantId === tenantId) return String(machine._id);
  }
  throw new ConvexError("This file has no linked machine. Reconnect and scan its drive before requesting a file operation.");
}

export async function quarantineMachine(ctx: any, item: any, tenantId: string) {
  if (item.machineId) return item.machineId as string;
  // A workspace on Turso no longer keeps current file rows in Convex; the
  // switch requires every active item to name its machine (check 6).
  if (await tenantFilesMode(ctx, tenantId) === "turso") throw new ConvexError("The original file's machine is no longer available.");
  const fileId = ctx.db.normalizeId("files", item.fileId);
  const file = fileId ? await ctx.db.get(fileId) : null;
  if (!file || file.tenantId !== tenantId) throw new ConvexError("The original file's machine is no longer available.");
  return fileMachine(ctx, file, tenantId);
}

export async function insertApprovedJob(ctx: any, input: {
  tenantId: string; machineId: string; requestedBy: string; approvedBy?: string; action: string;
  scanBatchId?: string; scanBatchSize?: number;
  fileIds?: string[]; bytes?: number; result?: any; recommendationId?: string;
  rollbackUntil?: number; purgeAfter?: boolean;
}) {
  if ((input.fileIds?.length ?? 0) > MAX_JOB_FILES ||
      (input.action === "purge" && (input.result?.purgeItems?.length ?? 0) > MAX_JOB_FILES)) {
    throw new ConvexError("Split file operations into jobs of at most 4,000 files.");
  }
  const now = Date.now();
  const jobId = await ctx.db.insert("cleanupJobs", {
    tenantId: input.tenantId, machineId: input.machineId, requestedBy: input.requestedBy,
    ...(input.action === "scan" && input.scanBatchId ? { scanBatchId: input.scanBatchId, scanBatchSize: input.scanBatchSize } : {}),
    approvedBy: input.approvedBy ?? input.requestedBy, action: input.action, status: "approved",
    leaseRequired: true,
    affectedFileIds: input.fileIds ?? [], affectedBytes: input.bytes ?? 0,
    result: input.result, recommendationId: input.recommendationId,
    rollbackUntil: input.rollbackUntil, purgeAfter: input.purgeAfter,
    createdAt: now, updatedAt: now,
  });
  await ctx.db.insert("auditLogs", {
    tenantId: input.tenantId, machineId: input.machineId, actorId: input.requestedBy,
    action: "job_approve", entityType: "cleanupJob", entityId: jobId,
    message: queuedJobMessage(input.action, input.fileIds?.length ?? 0), createdAt: now,
  });
  return jobId;
}
