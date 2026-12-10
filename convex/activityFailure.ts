/** Bounded, display-only failure metadata. Never serialize a job's whole result. */
export type ActivityFailureSnapshot = {
  operation: string;
  reason: string | null;
  jobId: string;
  machineId: string;
  driveId?: string;
};
export type ActivityFailure = {
  operation: string;
  reason: string | null;
  source: "snapshot" | "job" | "unavailable";
  jobId?: string;
  machineId?: string;
  driveId?: string;
};

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const identifier = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/.test(value) ? value : undefined;
const operation = (value: unknown): string =>
  typeof value === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(value) ? value : "unknown";

export function safeFailureReason(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  // Cap work before regex processing. Output is bounded independently below.
  let text = value.slice(0, 16_384).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  text = text
    .replace(/-----BEGIN(?: [A-Z]+)* PRIVATE KEY-----[\s\S]*?(?:-----END(?: [A-Z]+)* PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\b(Bearer|Basic|Convex)\s+[^\s"'<>]+/gi, "$1 [redacted]")
    .replace(/(\b(?:authorization|password|passwd|secret|client[_-]?secret|private[_-]?key|token|session[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?key|admin[_-]?key|claim[_-]?token|cookie)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, "$1[redacted]")
    // The input cap may cut a very long JWT before its third segment. Redact
    // the JWT-like prefix too, rather than leaking its first 2 KiB on output.
    .replace(/\beyJ[A-Za-z0-9_.-]+/g, "[redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, "[redacted]")
    .replace(/\b[a-f0-9]{64}\b/gi, "[redacted]")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/([?&][^\s=&#"'<>]{1,80}=)[^\s&#"'<>]*/g, "$1[redacted]");
  return text.trim().slice(0, 2000) || null;
}

// Agents up to 1.2.6 report a partial scan as failed with counts and no error.
// Counts come from the agent, so accept only bounded non-negative integers.
// apps/web/src/app/v2/live-model.ts keeps an identical copy (partialScanSummary).
const PARTIAL_SCAN_TAIL = "Analysis was skipped. Files that did not sync are retried on the next sync.";
const reportedCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : null;
const groupedCount = (value: number) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const countOf = (value: number, noun: string) => `${groupedCount(value)} ${noun}${value === 1 ? "" : "s"}`;

/** Explain a partial scan from its reported counts when the agent sent no error text. */
export function partialScanReason(action: unknown, resultValue: unknown): string | null {
  const result = object(resultValue);
  if (action !== "scan" || result?.partial !== true) return null;
  const errors = reportedCount(result.errorsCount), read = reportedCount(result.fileCount), uploaded = reportedCount(result.uploadedCount);
  const progress = read !== null && uploaded !== null ? ` ${countOf(read, "file")} read, ${groupedCount(uploaded)} uploaded.` : "";
  if (errors === null) return `Partial scan: the agent did not report why the scan was incomplete.${progress} ${PARTIAL_SCAN_TAIL}`;
  // A partial scan without errors can only mean catalog uploads stopped early.
  const cause = errors > 0 ? `the agent reported ${countOf(errors, "error")} while reading or uploading files.`
    : "catalog uploads stopped before the scan finished. No file errors were reported.";
  return `Partial scan: ${cause}${progress} ${PARTIAL_SCAN_TAIL}`;
}

/** Capture the terminal event's reason while preserving the authorized inputs. */
export function makeActivityFailureSnapshot(jobValue: unknown, resultValue: unknown): ActivityFailureSnapshot | null {
  const job = object(jobValue), result = object(resultValue);
  const jobId = identifier(job?._id), machineId = identifier(job?.machineId);
  if (!jobId || !machineId) return null;
  const original = object(job?.result), driveId = identifier(original?.driveId);
  return { operation: operation(job?.action), reason: safeFailureReason(result?.error) ?? partialScanReason(job?.action, result),
    jobId, machineId, ...(driveId ? { driveId } : {}) };
}

export function isJobFailureEvent(value: unknown): boolean {
  const event = object(value);
  return event?.action === "job_failed" && event.entityType === "cleanupJob";
}

/** Only the server-owned top-level field is a snapshot; public metadata is not. */
export function activityFailureForEvent(eventValue: unknown, jobValue?: unknown): ActivityFailure | undefined {
  const event = object(eventValue);
  if (!event || !isJobFailureEvent(event)) return undefined;
  const jobId = identifier(event.entityId), machineId = identifier(event.machineId);
  const snapshot = object(event.failure);
  const reportedOperation = typeof event.message === "string" ? /^Agent ([a-z][a-z0-9_]{0,79}) job failed\.$/.exec(event.message)?.[1] : undefined;
  // Snapshots of partial scans saved before partialScanReason existed have no
  // reason. Only those fall through to the exact job; other snapshots stand.
  let scanSnapshotDriveId: string | undefined, scanSnapshotWithoutReason = false;
  if (snapshot && jobId && machineId && snapshot.jobId === jobId && snapshot.machineId === machineId &&
      (!reportedOperation || snapshot.operation === reportedOperation)) {
    const driveId = identifier(snapshot.driveId), reason = safeFailureReason(snapshot.reason);
    if (reason !== null || operation(snapshot.operation) !== "scan")
      return { operation: operation(snapshot.operation), reason, source: "snapshot", jobId, machineId, ...(driveId ? { driveId } : {}) };
    scanSnapshotWithoutReason = true; scanSnapshotDriveId = driveId;
  }
  const job = object(jobValue);
  // A newer retry's outcome must never explain a different historical event.
  if (job && jobId && machineId && job._id === jobId && job.machineId === machineId &&
      job.tenantId === event.tenantId && job.status === "failed" &&
      typeof event.createdAt === "number" && Number.isFinite(event.createdAt) && event.createdAt > 0 &&
      job.updatedAt === event.createdAt && (!scanSnapshotWithoutReason || operation(job.action) === "scan")) {
    const result = object(job.result), driveId = identifier(result?.driveId);
    return { operation: operation(job.action), reason: safeFailureReason(result?.error) ?? partialScanReason(job.action, result),
      source: "job", jobId, machineId, ...(driveId ? { driveId } : {}) };
  }
  if (scanSnapshotWithoutReason) return { operation: "scan", reason: null, source: "unavailable", jobId, machineId,
    ...(scanSnapshotDriveId ? { driveId: scanSnapshotDriveId } : {}) };
  return { operation: operation(reportedOperation), reason: null, source: "unavailable",
    ...(jobId ? { jobId } : {}), ...(machineId ? { machineId } : {}) };
}
