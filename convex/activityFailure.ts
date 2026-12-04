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

/** Capture the terminal event's reason while preserving the authorized inputs. */
export function makeActivityFailureSnapshot(jobValue: unknown, resultValue: unknown): ActivityFailureSnapshot | null {
  const job = object(jobValue), result = object(resultValue);
  const jobId = identifier(job?._id), machineId = identifier(job?.machineId);
  if (!jobId || !machineId) return null;
  const original = object(job?.result), driveId = identifier(original?.driveId);
  return { operation: operation(job?.action), reason: safeFailureReason(result?.error), jobId, machineId,
    ...(driveId ? { driveId } : {}) };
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
  if (snapshot && jobId && machineId && snapshot.jobId === jobId && snapshot.machineId === machineId &&
      (!reportedOperation || snapshot.operation === reportedOperation)) {
    const driveId = identifier(snapshot.driveId);
    return { operation: operation(snapshot.operation), reason: safeFailureReason(snapshot.reason), source: "snapshot",
      jobId, machineId, ...(driveId ? { driveId } : {}) };
  }
  const job = object(jobValue);
  // A newer retry's outcome must never explain a different historical event.
  if (job && jobId && machineId && job._id === jobId && job.machineId === machineId &&
      job.tenantId === event.tenantId && job.status === "failed" &&
      typeof event.createdAt === "number" && Number.isFinite(event.createdAt) && event.createdAt > 0 &&
      job.updatedAt === event.createdAt) {
    const result = object(job.result), driveId = identifier(result?.driveId);
    return { operation: operation(job.action), reason: safeFailureReason(result?.error), source: "job",
      jobId, machineId, ...(driveId ? { driveId } : {}) };
  }
  return { operation: operation(reportedOperation), reason: null, source: "unavailable",
    ...(jobId ? { jobId } : {}), ...(machineId ? { machineId } : {}) };
}
