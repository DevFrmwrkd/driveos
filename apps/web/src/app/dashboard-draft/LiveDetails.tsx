"use client";

import type { ReactNode } from "react";
import type { DashboardModel, LiveDrive } from "../v2/live-model";
import Icon from "./DraftIcon";
import s from "./dashboard-draft.module.css";

export type LiveDetailsProps = {
  panel: string | null;
  data: DashboardModel;
  selected: string[];
  onSelected: (ids: string[]) => void;
  canRequest: boolean;
  busy: boolean;
  error: string;
  onRequestScans: () => void;
  onRequestAnalysis: () => void;
  onNavigate: (panel: string) => void;
  onWorkspaceNavigate?: (screen: string) => void;
};

const numbers = new Intl.NumberFormat("en-US");
const dates = new Intl.DateTimeFormat("en-PH", {
  timeZone: "Asia/Manila",
  dateStyle: "medium",
  timeStyle: "short",
});
function time(value: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return "Not reported";
  return `${dates.format(new Date(value))} PHT`;
}
function space(value: number) {
  if (!Number.isFinite(value)) return "Not reported";
  return value >= 1
    ? `${value.toFixed(2)} TiB`
    : `${(value * 1024).toFixed(1)} GiB`;
}
function Status({
  tone,
  children,
}: {
  tone: "green" | "amber" | "blue" | "muted";
  children: ReactNode;
}) {
  return (
    <span className={`${s.status} ${s[tone]}`}>
      <span className={s.statusDot} />
      {children}
    </span>
  );
}
function driveState(drive: LiveDrive) {
  switch (drive.scanStatus) {
    case "scanning":
      return drive.scanningEvidence === "leased"
        ? "Scanning · current agent lease"
        : "Recent scan session reported";
    case "queued":
      return "Request waiting for agent";
    case "unconfirmed":
      return "Execution unconfirmed";
    case "partial":
      return "Last scan needs review";
    default:
      return drive.lastScanAt
        ? "No current scan reported"
        : "No completed scan reported";
  }
}

/** Drawer content uses only the authenticated workspace model and explicit actions. */
export default function LiveDetails({
  panel,
  data,
  selected,
  onSelected,
  canRequest,
  busy,
  error,
  onRequestScans,
  onRequestAnalysis,
  onNavigate,
  onWorkspaceNavigate,
}: LiveDetailsProps) {
  const agentById = new Map(data.agents.map((agent) => [agent.id, agent]));
  const driveById = new Map(data.drives.map((drive) => [drive.id, drive]));
  const drive = panel ? driveById.get(panel) : undefined;
  const scanAllowed = canRequest && data.member.canScan;
  const analysisAllowed = canRequest && data.member.canAnalyze;
  const analysisPending = ["queued", "running"].includes(data.analysis.status);
  const scanUnavailable = (item: LiveDrive) =>
    !item.scannable ||
    item.scanStatus === "scanning" ||
    item.scanStatus === "unconfirmed" ||
    data.queue.some((job) => job.driveId === item.id);
  const eligibleSelection = data.drives.filter(
    (item) => selected.includes(item.id) && !scanUnavailable(item),
  );
  const attentionDrives = data.drives.filter(
    (item) =>
      (item.capacityTB > 0 && item.usedTB / item.capacityTB >= 0.9) ||
      item.scanStatus === "partial" ||
      item.scanStatus === "unconfirmed",
  );
  const analysisAttention = ["failed", "stale", "idle"].includes(
    data.analysis.status,
  );

  return (
    <>
      {error ? (
        <div className={s.amberNote} role="alert">
          {error}
        </div>
      ) : null}
      {drive ? (
        <>
          <div className={s.detailHero}>
            <Icon name="drive" size={40} />
            <h3>{drive.name}</h3>
            <p>
              {agentById.get(drive.agentId)?.name ||
                "Owning agent not available"}
            </p>
          </div>
          {drive.capacityTB > 0 ? (
            <div
              className={s.capacityTrack}
              role="meter"
              aria-label={`${drive.name} capacity used`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.min(
                100,
                Math.max(0, (drive.usedTB / drive.capacityTB) * 100),
              )}
            >
              <span
                className={
                  drive.usedTB / drive.capacityTB >= 0.98
                    ? s.capacityCritical
                    : drive.usedTB / drive.capacityTB >= 0.9
                      ? s.capacityWarning
                      : s.capacityNormal
                }
                style={{
                  width: `${Math.min(100, Math.max(0, (drive.usedTB / drive.capacityTB) * 100))}%`,
                }}
              />
            </div>
          ) : null}
          <div className={s.detailStats}>
            <div>
              <small>Used</small>
              <strong>
                {drive.capacityTB ? space(drive.usedTB) : "Not reported"}
              </strong>
            </div>
            <div>
              <small>Available</small>
              <strong>
                {drive.capacityTB ? space(drive.freeTB) : "Not reported"}
              </strong>
            </div>
            <div>
              <small>Capacity</small>
              <strong>
                {drive.capacityTB ? space(drive.capacityTB) : "Not reported"}
              </strong>
            </div>
          </div>
          <dl className={s.detailList}>
            <div>
              <dt>Drive path</dt>
              <dd>{drive.path || "Not reported"}</dd>
            </div>
            <div>
              <dt>Files in last scan</dt>
              <dd>
                {drive.fileCount === null
                  ? "Not reported"
                  : numbers.format(drive.fileCount)}
              </dd>
            </div>
            <div>
              <dt>Last scan report</dt>
              <dd>{time(drive.lastScanAt)}</dd>
            </div>
            <div>
              <dt>Current state</dt>
              <dd>{driveState(drive)}</dd>
            </div>
            {drive.currentScanStartedAt ? (
              <div>
                <dt>Reported session start</dt>
                <dd>{time(drive.currentScanStartedAt)}</dd>
              </div>
            ) : null}
            <div>
              <dt>Agent last seen</dt>
              <dd>{time(agentById.get(drive.agentId)?.lastSeenAt || null)}</dd>
            </div>
          </dl>
          {drive.scanStatus === "scanning" ? (
            <div className={s.detailNote}>
              {drive.scanningEvidence === "leased"
                ? "The agent has a current scan-job lease. A file total or completion percentage has not been reported for this run."
                : "A recently started scan session and a recent agent report were recorded. A current job lease has not been confirmed."}
            </div>
          ) : null}
          {drive.scanStatus === "unconfirmed" ? (
            <div className={s.amberNote}>
              A scan record is still open, but its execution is not confirmed.
              Review the owning agent and existing request before retrying.
            </div>
          ) : null}
          {drive.errorsCount > 0 ? (
            <div className={s.amberNote}>
              The last reported scan recorded{" "}
              {numbers.format(drive.errorsCount)} error
              {drive.errorsCount === 1 ? "" : "s"}. Review the owning agent’s
              log before retrying.
            </div>
          ) : null}
          {data.windows.scansLimited ? (
            <p className={s.drawerIntro}>
              Scan details use the 50 most recent workspace scan sessions; older
              reports may be outside this window.
            </p>
          ) : null}
          <button
            type="button"
            className={`${s.primaryButton} ${s.fullWidth}`}
            disabled={busy || !scanAllowed || scanUnavailable(drive)}
            onClick={() => {
              onSelected([drive.id]);
              onNavigate("scan");
            }}
          >
            <Icon name="refresh" size={16} />
            Choose this drive for scanning
          </button>
          {!scanAllowed ? (
            <p className={s.drawerIntro}>
              Your workspace role cannot request scans.
            </p>
          ) : null}
        </>
      ) : null}

      {panel === "queue" ? (
        <>
          <p className={s.drawerIntro}>
            Waiting requests, current leased jobs and unconfirmed execution are
            shown separately. An open record alone does not confirm that an
            agent is scanning.
          </p>
          {data.queue.length ? (
            data.queue.map((job) => (
              <div className={s.queueCard} key={job.id}>
                <div>
                  <Icon name="drive" size={19} />
                  <strong>
                    {driveById.get(job.driveId)?.name ||
                      "Removed or unknown drive"}
                  </strong>
                  <Status
                    tone={
                      job.status === "running"
                        ? "green"
                        : job.status === "unconfirmed"
                          ? "amber"
                          : "blue"
                    }
                  >
                    {job.status === "running"
                      ? "Current lease"
                      : job.status === "unconfirmed"
                        ? "Unconfirmed"
                        : "Queued"}
                  </Status>
                </div>
                <p>
                  {agentById.get(job.agentId)?.name ||
                    "Owning agent not available"}{" "}
                  · Requested {time(job.requestedAt)}
                </p>
                <small>{job.reason}</small>
                {job.obsoleteDrive ? (
                  <small>
                    The drive is not in this agent’s current tracked-drive list.
                  </small>
                ) : null}
              </div>
            ))
          ) : (
            <div className={s.detailNote}>
              No open scan requests appear in the recent job window.
            </div>
          )}
          <div className={s.detailNote}>
            This view checks up to 200 recent workspace jobs.{" "}
            {data.windows.jobsLimited
              ? "The window is full; older open requests may not be shown."
              : "Older records outside this window may be omitted."}{" "}
            Start times are not inferred from job heartbeats.
          </div>
          <button
            type="button"
            className={s.textButton}
            onClick={() => onNavigate("history")}
          >
            View request history
            <Icon name="arrow" size={14} />
          </button>
        </>
      ) : null}

      {panel === "analysis" || panel === "cleanup" ? (
        <>
          <Status
            tone={
              data.analysis.resultsCurrent
                ? "green"
                : analysisPending
                  ? "blue"
                  : data.analysis.status === "idle"
                    ? "muted"
                    : "amber"
            }
          >
            {data.analysis.status === "completed" &&
            data.analysis.resultsCurrent
              ? "Current results"
              : data.analysis.status === "idle"
                ? "No analysis reported"
                : data.analysis.status === "failed"
                  ? "Last attempt failed"
                  : data.analysis.status === "stale"
                    ? "Results need refresh"
                    : data.analysis.status === "running"
                      ? "Analysis running"
                      : "Analysis queued"}
          </Status>
          <h3 className={s.drawerSubheading}>
            Scanning and analysis have separate outcomes.
          </h3>
          <p className={s.drawerIntro}>
            Agents can continue scanning while the analysis worker prepares
            duplicate and cleanup results.
          </p>
          {data.analysis.error ? (
            <div className={s.amberNote}>{data.analysis.error}</div>
          ) : null}
          <dl className={s.detailList}>
            <div>
              <dt>Last attempt</dt>
              <dd>{time(data.analysis.lastRunAt)}</dd>
            </div>
            <div>
              <dt>Verified current result</dt>
              <dd>
                {data.analysis.lastCompletedAt
                  ? time(data.analysis.lastCompletedAt)
                  : "None reported"}
              </dd>
            </div>
            {data.analysis.lastFailedAt ? (
              <div>
                <dt>Failure recorded</dt>
                <dd>{time(data.analysis.lastFailedAt)}</dd>
              </div>
            ) : null}
            <div>
              <dt>Current results</dt>
              <dd>
                {data.analysis.resultsCurrent
                  ? "Available for this catalogue"
                  : "Awaiting successful fresh analysis"}
              </dd>
            </div>
            {data.analysis.maxFiles !== null ? (
              <div>
                <dt>Analysis file budget</dt>
                <dd>{numbers.format(data.analysis.maxFiles)} files</dd>
              </div>
            ) : null}
          </dl>
          <div className={s.detailNote}>
            Cleanup and archive approvals are available in V1. Refresh analysis
            before acting on stale recommendations.
          </div>
          <button
            type="button"
            className={`${s.primaryButton} ${s.fullWidth}`}
            disabled={busy || !analysisAllowed || analysisPending}
            onClick={onRequestAnalysis}
          >
            <Icon name="refresh" size={16} />
            {busy
              ? "Submitting…"
              : analysisPending
                ? "Analysis already requested"
                : "Request analysis"}
          </button>
          {!analysisAllowed ? (
            <p className={s.drawerIntro}>
              Your workspace role cannot request analysis.
            </p>
          ) : null}
          {onWorkspaceNavigate ? (
            <button
              type="button"
              className={s.textButton}
              onClick={() =>
                onWorkspaceNavigate(
                  panel === "cleanup" ? "cleanup" : "duplicates",
                )
              }
            >
              Open {panel === "cleanup" ? "cleanup" : "duplicate review"}
              <Icon name="external" size={14} />
            </button>
          ) : (
            <a
              className={s.textButton}
              href={panel === "cleanup" ? "/#cleanup" : "/#duplicates"}
            >
              Open {panel === "cleanup" ? "cleanup" : "duplicate review"} in V1
              <Icon name="external" size={14} />
            </a>
          )}
        </>
      ) : null}

      {panel === "agents" ? (
        <>
          <p className={s.drawerIntro}>
            Seen recently means the agent registered within five minutes. Agents
            can keep polling or running jobs without updating this timestamp; an
            older report does not prove disconnection. Times are shown in
            Philippine time.
          </p>
          {data.agents.length ? (
            data.agents.map((agent) => (
              <div key={agent.id} className={s.agentRow}>
                <span className={s.agentAvatar}>
                  <Icon name="agents" size={20} />
                </span>
                <div>
                  <strong>{agent.name}</strong>
                  <small>
                    {agent.platform || "Platform not reported"} ·{" "}
                    {agent.version === "Unknown"
                      ? "Version not reported"
                      : `v${agent.version}`}
                    <br />
                    Last seen {time(agent.lastSeenAt)}
                  </small>
                </div>
                <Status tone={agent.connected ? "green" : "muted"}>
                  {agent.connected ? "Seen recently" : "No recent report"}
                </Status>
              </div>
            ))
          ) : (
            <div className={s.detailNote}>
              No agents are registered in this workspace.
            </div>
          )}
        </>
      ) : null}

      {panel === "history" ? (
        <>
          <p className={s.drawerIntro}>
            Completed, failed and cancelled scan requests from the recent job
            window. Cancelled records remain distinct from successful scans.
          </p>
          {data.history.length ? (
            data.history.map((item) => (
              <div className={s.historyCard} key={item.id}>
                <Icon
                  name={
                    item.status === "completed"
                      ? "check"
                      : item.status === "failed"
                        ? "warning"
                        : "archive"
                  }
                  size={21}
                />
                <div>
                  <strong>{item.title}</strong>
                  <p>{item.detail}</p>
                  <span>Record last updated {time(item.at)}</span>
                  {item.driveId && driveById.has(item.driveId) ? (
                    <button
                      type="button"
                      className={s.textButton}
                      onClick={() => onNavigate(item.driveId!)}
                    >
                      View drive
                      <Icon name="arrow" size={14} />
                    </button>
                  ) : null}
                </div>
              </div>
            ))
          ) : (
            <div className={s.detailNote}>
              No completed, failed or cancelled scan jobs appear in this window.
            </div>
          )}
          <div className={s.detailNote}>
            History uses up to 200 recent workspace jobs
            {data.windows.jobsLimited
              ? "; the window is full and older records are omitted"
              : ""}
            . A record’s last-updated time is not necessarily the exact
            completion or cancellation time.
          </div>
        </>
      ) : null}

      {panel === "notifications" ? (
        <>
          <p className={s.drawerIntro}>
            Review current storage readings and recent scan outcomes. These
            notices do not interrupt active scans.
          </p>
          {attentionDrives.map((item) => (
            <button
              type="button"
              key={item.id}
              className={s.notification}
              onClick={() => onNavigate(item.id)}
            >
              <Icon
                name={
                  item.scanStatus === "partial" ||
                  item.scanStatus === "unconfirmed"
                    ? "warning"
                    : "drive"
                }
              />
              <span>
                <strong>{item.name}</strong>
                <small>
                  {item.scanStatus === "unconfirmed"
                    ? "Scan execution needs confirmation"
                    : item.scanStatus === "partial"
                      ? `Last scan needs review · ${numbers.format(item.errorsCount)} reported errors`
                      : `${Math.round((item.usedTB / item.capacityTB) * 100)}% capacity used · ${space(item.freeTB)} available`}
                </small>
              </span>
              <Icon name="chevron" size={17} />
            </button>
          ))}
          {analysisAttention ? (
            <button
              type="button"
              className={s.notification}
              onClick={() => onNavigate("analysis")}
            >
              <Icon name="copy" />
              <span>
                <strong>Analysis needs attention</strong>
                <small>
                  {data.analysis.error ||
                    "Fresh analysis results are not available for this catalogue."}
                </small>
              </span>
              <Icon name="chevron" size={17} />
            </button>
          ) : null}
          {!attentionDrives.length && !analysisAttention ? (
            <div className={s.detailNote}>
              No capacity, scan or analysis notices in the current dashboard
              snapshot.
            </div>
          ) : null}
          {data.windows.scansLimited ? (
            <p className={s.drawerIntro}>
              Scan notices use the 50 most recent scan sessions.
            </p>
          ) : null}
        </>
      ) : null}

      {panel === "scan" ? (
        <>
          <p className={s.drawerIntro}>
            Choose local drives to send scan requests to their owning agents.
            Work starts when the agent claims its request; last-seen time alone
            does not confirm availability.
          </p>
          <div className={s.detailNote}>
            A scan reads the filesystem catalogue. It does not move or delete
            media. Requests ask the agent to run analysis after scanning;
            analysis has its own progress and outcome.
          </div>
          {data.drives.map((item) => {
            const unavailable = scanUnavailable(item);
            const agent = agentById.get(item.agentId);
            const reason = !item.scannable
              ? "Cloud drive or no current owning agent"
              : item.scanStatus === "scanning"
                ? "Scan in progress"
                : item.scanStatus === "unconfirmed"
                  ? "Review unconfirmed execution first"
                  : data.queue.some((job) => job.driveId === item.id)
                    ? "Existing scan request"
                    : agent?.connected
                      ? "Agent seen recently"
                      : "No recent agent report · request waits for claim";
            return (
              <label
                key={item.id}
                className={`${s.scanChoice}${unavailable ? ` ${s.choiceDisabled}` : ""}`}
              >
                <input
                  type="checkbox"
                  checked={selected.includes(item.id) && !unavailable}
                  disabled={busy || !scanAllowed || unavailable}
                  onChange={(event) =>
                    onSelected(
                      event.target.checked
                        ? [...new Set([...selected, item.id])]
                        : selected.filter((id) => id !== item.id),
                    )
                  }
                />
                <Icon name="drive" size={19} />
                <span>
                  <strong>{item.name}</strong>
                  <small>
                    {agent?.name || "Unknown agent"} · {reason}
                  </small>
                </span>
              </label>
            );
          })}
          {!data.drives.length ? (
            <div className={s.detailNote}>
              No drives are tracked in this workspace.
            </div>
          ) : null}
          <button
            type="button"
            className={`${s.primaryButton} ${s.fullWidth}`}
            disabled={busy || !scanAllowed || eligibleSelection.length === 0}
            onClick={onRequestScans}
          >
            <Icon name="plus" size={17} />
            {busy
              ? "Submitting…"
              : `Request ${eligibleSelection.length || ""} scan${eligibleSelection.length === 1 ? "" : "s"}`}
          </button>
          {!scanAllowed ? (
            <p className={s.drawerIntro}>
              Your workspace role cannot request scans.
            </p>
          ) : null}
        </>
      ) : null}

      {panel === "archive" ? (
        <>
          <div className={s.detailHero}>
            <Icon name="archive" size={42} />
            <h3>Review archive plans in V1.</h3>
            <p>
              Use the existing project and manifest workflow before reclaiming
              working storage.
            </p>
          </div>
          <div className={s.detailNote}>
            Archive readiness and project contents are not queried by this
            overview. Open the archive workflow to review live eligibility and
            approvals.
          </div>
          {onWorkspaceNavigate ? (
            <button
              type="button"
              className={`${s.outlineButton} ${s.fullWidth}`}
              onClick={() => onWorkspaceNavigate("archive")}
            >
              Open archive
              <Icon name="external" size={16} />
            </button>
          ) : (
            <a className={`${s.outlineButton} ${s.fullWidth}`} href="/#archive">
              Open archive in V1
              <Icon name="external" size={16} />
            </a>
          )}
        </>
      ) : null}
    </>
  );
}
