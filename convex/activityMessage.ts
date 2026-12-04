// Scan jobs do not enumerate their files when queued. An empty affected-file
// list is an operation input, never evidence that a scan found zero files.
export const SCAN_REQUEST_MESSAGE = "Scan requested. File count is not known when queued.";

export function queuedJobMessage(action: string, fileCount: number): string {
  return action === "scan" ? SCAN_REQUEST_MESSAGE : `Queued ${action} for ${fileCount} file(s).`;
}

/** Project only the old generated queue wording; retain stored history and
 * preserve terminal scan counts, file-operation counts and unrelated messages. */
export function activityMessage(event: { action?: unknown; entityType?: unknown; message: string }): string {
  return event.action === "job_approve" && event.entityType === "cleanupJob" &&
    /^Queued scan for \d+ file\(s\)\.$/.test(event.message)
    ? SCAN_REQUEST_MESSAGE : event.message;
}
