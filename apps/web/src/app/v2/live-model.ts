import type {
  Agent,
  Drive,
  ActivityEvent,
  QueueRequest,
  AnalysisSnapshot,
} from "../dashboard-draft/draft-data";

type ScopedRow = { _id: string; tenantId?: string; _creationTime?: number };
export type RawContext = {
  tenant: { id: string; name?: string } | null;
  member: { id?: string; name?: string; email?: string; role?: string };
};
export type RawDrive = ScopedRow & {
  label: string;
  tier?: string;
  machineId?: string;
  mountPath: string;
  usedBytes: number;
  capacityBytes: number;
  freeBytes: number;
};
export type RawAgent = ScopedRow & {
  name: string;
  agentVersion: string;
  platform: string;
  lastSeenAt: number;
  status?: string;
};
export type RawScan = ScopedRow & {
  machineId: string;
  driveId?: string;
  rootPath: string;
  startedAt: number;
  completedAt?: number;
  status: string;
  filesScanned: number;
  errorsCount: number;
};
export type RawJob = ScopedRow & {
  action: string;
  status: string;
  machineId?: string;
  createdAt: number;
  updatedAt: number;
  leaseExpiresAt?: number;
  leaseRequired?: boolean;
  attempts?: number;
  result?: {
    driveId?: string;
    rootPath?: string;
    error?: string;
    analyzeAfterScan?: boolean;
    [key: string]: unknown;
  };
};
export type RawAudit = ScopedRow & {
  action: string;
  createdAt: number;
  message: string;
  machineId?: string;
  entityId?: string;
  entityType?: string;
  failure?: {
    operation?: unknown;
    reason?: unknown;
    source?: unknown;
    driveId?: unknown;
    machineId?: unknown;
    jobId?: unknown;
  };
};
export type RawAnalysis = {
  status: "idle" | "queued" | "running" | "completed" | "failed" | "stale";
  catalogCurrent: boolean;
  lastRunAt: number | null;
  completedAt: number | null;
  validatedAt?: number | null;
  error: string | null;
  maxFiles?: number;
};
export type RawInputs = {
  context: RawContext | null | undefined;
  drives: readonly RawDrive[];
  agents: readonly RawAgent[];
  scans: readonly RawScan[];
  jobs: readonly RawJob[];
  audit: readonly RawAudit[];
  analysis: RawAnalysis | undefined;
  now: number;
};
export type LiveAgent = Omit<Agent, "platform" | "lastSeenAt"> & {
  platform: string;
  lastSeenAt: string | null;
  connected: boolean;
};
export type LiveDrive = Omit<Drive, "fileCount" | "scanStatus"> & {
  scannable: boolean;
  fileCount: number | null;
  fileCountSource: "last-scan" | null;
  scanStatus: Drive["scanStatus"] | "unconfirmed";
  scanningEvidence: "leased" | "recent-session" | null;
  currentScanStartedAt: string | null;
  sessionId: string | null;
};
export type LiveQueue = Omit<QueueRequest, "status"> & {
  status: "queued" | "running" | "unconfirmed";
  obsoleteDrive: boolean;
};
export type LiveActivity = Omit<ActivityEvent, "kind"> & {
  kind: ActivityEvent["kind"] | "other" | "scan_failed" | "job_failed" | "analysis_failed";
  failure?: ActivityFailure;
};
export type ActivityFailure = {
  operation: string;
  operationLabel: string;
  reason: string;
  reportedError: string | null;
  reasonRecorded: boolean;
  /** A scan that ran but could not read or upload every file. */
  incomplete: boolean;
  nextStep: string;
  stage: string | null;
  source: "snapshot" | "job" | "event" | "unavailable";
  machineId?: string;
  driveId?: string;
  jobId?: string;
};
export type LiveAnalysis = Omit<AnalysisSnapshot, "status" | "lastRunAt"> & {
  status: AnalysisSnapshot["status"] | "idle";
  lastRunAt: string | null;
  maxFiles: number | null;
};
export type HistoryItem = {
  id: string;
  status: "cancelled" | "failed" | "completed";
  title: string;
  detail: string;
  at: string;
  driveId?: string;
  agentId?: string;
  failure?: ActivityFailure;
};
export type DashboardModel = {
  now: string;
  workspaceName: string;
  member: {
    name: string;
    email: string;
    role: string;
    initials: string;
    canScan: boolean;
    canAnalyze: boolean;
  };
  drives: LiveDrive[];
  agents: LiveAgent[];
  queue: LiveQueue[];
  activity: LiveActivity[];
  analysis: LiveAnalysis;
  history: HistoryItem[];
  windows: {
    jobsLimited: boolean;
    scansLimited: boolean;
    auditLimited: boolean;
  };
};

const TB = 1024 ** 4;
const HEARTBEAT_MS = 5 * 60_000;
const JOB_HEARTBEAT_MS = 120_000;
const SESSION_START_MS = 10 * 60_000;
const SESSION_REGISTRATION_MS = 2 * 60_000;
const EDITORS = new Set(["admin", "producer", "editor", "assistant_editor"]);
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const positiveTimestamp = (value: unknown): value is number =>
  finite(value) && value > 0 && value <= 8.64e15;
const iso = (value: number | null | undefined): string | null =>
  positiveTimestamp(value) ? new Date(value).toISOString() : null;
const nonnegative = (value: number) => (finite(value) ? Math.max(0, value) : 0);
const recent = (timestamp: unknown, now: number, window: number) =>
  positiveTimestamp(timestamp) && timestamp <= now && now - timestamp <= window;
const displayRole = (role: string) => role || "member";

export function isAgentConnected(
  agent: Pick<RawAgent, "lastSeenAt" | "status" | "platform">,
  now: number,
) {
  return (
    agent.status !== "offline" &&
    agent.platform !== "pending" &&
    recent(agent.lastSeenAt, now, HEARTBEAT_MS)
  );
}

function analysisModel(value: RawAnalysis | undefined): LiveAnalysis {
  const status = value?.status ?? "idle";
  const completed = status === "completed" && value?.catalogCurrent === true;
  return {
    status: status === "completed" && !completed ? "stale" : status,
    lastRunAt: iso(value?.lastRunAt),
    lastCompletedAt: completed ? iso(value?.completedAt) : null,
    lastFailedAt: status === "failed" ? iso(value?.completedAt) : null,
    resultsCurrent: completed,
    error:
      status === "failed" || status === "stale" ? value?.error || null : null,
    maxFiles: positiveTimestamp(value?.maxFiles) ? value.maxFiles : null,
  };
}

function activityKind(action: string): LiveActivity["kind"] {
  if (action === "scan_start") return "scan_started";
  if (action === "scan_complete") return "scan_completed";
  if (action === "job_failed") return "job_failed";
  if (action === "analysis_failed") return "analysis_failed";
  return "other";
}

const operationLabels: Record<string, string> = {
  scan: "Scan", analysis: "Analysis", quarantine: "Quarantine", restore: "Restore",
  purge: "Permanent deletion", generate_manifest: "Archive manifest",
  create_folder_structure: "Folder setup", mark_ignored: "Catalog update",
};
function safeFailureText(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.slice(0, 16_384)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/-----BEGIN(?: [A-Z]+)* PRIVATE KEY-----[\s\S]*?(?:-----END(?: [A-Z]+)* PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\b(Bearer|Basic|Convex)\s+[^\s"'<>]+/gi, "$1 [redacted]")
    .replace(/(\b(?:authorization|password|passwd|secret|client[_-]?secret|private[_-]?key|token|session[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?key|admin[_-]?key|claim[_-]?token|cookie)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, "$1[redacted]")
    // A bounded read can end inside a token; redact its prefix too.
    .replace(/\beyJ[A-Za-z0-9_.-]+/g, "[redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, "[redacted]")
    .replace(/\b[a-f0-9]{64}\b/gi, "[redacted]")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/([?&][^\s=&#"'<>]{1,80}=)[^\s&#"'<>]*/g, "$1[redacted]")
    .trim().slice(0, 2000) || null;
}

// Identical copy of partialScanReason in convex/activityFailure.ts, so the
// History tab and current backends explain agent 1.2.6 partial scans the same
// way. A parity test compares both. This module must stay free of imports.
const PARTIAL_SCAN_TAIL = "Analysis was skipped. Files that did not sync are retried on the next sync.";
const reportedCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : null;
const groupedCount = (value: number) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const countOf = (value: number, noun: string) => `${groupedCount(value)} ${noun}${value === 1 ? "" : "s"}`;

/** Explain a partial scan from its reported counts when the agent sent no error text. */
export function partialScanSummary(action: unknown, resultValue: unknown): string | null {
  const result = resultValue !== null && typeof resultValue === "object" && !Array.isArray(resultValue)
    ? resultValue as Record<string, unknown> : null;
  if (action !== "scan" || result?.partial !== true) return null;
  const errors = reportedCount(result.errorsCount), read = reportedCount(result.fileCount), uploaded = reportedCount(result.uploadedCount);
  const progress = read !== null && uploaded !== null ? ` ${countOf(read, "file")} read, ${groupedCount(uploaded)} uploaded.` : "";
  if (errors === null) return `Partial scan: the agent did not report why the scan was incomplete.${progress} ${PARTIAL_SCAN_TAIL}`;
  // A partial scan without errors can only mean catalog uploads stopped early.
  const cause = errors > 0 ? `the agent reported ${countOf(errors, "error")} while reading or uploading files.`
    : "catalog uploads stopped before the scan finished. No file errors were reported.";
  return `Partial scan: ${cause}${progress} ${PARTIAL_SCAN_TAIL}`;
}
/** The agent's error text wins; otherwise explain a partial scan from its counts. */
function jobFailureReason(job: RawJob): string | null {
  return safeFailureText(job.result?.error) ?? partialScanSummary(job.action, job.result);
}

function failureInfo(value: {
  operation: unknown; reason: unknown; source: ActivityFailure["source"];
  machineId?: string; driveId?: string; jobId?: string;
}): ActivityFailure {
  const operation = typeof value.operation === "string" && Object.hasOwn(operationLabels, value.operation) ? value.operation : "unknown";
  const reportedError = safeFailureText(value.reason);
  const incomplete = operation === "scan" && /^Partial scan:/.test(reportedError ?? "");
  let reason = reportedError || "The failure reason is not available in this activity record.";
  let nextStep = reportedError
    ? "Check the reported error on the owning app, or share the technical details with your administrator."
    : "Check the owning app’s logs or ask your administrator to investigate this event. The available record does not explain the cause.";
  let stage: string | null = operation === "analysis" ? "Catalog analysis" : null;
  if (incomplete) {
    // The scan itself ran; some files did not sync. Never fall through to the
    // "drive connected" advice: ENOENT here means a file moved mid-scan.
    const text = reportedError ?? "";
    stage = "Reading and uploading files";
    if (/\b(EACCES|EPERM)\b|permission denied|access denied/i.test(text)) {
      nextStep = "Check the app’s permissions for the affected folder on the owning computer. Files that did not sync are retried on the next sync.";
    } else if (/\b(ENOENT|EBUSY)\b|no such file or directory|resource busy|\blocked\b/i.test(text)) {
      nextStep = "Some files were in use, moved or deleted during the scan. No action is needed if the next sync of this drive completes.";
    } else if (/rate limit|uploads stopped|upload failed/i.test(text)) {
      nextStep = "No action is needed if the next sync of this drive completes. Otherwise, check the agent log on the owning computer for [Upload Budget] or [Upload Error] lines near this time.";
    } else {
      nextStep = "No action is needed if the next sync of this drive completes. Otherwise, check the agent log on the owning computer for [Scan Error] or [Upload Error] lines near this time.";
    }
  } else if (operation === "scan" && /Another scan is running\. Retry when it finishes\./i.test(reportedError || "")) {
    reason = "Another scan was already running on this computer.";
    nextStep = "Let the active scan finish, then try Scan & Analyze once. If this keeps happening, check the agent version on that computer.";
    stage = "Starting scan";
  } else if (operation !== "analysis" && /\b(EACCES|EPERM)\b|permission denied|access denied/i.test(reportedError || "")) {
    nextStep = "Check the app’s permissions for the affected folder on the owning computer before retrying.";
  } else if (operation !== "analysis" && /\bENOENT\b|no such file or directory|root (?:path |folder )?(?:is )?(?:missing|unavailable)|drive (?:is )?(?:missing|disconnected)/i.test(reportedError || "")) {
    nextStep = "Check that the listed drive or folder is connected and available on the owning computer, then retry.";
  } else if (operation === "analysis" && /memory|budget|catalog.{0,40}limit|too many files/i.test(reportedError || "")) {
    nextStep = "Ask an administrator to review the analysis limit and this error before retrying.";
  } else if (operation === "analysis" && reportedError) {
    nextStep = "Review the analysis error in Scan & Analyze. You can re-run analysis without scanning the drives again.";
  }
  const identifier = (id: unknown) => typeof id === "string" && id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(id) ? id : undefined;
  const machineId = identifier(value.machineId), driveId = identifier(value.driveId), jobId = identifier(value.jobId);
  return { operation, operationLabel: operationLabels[operation] || "Operation", reason, reportedError,
    reasonRecorded: reportedError !== null, incomplete, nextStep, stage, source: reportedError ? value.source : "unavailable",
    ...(machineId ? { machineId } : {}), ...(driveId ? { driveId } : {}),
    ...(jobId ? { jobId } : {}) };
}
function auditFailure(audit: RawAudit, job: RawJob | undefined): ActivityFailure | undefined {
  if (audit.action === "analysis_failed") {
    const message = safeFailureText(audit.message);
    const error = message?.match(/^Analysis failed:\s*([\s\S]+)$/i)?.[1] || null;
    return failureInfo({ operation: "analysis", reason: error, source: error ? "event" : "unavailable", machineId: audit.machineId });
  }
  if (audit.action !== "job_failed" || audit.entityType !== "cleanupJob") return undefined;
  const supplied = audit.failure;
  const validSnapshot = supplied && typeof supplied === "object" &&
    ["snapshot", "job", "unavailable"].includes(String(supplied.source)) &&
    (!supplied.jobId || supplied.jobId === audit.entityId) &&
    (!supplied.machineId || supplied.machineId === audit.machineId);
  const suppliedDriveId = validSnapshot && typeof supplied.driveId === "string" ? supplied.driveId : undefined;
  if (validSnapshot && supplied.source !== "unavailable" && safeFailureText(supplied.reason) !== null)
    return failureInfo({ operation: supplied.operation, reason: supplied.reason,
      source: supplied.source as ActivityFailure["source"], machineId: audit.machineId, driveId: suppliedDriveId,
      jobId: typeof supplied.jobId === "string" ? supplied.jobId : audit.entityId });
  // Backends before the partial-scan fix send source "snapshot" with a null
  // reason for partial scans. The exact, unchanged job can still explain it.
  const matched = audit.entityType === "cleanupJob" && audit.machineId && job && job._id === audit.entityId &&
    job.machineId === audit.machineId && job.status === "failed" && job.updatedAt === audit.createdAt;
  if (matched) return failureInfo({ operation: job.action, reason: jobFailureReason(job), source: "job", machineId: audit.machineId,
    driveId: typeof job.result?.driveId === "string" ? job.result.driveId : undefined, jobId: audit.entityId });
  return failureInfo({ operation: validSnapshot ? supplied.operation : "unknown", reason: null, source: "unavailable",
    machineId: audit.machineId, driveId: suppliedDriveId, jobId: audit.entityId });
}

export function activityFailurePresentation(value: NonNullable<RawAudit["failure"]>): ActivityFailure {
  const source = ["snapshot", "job"].includes(String(value.source)) ? value.source as "snapshot" | "job" : "unavailable";
  return failureInfo({ operation: value.operation, reason: value.reason, source,
    machineId: typeof value.machineId === "string" ? value.machineId : undefined,
    driveId: typeof value.driveId === "string" ? value.driveId : undefined,
    jobId: typeof value.jobId === "string" ? value.jobId : undefined });
}

/** All source queries are authenticated and tenant-scoped. Keep a second scope
 * boundary here so loading, account switches and future adapters cannot retain
 * another workspace's rows. No file-corpus query is needed for this model. */
export function makeDashboardModel(input: RawInputs): DashboardModel {
  const now = finite(input.now) && input.now > 0 ? input.now : 1;
  const context = input.context;
  const tenantId = context?.tenant?.id;
  const name =
    context?.member?.name?.trim() ||
    context?.member?.email?.split("@")[0] ||
    "Workspace member";
  const role = context?.member?.role || "";
  const model: DashboardModel = {
    now: new Date(now).toISOString(),
    workspaceName: context?.tenant?.name?.trim() || "Your workspace",
    member: {
      name,
      email: context?.member?.email || "",
      role: displayRole(role),
      initials: name
        .split(/\s+/)
        .filter(Boolean)
        .map((word) => word[0])
        .join("")
        .slice(0, 2)
        .toUpperCase(),
      canScan: Boolean(tenantId && EDITORS.has(role)),
      canAnalyze: Boolean(tenantId && EDITORS.has(role)),
    },
    drives: [],
    agents: [],
    queue: [],
    activity: [],
    history: [],
    analysis: analysisModel(undefined),
    windows: { jobsLimited: false, scansLimited: false, auditLimited: false },
  };
  if (!tenantId || !context?.member) return model;
  const scoped = <T extends ScopedRow>(rows: readonly T[]) =>
    rows.filter((row) => row.tenantId === tenantId);
  const drives = scoped(input.drives),
    agents = scoped(input.agents);
  const scans = scoped(input.scans).filter(
    (scan) => positiveTimestamp(scan.startedAt) && scan.startedAt <= now,
  );
  const allJobs = scoped(input.jobs);
  const jobs = allJobs.filter((job) => job.action === "scan");
  const audits = scoped(input.audit);
  const agentMap = new Map(agents.map((agent) => [agent._id, agent]));
  const driveMap = new Map(drives.map((drive) => [drive._id, drive]));
  const sessionsByDrive = new Map<string, RawScan[]>();
  const sessionsByMachine = new Map<string, RawScan[]>();
  for (const scan of scans) {
    const machineSessions = sessionsByMachine.get(scan.machineId) || [];
    machineSessions.push(scan);
    sessionsByMachine.set(scan.machineId, machineSessions);
    const drive = scan.driveId ? driveMap.get(scan.driveId) : undefined;
    if (!drive || !drive.machineId || drive.machineId !== scan.machineId)
      continue;
    const driveSessions = sessionsByDrive.get(drive._id) || [];
    driveSessions.push(scan);
    sessionsByDrive.set(drive._id, driveSessions);
  }
  for (const sessions of sessionsByDrive.values())
    sessions.sort((a, b) => b.startedAt - a.startedAt);
  for (const sessions of sessionsByMachine.values())
    sessions.sort((a, b) => b.startedAt - a.startedAt);
  const activeJob = (job: RawJob) =>
    job.status === "running" &&
    positiveTimestamp(job.leaseExpiresAt) &&
    job.leaseExpiresAt > now &&
    recent(job.updatedAt, now, JOB_HEARTBEAT_MS) &&
    job.leaseRequired === true &&
    finite(job.attempts) &&
    job.attempts > 0;

  model.agents = agents.map((agent) => ({
    id: agent._id,
    name: agent.name || "Unnamed agent",
    version: agent.agentVersion || "Unknown",
    platform:
      agent.platform === "darwin"
        ? "macOS"
        : agent.platform === "win32"
          ? "Windows"
          : agent.platform,
    lastSeenAt: iso(agent.lastSeenAt),
    connected: isAgentConnected(agent, now),
  }));

  for (const job of jobs.filter((job) =>
    ["approved", "queued", "running"].includes(job.status),
  )) {
    const driveId = job.result?.driveId || "";
    const drive = driveMap.get(driveId);
    const owner = agentMap.get(job.machineId || "");
    const owned = Boolean(drive && drive.machineId === job.machineId);
    const status: LiveQueue["status"] =
      job.status === "running"
        ? activeJob(job) && owned
          ? "running"
          : "unconfirmed"
        : "queued";
    const reason = !owned
      ? "The tracked drive entry is no longer present for this machine. Review this request before retrying."
      : status === "running"
        ? "The owning agent has a current scan-job lease."
        : status === "unconfirmed"
          ? "The previous job lease is expired or its heartbeat is missing. Execution is not confirmed."
          : !owner || !isAgentConnected(owner, now)
            ? "Waiting for the owning agent to reconnect and check its queue."
            : "Waiting for the owning agent to become available and check its queue.";
    model.queue.push({
      id: job._id,
      driveId,
      agentId: job.machineId || "",
      status,
      requestedAt: iso(job.createdAt) || model.now,
      // updatedAt is a lease heartbeat, not the execution start. The current
      // job contract does not expose a trustworthy start timestamp.
      startedAt: null,
      reason,
      obsoleteDrive: !owned,
    });
  }
  model.queue.sort(
    (a, b) => Date.parse(a.requestedAt) - Date.parse(b.requestedAt),
  );

  model.drives = drives.map((drive) => {
    const sessions = sessionsByDrive.get(drive._id) || [];
    const latest = sessions[0];
    const finished = sessions.find(
      (scan) =>
        ["completed", "partial", "failed"].includes(scan.status) &&
        positiveTimestamp(scan.completedAt) &&
        scan.completedAt <= now &&
        scan.completedAt >= scan.startedAt,
    );
    const machineSessions = sessionsByMachine.get(drive.machineId || "") || [];
    const latestMachine = machineSessions[0];
    const tiedLatest = latestMachine
      ? machineSessions.filter(
          (scan) => scan.startedAt === latestMachine.startedAt,
        ).length > 1
      : false;
    const leased = jobs
      .filter(
        (job) =>
          job.result?.driveId === drive._id &&
          job.machineId === drive.machineId &&
          activeJob(job),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const owner = agentMap.get(drive.machineId || "");
    const reported = Boolean(
      !leased &&
      latest?.status === "running" &&
      latest === latestMachine &&
      !tiedLatest &&
      recent(latest.startedAt, now, SESSION_START_MS) &&
      owner &&
      isAgentConnected(owner, now) &&
      // performScan registers before it creates the session. Allow that short
      // ordering gap while retaining recent registration and newest-session
      // guards; this is reported activity, not proof of an active lease.
      owner.lastSeenAt >= latest.startedAt - SESSION_REGISTRATION_MS,
    );
    const hasPending = model.queue.some(
      (job) =>
        job.driveId === drive._id &&
        job.agentId === drive.machineId &&
        job.status === "queued",
    );
    const unconfirmed =
      latest?.status === "running" ||
      model.queue.some(
        (job) => job.driveId === drive._id && job.status === "unconfirmed",
      );
    const status: LiveDrive["scanStatus"] =
      leased || reported
        ? "scanning"
        : hasPending
          ? "queued"
          : unconfirmed
            ? "unconfirmed"
            : finished &&
                (finished.status === "partial" ||
                  finished.status === "failed" ||
                  finished.errorsCount > 0)
              ? "partial"
              : "idle";
    return {
      id: drive._id,
      name: drive.label || "Unnamed drive",
      agentId: drive.machineId || "",
      // Cloud inventories are not filesystem roots. A missing or foreign
      // machine cannot receive this workspace's scan requests either.
      scannable: drive.tier !== "cloud" && Boolean(owner),
      path: drive.mountPath || "",
      usedTB: nonnegative(drive.usedBytes) / TB,
      capacityTB: nonnegative(drive.capacityBytes) / TB,
      freeTB: nonnegative(drive.freeBytes) / TB,
      fileCount:
        finished && finite(finished.filesScanned)
          ? nonnegative(finished.filesScanned)
          : null,
      fileCountSource:
        finished && finite(finished.filesScanned) ? "last-scan" : null,
      lastScanAt: finished ? iso(finished.completedAt) : null,
      scanStatus: status,
      errorsCount: finished ? nonnegative(finished.errorsCount) : 0,
      scanningEvidence: leased ? "leased" : reported ? "recent-session" : null,
      currentScanStartedAt:
        latest?.status === "running" ? iso(latest.startedAt) : null,
      sessionId: latest?._id || null,
    };
  });

  model.activity = audits
    .filter(
      (audit) => positiveTimestamp(audit.createdAt) && audit.createdAt <= now,
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((audit) => {
      const scan =
        audit.entityType === "scanSession"
          ? scans.find((row) => row._id === audit.entityId)
          : undefined;
      let kind = activityKind(audit.action);
      const failure = auditFailure(audit, allJobs.find(row => row._id === audit.entityId));
      if (audit.action === "scan_complete" && scan) {
        kind =
          scan.status === "partial"
            ? "scan_partial"
            : scan.status === "failed"
              ? "scan_failed"
              : "scan_completed";
      } else if (
        audit.action === "scan_complete" &&
        /\bstatus (partial|failed)\b/i.test(audit.message)
      ) {
        kind = /\bstatus partial\b/i.test(audit.message)
          ? "scan_partial"
          : "scan_failed";
      }
      if (audit.action === "job_failed" && failure?.operation === "scan") kind = failure.incomplete ? "scan_partial" : "scan_failed";
      const failedDrive = failure?.driveId ? driveMap.get(failure.driveId) : undefined;
      const driveLabel = failedDrive && failedDrive.machineId === failure?.machineId ? failedDrive.label : null;
      const owner = audit.machineId ? agentMap.get(audit.machineId)?.name || "Owning computer not reported" : "Workspace activity";
      return {
        id: audit._id,
        kind,
        title: failure ? (failure.incomplete ? "Partial scan" : `${failure.operationLabel} failed`) : safeFailureText(audit.message) || audit.action.replaceAll("_", " "),
        detail: failure ? [owner, driveLabel || (failure.driveId ? "Recorded drive is no longer available" : null), failure.reason].filter(Boolean).join(" · ") : owner,
        at: iso(audit.createdAt)!,
        ...(scan?.driveId ? { driveId: scan.driveId } : {}),
        ...(audit.machineId ? { agentId: audit.machineId } : {}),
        ...(failure ? { failure } : {}),
        ...(failure?.driveId ? { driveId: failure.driveId } : {}),
      };
    });
  model.history = jobs
    .filter((job): job is RawJob & { status: HistoryItem["status"] } =>
      ["cancelled", "failed", "completed"].includes(job.status),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((job) => {
      const reason = jobFailureReason(job);
      const failure = job.status === "failed" ? failureInfo({ operation: job.action, reason,
        source: "job", machineId: job.machineId, driveId: job.result?.driveId, jobId: job._id }) : undefined;
      return {
        id: job._id,
        // Keep "failed": LiveDetails and other consumers depend on it. The UI
        // labels a partial scan from failure.incomplete instead.
        status: job.status,
        title:
          (driveMap.get(job.result?.driveId || "")?.label ||
            job.result?.rootPath ||
            "Removed or unknown drive") +
          " · " +
          (job.status === "cancelled"
            ? "Request cancelled"
            : failure?.incomplete
              ? "Partial scan"
              : job.status === "failed"
                ? "Scan failed"
                : "Scan completed"),
        detail:
          reason ||
          (job.status === "cancelled"
            ? "Request no longer active. Its original record is preserved."
            : job.status === "completed"
              ? "The owning agent reported this scan job complete."
              : "Review the owning agent's scan result."),
        at: iso(job.updatedAt) || iso(job.createdAt) || model.now,
        ...(job.result?.driveId ? { driveId: job.result.driveId } : {}),
        ...(job.machineId ? { agentId: job.machineId } : {}),
        ...(failure ? { failure } : {}),
      };
    });
  model.analysis = analysisModel(input.analysis);
  model.windows = {
    jobsLimited: input.jobs.length >= 200,
    scansLimited: input.scans.length >= 50,
    auditLimited: input.audit.length >= 100,
  };
  return model;
}
