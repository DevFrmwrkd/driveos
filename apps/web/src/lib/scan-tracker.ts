/** Pure adapter for tenant-scoped scan request metadata. Never reads files or
 * infers progress percentages from a scan session's initialized counters. */
export type TrackerJob = {
  _id: string;
  tenantId?: string;
  action?: string;
  status?: string;
  machineId?: string;
  createdAt?: number;
  updatedAt?: number;
  completedAt?: number;
  leaseExpiresAt?: number;
  leaseRequired?: boolean;
  attempts?: number;
  scanBatchId?: string;
  scanBatchSize?: number;
  result?: {
    analyzeAfterScan?: boolean;
    driveId?: string;
    sessionId?: string;
    scanSessionId?: string;
    error?: string;
    partial?: boolean;
    errorsCount?: number;
    [key: string]: unknown;
  };
};
export type TrackerScan = {
  _id: string;
  tenantId?: string;
  machineId: string;
  driveId?: string;
  startedAt: number;
  completedAt?: number;
  status: string;
  filesScanned?: number;
  errorsCount?: number;
  agentVersion?: string;
  analysisRequested?: boolean;
};
export type TrackerDrive = { _id: string; tenantId?: string; label?: string; machineId?: string };
export type TrackerAgent = {
  _id: string;
  tenantId?: string;
  name?: string;
  agentVersion?: string;
  platform?: string;
  status?: string;
  lastSeenAt?: number;
};
export type TrackerAnalysis = {
  status: "idle" | "queued" | "running" | "completed" | "failed" | "stale";
  catalogCurrent: boolean;
  lastRunAt: number | null;
  completedAt: number | null;
  validatedAt?: number | null;
  error: string | null;
  maxFiles?: number;
};
export type TrackerStatus = "loading" | "idle" | "waiting" | "scanning" | "analyzing" | "needs-attention" | "ready";
export type TrackerDriveStatus = "waiting" | "scanning" | "completed" | "partial" | "failed" | "cancelled" | "unconfirmed";
export type TrackerStage = {
  id: "queued" | "scanning" | "analysis" | "results";
  label: string;
  status: "done" | "active" | "waiting" | "blocked";
  detail: string;
};
export type TrackerDriveProgress = {
  jobId: string | null;
  source: "web" | "desktop" | "agent-report";
  driveId: string | null;
  driveName: string;
  machineId: string | null;
  machineName: string;
  agentVersion: string | null;
  platform: string | null;
  agentLastSeenAt: number | null;
  agentSeenRecently: boolean;
  updateRequired: boolean;
  status: TrackerDriveStatus;
  label: string;
  detail: string;
  requestedAt: number | null;
  updatedAt: number | null;
  startedAt: number | null;
  completedAt: number | null;
  sessionId: string | null;
  filesScanned: number | null;
  errorsCount: number | null;
  scanCompleted: boolean;
  recovered: boolean;
  analysisRequested: boolean;
  evidence: "lease" | "receipt" | "none";
};
export type TrackerAttempt = {
  id: string;
  batchId: string | null;
  source: "web" | "desktop";
  grouping: "batch" | "legacy" | "desktop";
  createdAt: number | null;
  status: TrackerStatus;
  title: string;
  detail: string;
  rows: TrackerDriveProgress[];
  totalDrives: number;
  completedDrives: number;
  expectedDrives: number | null;
  completeWindow: boolean;
  verifiedAt: number | null;
  recovered: boolean;
  stages: TrackerStage[];
};
export type ScanTrackerModel = {
  status: TrackerStatus;
  title: string;
  detail: string;
  current: TrackerAttempt | null;
  history: TrackerAttempt[];
  otherOpenRequests: TrackerDriveProgress[];
  otherAttentionRequests: TrackerDriveProgress[];
  agentReports: TrackerDriveProgress[];
  stages: TrackerStage[];
  completedDrives: number;
  totalDrives: number;
  analysisCurrent: boolean;
  verifiedAt: number | null;
  analysis: TrackerAnalysis | undefined;
  windows: { jobsLimited: boolean; scansLimited: boolean };
};
export type ScanTrackerInput = {
  tenantId: string | null | undefined;
  now: number;
  jobs: readonly TrackerJob[];
  scans: readonly TrackerScan[];
  drives: readonly TrackerDrive[];
  agents: readonly TrackerAgent[];
  analysis?: TrackerAnalysis;
  loading?: boolean;
  windows?: { jobsLimited?: boolean; scansLimited?: boolean };
};

const MAX_DATE = 8.64e15;
const AGENT_REPORT_WINDOW = 5 * 60_000;
const JOB_REPORT_WINDOW = 120_000;
const OPEN = new Set(["approved", "queued", "running"]);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const count = (value: unknown): value is number => finite(value) && Number.isInteger(value) && value >= 0;
const timestamp = (value: unknown, now: number): number | null =>
  finite(value) && value > 0 && value <= MAX_DATE && value <= now ? value : null;
/** Apply the same bounded, display-only redaction used by Activity. Never
 * expose a raw transport/agent error through a tracker row or request error. */
export function safeTrackerFailureReason(value: unknown, fallback = "The request could not finish. Check Activity and try again."): string {
  if (typeof value !== "string" || !value.trim()) return fallback;
  return value.slice(0, 16_384)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/-----BEGIN(?: [A-Z]+)* PRIVATE KEY-----[\s\S]*?(?:-----END(?: [A-Z]+)* PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\b(Bearer|Basic|Convex)\s+[^\s"'<>]+/gi, "$1 [redacted]")
    .replace(/(\b(?:authorization|password|passwd|secret|client[_-]?secret|private[_-]?key|token|session[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?key|admin[_-]?key|claim[_-]?token|cookie)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, "$1[redacted]")
    .replace(/\beyJ[A-Za-z0-9_.-]+/g, "[redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, "[redacted]")
    .replace(/\b[a-f0-9]{64}\b/gi, "[redacted]")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/([?&][^\s=&#"'<>]{1,80}=)[^\s&#"'<>]*/g, "$1[redacted]")
    .trim().slice(0, 2000) || fallback;
}
const message = safeTrackerFailureReason;
const identity = (machineId: string | null | undefined, driveId: string | null | undefined) =>
  machineId && driveId ? JSON.stringify([machineId, driveId]) : null;

function needsUpdate(version: string | null): boolean {
  const match = version?.match(/^v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/);
  if (!match) return false;
  const actual = match.slice(1, 4).map(Number), minimum = [1, 2, 5];
  for (let index = 0; index < 3; index++) {
    if (actual[index] !== minimum[index]) return actual[index] < minimum[index];
  }
  return Boolean(match[4]);
}

function analysisValidation(analysis: TrackerAnalysis | undefined, now: number): number | null {
  if (analysis?.status !== "completed" || analysis.catalogCurrent !== true) return null;
  // The worker start is not a successful validation. Older backends can use
  // their completion receipt; newer unchanged scans report validatedAt.
  return timestamp(analysis.validatedAt ?? analysis.completedAt, now);
}

function stagesFor(status: TrackerStatus, done: number, total: number, allScanned: boolean, fresh: boolean): TrackerStage[] {
  const blocked = status === "needs-attention";
  return [
    { id: "queued", label: "Request queued", status: total ? "done" : "waiting", detail: total ? `${total} drive request${total === 1 ? "" : "s"}` : "No request yet" },
    { id: "scanning", label: "Scan files", status: allScanned ? "done" : blocked ? "blocked" : status === "scanning" ? "active" : "waiting", detail: `${done} of ${total} drives finished` },
    { id: "analysis", label: "Analyze catalog", status: fresh && allScanned ? "done" : allScanned && blocked ? "blocked" : status === "analyzing" ? "active" : "waiting", detail: fresh && allScanned ? "Analysis complete" : status === "analyzing" ? "Analysis queued or running" : "Waiting for verified analysis" },
    { id: "results", label: "Results ready", status: status === "ready" ? "done" : "waiting", detail: status === "ready" ? "Verified current" : "Not verified for this attempt" },
  ];
}

type Environment = {
  now: number;
  drives: Map<string, TrackerDrive>;
  agents: Map<string, TrackerAgent>;
  scans: Map<string, TrackerScan>;
  scanRows: TrackerScan[];
  analysis: TrackerAnalysis | undefined;
  validatedAt: number | null;
  jobsLimited: boolean;
};

function initialRow(machineId: string | undefined, driveId: string | undefined, env: Environment): TrackerDriveProgress {
  const drive = driveId ? env.drives.get(driveId) : undefined;
  const agent = machineId ? env.agents.get(machineId) : undefined;
  const lastSeen = timestamp(agent?.lastSeenAt, env.now);
  const version = agent?.agentVersion?.trim() || null;
  return {
    jobId: null, source: "agent-report", driveId: driveId || null,
    driveName: drive?.label?.trim() || "Removed or unknown drive",
    machineId: machineId || null, machineName: agent?.name?.trim() || "Unknown agent",
    agentVersion: version, platform: agent?.platform || null,
    agentLastSeenAt: lastSeen,
    agentSeenRecently: lastSeen !== null && env.now - lastSeen <= AGENT_REPORT_WINDOW && agent?.status !== "offline" && agent?.platform !== "pending",
    updateRequired: needsUpdate(version),
    status: "unconfirmed", label: "Completion not confirmed", detail: "No successful scan completion is available for this request.",
    requestedAt: null, updatedAt: null, startedAt: null, completedAt: null,
    sessionId: null, filesScanned: null, errorsCount: null,
    scanCompleted: false, recovered: false, analysisRequested: false, evidence: "none",
  };
}

function owned(machineId: string | undefined, driveId: string | undefined, env: Environment): boolean {
  return Boolean(machineId && driveId && env.drives.get(driveId)?.machineId === machineId);
}

function applyReceipt(row: TrackerDriveProgress, scan: TrackerScan, env: Environment): boolean {
  const start = timestamp(scan.startedAt, env.now), completed = timestamp(scan.completedAt, env.now);
  if (!start || scan.machineId !== row.machineId || scan.driveId !== row.driveId ||
      (row.requestedAt !== null && start < row.requestedAt)) return false;
  row.sessionId = scan._id;
  row.startedAt = start;
  row.analysisRequested = scan.analysisRequested === true;
  row.evidence = "receipt";
  if (scan.status === "running") {
    row.updatedAt = start;
    row.detail = "A scan session started, but its completion has not been reported. This record does not confirm that scanning is still active.";
    return true;
  }
  if (!completed || completed < start || !count(scan.errorsCount)) return false;
  row.completedAt = completed;
  row.updatedAt = completed;
  row.errorsCount = scan.errorsCount;
  row.filesScanned = count(scan.filesScanned) ? scan.filesScanned : null;
  if (scan.status === "completed" && scan.errorsCount === 0) {
    row.status = "completed"; row.label = "Scanned"; row.scanCompleted = true;
    row.detail = "Scan completion reported with no scan errors. Analysis is verified separately.";
  } else if (scan.status === "partial" || (scan.status === "completed" && scan.errorsCount > 0)) {
    row.status = "partial"; row.label = "Partial scan";
    row.detail = "The agent reported scan errors. A partial scan cannot verify this attempt as successful.";
  } else if (scan.status === "failed") {
    row.status = "failed"; row.label = "Scan failed"; row.detail = "The agent reported that this scan failed.";
  } else return false;
  return true;
}

function rowForJob(job: TrackerJob, env: Environment): TrackerDriveProgress {
  const row = initialRow(job.machineId, job.result?.driveId, env);
  row.jobId = job._id; row.source = "web";
  row.requestedAt = timestamp(job.createdAt, env.now);
  row.updatedAt = timestamp(job.updatedAt, env.now);
  if (!row.requestedAt) {
    row.detail = "This request has an invalid or missing request time. Its ordering and completion cannot be verified.";
    return row;
  }
  if (!owned(job.machineId, job.result?.driveId, env)) {
    row.detail = "The tracked drive is missing or no longer belongs to this machine. Review this request before retrying.";
    return row;
  }
  const ids = [job.result?.sessionId, job.result?.scanSessionId].filter((id): id is string => typeof id === "string" && Boolean(id));
  const linkedId = ids[0];
  const conflictingIds = ids.some(id => id !== linkedId);
  const receipt = linkedId && !conflictingIds ? env.scans.get(linkedId) : undefined;
  const hasReceipt = receipt ? applyReceipt(row, receipt, env) : false;
  if (conflictingIds || (linkedId && !hasReceipt)) {
    row.status = "unconfirmed"; row.label = "Completion not confirmed"; row.scanCompleted = false;
    row.detail = "The scan completion receipt is missing or does not match this request's machine, drive, and time.";
    return row;
  }
  if (job.status === "failed") {
    row.status = row.status === "partial" || job.result?.partial === true ||
      (finite(job.result?.errorsCount) && job.result.errorsCount > 0) ? "partial" : "failed";
    if (row.status === "partial") row.scanCompleted = false;
    row.updatedAt = timestamp(job.completedAt ?? job.updatedAt, env.now);
    row.label = row.scanCompleted ? "Scan finished; follow-up failed" : row.status === "partial" ? "Partial scan" : "Request failed";
    row.detail = message(job.result?.error, row.scanCompleted ? "The file scan finished, but the scan request failed afterward. Check analysis and the agent report." : "The agent reported that this scan request failed.");
    // A failed analysis handoff must not force another disk scan after an
    // explicit manual retry has verified this exact completed scan. Keep the
    // original request error; never substitute an unrelated background scan.
    if (row.scanCompleted && row.completedAt !== null && row.updatedAt !== null &&
        row.updatedAt >= row.completedAt && env.validatedAt !== null && env.validatedAt >= row.updatedAt) {
      row.status = "completed"; row.label = "Request error recovered"; row.recovered = true;
      row.detail = `Original request error: ${row.detail} A later current analysis verified this completed scan.`;
    }
    return row;
  }
  if (job.status === "cancelled") {
    row.status = "cancelled"; row.label = "Cancelled"; row.detail = "This request was cancelled. It does not establish a successful scan.";
    return row;
  }
  if (job.status === "completed") {
    const jobCompletedAt = timestamp(job.completedAt ?? job.updatedAt, env.now);
    if (!jobCompletedAt || jobCompletedAt < row.requestedAt ||
        (row.completedAt !== null && jobCompletedAt < row.completedAt)) {
      row.status = "unconfirmed"; row.label = "Completion not confirmed"; row.scanCompleted = false;
      row.detail = "The job completion time is missing or precedes its matching scan receipt. This attempt cannot be verified.";
      return row;
    }
    row.updatedAt = jobCompletedAt;
    if (!hasReceipt || row.status !== "completed" || job.result?.partial === true ||
        (finite(job.result?.errorsCount) && job.result.errorsCount > 0)) {
      if (hasReceipt && (row.status === "partial" || job.result?.partial === true || (finite(job.result?.errorsCount) && job.result.errorsCount > 0))) {
        row.status = "partial"; row.label = "Partial scan"; row.scanCompleted = false;
        row.detail = "The completion report includes scan errors. This attempt is not verified as successful.";
      } else {
        row.status = "unconfirmed"; row.label = "Completion not confirmed"; row.scanCompleted = false;
        row.detail = "The job was marked completed, but a matching clean scan completion receipt is not available in this history window.";
      }
    }
    return row;
  }
  // A job lease confirms execution of this request, not its file count. The
  // current agent does not link a receipt until it reports a terminal result.
  const liveLease = job.status === "running" && job.leaseRequired === true &&
    count(job.attempts) && job.attempts > 0 && finite(job.leaseExpiresAt) && job.leaseExpiresAt > env.now &&
    row.updatedAt !== null && env.now - row.updatedAt <= JOB_REPORT_WINDOW;
  if (liveLease) {
    row.status = "scanning"; row.label = "Scan request running"; row.evidence = "lease";
    row.scanCompleted = false; row.filesScanned = null;
    row.detail = "The owning agent has a current scan-job lease. File totals are reported when the scan finishes.";
  } else if (job.status === "approved" || job.status === "queued") {
    row.status = "waiting"; row.label = "Waiting"; row.scanCompleted = false; row.filesScanned = null;
    row.detail = row.agentSeenRecently ? "Waiting for the owning agent to become available and check its queue." : "Waiting for the owning agent to reconnect and check its queue.";
  } else {
    row.status = "unconfirmed"; row.label = "Completion not confirmed"; row.scanCompleted = false;
    row.detail = job.status === "running" ? "The request has no current lease or recent job heartbeat. Execution is not confirmed." : "This request has no recognized execution or completion status.";
  }
  return row;
}

function receiptIsClean(scan: TrackerScan, env: Environment): boolean {
  const start = timestamp(scan.startedAt, env.now), end = timestamp(scan.completedAt, env.now);
  return owned(scan.machineId, scan.driveId, env) && Boolean(start && end && end >= start) && scan.status === "completed" && scan.errorsCount === 0;
}

function recoveredSince(row: TrackerDriveProgress, env: Environment): boolean {
  const failedAt = row.updatedAt;
  if (!failedAt || !row.requestedAt || failedAt < row.requestedAt || !env.validatedAt || !["failed", "partial"].includes(row.status)) return false;
  const later = env.scanRows.filter(scan => scan.machineId === row.machineId && scan.driveId === row.driveId &&
    timestamp(scan.startedAt, env.now) !== null && scan.startedAt > failedAt);
  const newest = Math.max(...later.map(scan => scan.startedAt));
  const latest = later.filter(scan => scan.startedAt === newest);
  return latest.length > 0 && latest.every(scan => receiptIsClean(scan, env) && env.validatedAt! >= scan.completedAt!);
}

function attemptForRows(options: {
  id: string; batchId: string | null; source: "web" | "desktop"; grouping: TrackerAttempt["grouping"];
  createdAt: number | null; rows: TrackerDriveProgress[]; expectedDrives: number | null; completeWindow: boolean;
}, env: Environment): TrackerAttempt {
  const rows = options.rows;
  const completedDrives = rows.filter(row => row.scanCompleted).length;
  const allScanned = options.completeWindow && rows.length > 0 && rows.every(row =>
    row.scanCompleted && (row.status === "completed" || row.status === "failed"));
  const latestCompletion = Math.max(...rows.map(row => row.completedAt || 0));
  const fresh = Boolean(allScanned && rows.every(row => row.status === "completed") && env.validatedAt && env.validatedAt >= latestCompletion);
  const analysisPending = allScanned && ["queued", "running"].includes(env.analysis?.status || "");
  const blockingRow = rows.find(row => ["failed", "partial", "cancelled", "unconfirmed"].includes(row.status) &&
    !(row.status === "failed" && row.scanCompleted && analysisPending));
  let status: TrackerStatus, title: string, detail: string;
  if (!options.completeWindow) {
    status = "needs-attention"; title = "This attempt could not be fully verified";
    detail = options.source === "desktop" ? "Multiple scan receipts share this desktop scan's start time. The latest attempt cannot be identified reliably."
      : "This attempt's full request list cannot be verified. Records may be missing, duplicated, or outside the recent history window.";
  } else if (blockingRow) {
    status = "needs-attention";
    title = rows.some(row => row.updateRequired) ? "Update the agent and check this attempt" : "This scan attempt needs attention";
    detail = blockingRow.detail;
  } else if (rows.some(row => row.status === "scanning")) {
    status = "scanning"; title = "Scanning files";
    detail = "The owning agent is executing a scan request. Keep the agent and drives available; analysis follows successful scans.";
  } else if (rows.some(row => row.status === "waiting")) {
    status = "waiting"; title = "Waiting for the owning agents";
    detail = "These scan requests are queued. There is no need to click Scan & Analyze again while they wait.";
  } else if (allScanned && fresh) {
    status = "ready"; title = "Scan & Analyze succeeded";
    detail = options.grouping === "legacy" ? "The visible scan requests finished and analysis is verified current. This older attempt is grouped by its request time." : "This attempt's scans finished and analysis is verified current. Review Duplicate Center and Cleanup for the results.";
  } else if (allScanned && ["queued", "running"].includes(env.analysis?.status || "")) {
    status = "analyzing"; title = env.analysis?.status === "queued" ? "Analysis queued" : "Analysis running";
    detail = "The file scans finished. DriveOS is finding duplicate files and cleanup candidates automatically.";
  } else if (allScanned && ["failed", "stale", "completed"].includes(env.analysis?.status || "")) {
    status = "needs-attention"; title = env.analysis?.status === "failed" ? "Analysis failed" : "Analysis needs updating";
    detail = env.analysis?.error || "A current successful analysis after these scans has not been verified. Outdated results stay hidden.";
  } else {
    status = "waiting"; title = "Waiting for analysis";
    detail = rows.some(row => row.updateRequired) ? "The scans finished, but this older agent did not confirm an analysis request. Update to 1.2.5 before the next Scan & Analyze." : "The scans finished, but no current analysis request or successful validation has been reported yet.";
  }
  return { ...options, status, title, detail, totalDrives: options.expectedDrives ?? rows.length,
    completedDrives, verifiedAt: fresh ? env.validatedAt : null, recovered: false,
    stages: stagesFor(status, completedDrives, options.expectedDrives ?? rows.length, allScanned, fresh) };
}

export function makeScanTracker(input: ScanTrackerInput): ScanTrackerModel {
  const now = finite(input.now) && input.now > 0 && input.now <= MAX_DATE ? input.now : 1;
  const windows = { jobsLimited: input.windows?.jobsLimited ?? input.jobs.length >= 200,
    scansLimited: input.windows?.scansLimited ?? input.scans.length >= 50 };
  const base: ScanTrackerModel = { status: input.loading ? "loading" : "idle", title: input.loading ? "Loading scan progress…" : "No scan requests yet",
    detail: "Start Scan & Analyze to track a new request. Desktop reports appear separately below.", current: null, history: [],
    otherOpenRequests: [], otherAttentionRequests: [], agentReports: [], stages: stagesFor("idle", 0, 0, false, false),
    completedDrives: 0, totalDrives: 0, analysisCurrent: false, verifiedAt: null, analysis: undefined, windows };
  if (input.loading || !input.tenantId) return base;
  const tenantId = input.tenantId;
  const scope = <T extends { tenantId?: string }>(rows: readonly T[]) => rows.filter(row => row.tenantId === tenantId);
  const scans = scope(input.scans);
  const analysis = input.analysis ? { ...input.analysis,
    error: input.analysis.error ? safeTrackerFailureReason(input.analysis.error) : null } : undefined;
  const env: Environment = { now, drives: new Map(scope(input.drives).map(row => [row._id, row])),
    agents: new Map(scope(input.agents).map(row => [row._id, row])), scans: new Map(scans.map(row => [row._id, row])),
    scanRows: scans, analysis, validatedAt: analysisValidation(analysis, now), jobsLimited: windows.jobsLimited };
  base.analysis = analysis;
  base.analysisCurrent = env.validatedAt !== null;
  base.verifiedAt = env.validatedAt;
  const jobs = scope(input.jobs).filter(job => job.action === "scan" && job.result?.analyzeAfterScan === true);
  const groups = new Map<string, TrackerJob[]>();
  for (const job of jobs) {
    const at = timestamp(job.createdAt, now);
    const batchId = job.scanBatchId?.trim();
    const key = batchId ? "batch:" + batchId : at === null ? "unknown:" + job._id : "legacy:" + at;
    const group = groups.get(key) || []; group.push(job); groups.set(key, group);
  }
  const attempts: TrackerAttempt[] = [];
  for (const [key, group] of groups) {
    const explicitBatch = key.startsWith("batch:");
    const sizes = group.map(job => job.scanBatchSize);
    const declaredSize = explicitBatch && sizes.every(size => count(size) && size > 0 && size === sizes[0]) ? sizes[0]! : null;
    const timestamps = group.map(job => timestamp(job.createdAt, now));
    const validTimes = timestamps.every(at => at !== null);
    const ownerKeys = group.map(job => identity(job.machineId, job.result?.driveId));
    const distinctMembers = new Set(group.map(job => job._id)).size === group.length &&
      ownerKeys.every(key => key !== null) && new Set(ownerKeys).size === group.length;
    attempts.push(attemptForRows({ id: key, batchId: explicitBatch ? group[0].scanBatchId!.trim() : null,
      source: "web", grouping: explicitBatch ? "batch" : "legacy", createdAt: validTimes ? Math.min(...timestamps as number[]) : null,
      rows: group.map(job => rowForJob(job, env)), expectedDrives: declaredSize,
      completeWindow: validTimes && distinctMembers && (explicitBatch ? declaredSize === group.length : !windows.jobsLimited) }, env));
  }
  const linkedIds = new Set(jobs.flatMap(job => [job.result?.sessionId, job.result?.scanSessionId].filter((id): id is string => typeof id === "string" && Boolean(id))));
  const latestReports = new Map<string, TrackerScan>();
  for (const scan of scans) {
    if (!owned(scan.machineId, scan.driveId, env) || !timestamp(scan.startedAt, now)) continue;
    const key = identity(scan.machineId, scan.driveId)!;
    const previous = latestReports.get(key);
    // A tied newest receipt cannot establish which attempt is authoritative.
    if (!previous || scan.startedAt > previous.startedAt ||
        (scan.startedAt === previous.startedAt && scan._id < previous._id)) latestReports.set(key, scan);
    if (scan.analysisRequested === true && !linkedIds.has(scan._id) && receiptIsClean(scan, env)) {
      const row = initialRow(scan.machineId, scan.driveId, env); row.source = "desktop";
      applyReceipt(row, scan, env); row.requestedAt = scan.startedAt;
      const tied = scans.some(other => other._id !== scan._id && other.machineId === scan.machineId &&
        other.driveId === scan.driveId && other.startedAt === scan.startedAt);
      attempts.push(attemptForRows({ id: "desktop:" + scan._id, batchId: null, source: "desktop", grouping: "desktop",
        createdAt: scan.startedAt, rows: [row], expectedDrives: 1, completeWindow: !tied }, env));
    }
  }
  base.agentReports = [...latestReports.values()].sort((a, b) => b.startedAt - a.startedAt).map(scan => {
    const row = initialRow(scan.machineId, scan.driveId, env); applyReceipt(row, scan, env);
    const tied = scans.some(other => other._id !== scan._id && other.machineId === scan.machineId && other.driveId === scan.driveId && other.startedAt === scan.startedAt);
    if (tied) { row.status = "unconfirmed"; row.label = "Completion not confirmed"; row.scanCompleted = false; row.filesScanned = null; row.detail = "Multiple scan receipts share this start time. The latest attempt cannot be identified reliably."; }
    return row;
  });
  attempts.sort((a, b) => a.createdAt === null ? b.createdAt === null ? a.id.localeCompare(b.id) : -1 : b.createdAt === null ? 1 : b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const current = attempts[0] || null;
  base.current = current;
  base.history = attempts.slice(1).map(attempt => {
    const rows = attempt.rows.map(row => ({ ...row, recovered: row.recovered || recoveredSince(row, env) }));
    return { ...attempt, rows, recovered: rows.length > 0 && rows.every(row => row.status === "completed" || row.recovered) && rows.some(row => row.recovered) };
  });
  const currentJobIds = new Set(current?.rows.map(row => row.jobId).filter(Boolean));
  const allWebRows = jobs.map(job => rowForJob(job, env));
  base.otherOpenRequests = allWebRows.filter(row => !currentJobIds.has(row.jobId) && OPEN.has(jobs.find(job => job._id === row.jobId)?.status || ""));
  const latestWeb = new Map<string, TrackerDriveProgress[]>();
  for (const row of allWebRows) {
    const key = identity(row.machineId, row.driveId) || "unknown:" + row.jobId;
    const prior = latestWeb.get(key);
    if (!prior || (row.requestedAt ?? Infinity) > (prior[0].requestedAt ?? Infinity)) latestWeb.set(key, [row]);
    else if (row.requestedAt === prior[0].requestedAt) prior.push(row);
  }
  base.otherAttentionRequests = [...latestWeb.values()].flat().filter(row => !currentJobIds.has(row.jobId) &&
    ["failed", "partial", "unconfirmed"].includes(row.status) && !recoveredSince(row, env) &&
    !base.otherOpenRequests.some(open => open.jobId === row.jobId));
  if (!current) {
    base.detail = env.analysis?.status === "failed" ? env.analysis.error || "The latest catalog analysis failed. Check the analysis details before retrying."
      : env.analysis?.status === "stale" || (env.analysis?.status === "completed" && !base.analysisCurrent) ? "The catalog has changed since analysis. Current cleanup results are not verified."
        : base.analysisCurrent ? "The latest catalog analysis is current. No explicit scan request is available in this history window."
          : "Start Scan & Analyze to track a new request. Desktop and background scan reports appear separately below.";
    if (env.analysis?.status === "failed" || env.analysis?.status === "stale") { base.status = "needs-attention"; base.title = "Analysis needs attention"; }
    return base;
  }
  base.status = current.status; base.title = current.title; base.detail = current.detail;
  base.stages = current.stages; base.completedDrives = current.completedDrives; base.totalDrives = current.totalDrives;
  if (current.status === "ready" && base.otherAttentionRequests.length) {
    base.status = "needs-attention"; base.title = "Other scan requests still need attention";
    base.detail = `This attempt finished, but ${base.otherAttentionRequests.length} other drive request(s) have no verified recovery. Review them below.`;
  } else if (current.status === "ready" && base.otherOpenRequests.length) {
    base.status = "waiting"; base.title = "Earlier scan requests are still open";
    base.detail = `This attempt finished, but ${base.otherOpenRequests.length} earlier request(s) are still waiting or have unconfirmed execution.`;
  }
  return base;
}
