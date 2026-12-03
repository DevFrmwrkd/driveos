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
  kind: ActivityEvent["kind"] | "other" | "scan_failed";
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
  if (action === "job_failed") return "scan_failed";
  return "other";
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
  const jobs = scoped(input.jobs).filter((job) => job.action === "scan");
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
      if (audit.action === "job_failed") {
        const job = jobs.find((row) => row._id === audit.entityId);
        if (!job) kind = "other";
      }
      return {
        id: audit._id,
        kind,
        title: audit.message || audit.action.replaceAll("_", " "),
        detail: audit.machineId
          ? agentMap.get(audit.machineId)?.name || "Owning agent"
          : "Workspace activity",
        at: iso(audit.createdAt)!,
        ...(scan?.driveId ? { driveId: scan.driveId } : {}),
        ...(audit.machineId ? { agentId: audit.machineId } : {}),
      };
    });
  model.history = jobs
    .filter((job): job is RawJob & { status: HistoryItem["status"] } =>
      ["cancelled", "failed", "completed"].includes(job.status),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((job) => ({
      id: job._id,
      status: job.status,
      title:
        (driveMap.get(job.result?.driveId || "")?.label ||
          job.result?.rootPath ||
          "Removed or unknown drive") +
        " · " +
        (job.status === "cancelled"
          ? "Request cancelled"
          : job.status === "failed"
            ? "Scan failed"
            : "Scan completed"),
      detail:
        job.result?.error ||
        (job.status === "cancelled"
          ? "Request no longer active. Its original record is preserved."
          : job.status === "completed"
            ? "The owning agent reported this scan job complete."
            : "Review the owning agent's scan result."),
      at: iso(job.updatedAt) || iso(job.createdAt) || model.now,
      ...(job.result?.driveId ? { driveId: job.result.driveId } : {}),
      ...(job.machineId ? { agentId: job.machineId } : {}),
    }));
  model.analysis = analysisModel(input.analysis);
  model.windows = {
    jobsLimited: input.jobs.length >= 200,
    scansLimited: input.scans.length >= 50,
    auditLimited: input.audit.length >= 100,
  };
  return model;
}
