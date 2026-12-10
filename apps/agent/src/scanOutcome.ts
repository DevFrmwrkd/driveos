// Pure wording for a partial scan job. The backend shows this text in Activity,
// so it must explain the outcome without upload, backend or credential details.

export type UploadStopReason = "rate_limited" | "upload_error";

export interface PartialScanOutcome {
  fileCount: number;
  uploadedCount: number;
  fileErrorsCount: number;
  uploadStopped: boolean;
  uploadStopReason?: UploadStopReason;
  firstFileError?: string;
}

const FILE_ERROR_LIMIT = 300;
// Kept identical to the backend's counts-only wording (convex/activityFailure.ts).
const PARTIAL_SCAN_TAIL = "Analysis was skipped. Files that did not sync are retried on the next sync.";
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/g;
const groupedCount = (value: number) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const countOf = (value: number, noun: string) => `${groupedCount(value)} ${noun}${value === 1 ? "" : "s"}`;

/** One line naming a file that could not be read, at most 300 characters. */
export function boundedFileError(filePath: string, err: unknown): string {
  const raw = typeof (err as { message?: unknown } | null)?.message === "string" ? (err as { message: string }).message
    : typeof err === "string" ? err : "";
  const message = raw.slice(0, 4096).replace(controlCharacters, " ").trim() || "The file could not be read";
  const file = filePath.slice(0, 4096).replace(controlCharacters, " ").trim();
  // Node's fs errors usually name the path already; add it only when missing.
  const text = file && !message.includes(file) ? `${message} (${file})` : message;
  return text.slice(0, FILE_ERROR_LIMIT);
}

/** The job error for a partial scan. The first file error always comes last,
 * so a length cap downstream never removes the summary. */
export function partialScanError(scan: PartialScanOutcome): string {
  const causes: string[] = [];
  if (scan.fileErrorsCount > 0) causes.push(`${countOf(scan.fileErrorsCount, "file")} could not be read`);
  if (scan.uploadStopReason === "rate_limited") causes.push("the DriveOS backend rate limit stopped catalog uploads");
  else if (scan.uploadStopped || scan.uploadStopReason === "upload_error") causes.push("a catalog upload failed, so uploads stopped");
  if (!causes.length) causes.push("not every file was confirmed");
  const summary = `Partial scan: ${causes.join("; ")}. ${countOf(scan.fileCount, "file")} read, ${groupedCount(scan.uploadedCount)} uploaded. ${PARTIAL_SCAN_TAIL}`;
  return scan.firstFileError ? `${summary} First error: ${scan.firstFileError}` : summary;
}
