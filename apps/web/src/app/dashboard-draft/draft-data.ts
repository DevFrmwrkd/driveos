/** Shared dashboard record shapes. Production records are adapted in v2/live-model.ts. */
export type Agent = {
  id: string;
  name: string;
  version: string;
  platform: "macOS" | "Windows";
  lastSeenAt: string;
};

export type Drive = {
  id: string;
  name: string;
  agentId: string;
  path: string;
  usedTB: number;
  capacityTB: number;
  freeTB: number;
  fileCount: number;
  lastScanAt: string | null;
  scanStatus: "idle" | "scanning" | "queued" | "partial";
  errorsCount: number;
};

export type ActivityEvent = {
  id: string;
  kind: "scan_completed" | "scan_started" | "scan_partial" | "queue_cleared";
  title: string;
  detail: string;
  at: string;
  driveId?: string;
  agentId?: string;
};

export type QueueRequest = {
  id: string;
  driveId: string;
  agentId: string;
  status: "queued" | "running";
  requestedAt: string;
  startedAt: string | null;
  reason: string;
};

export type AnalysisSnapshot = {
  status: "queued" | "running" | "completed" | "failed" | "stale";
  lastRunAt: string;
  lastCompletedAt: string | null;
  lastFailedAt: string | null;
  resultsCurrent: boolean;
  error: string | null;
};
