"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { useMutation } from "convex/react";
import { api } from "@/convexApi";
import { useQueueQuarantine } from "@/lib/catalog";
import { DB } from "@/data";
import { Icon } from "@/components/icons";
import { formatBytes } from "@/lib/download";
import { FileLocationActions } from "@/components/file-location-actions";
import type { FileLocationMetadata } from "@/lib/file-location";
import s from "./V2DuplicateCenter.module.css";

type Location = FileLocationMetadata & {
  fileId?: string;
  path: string;
  drive?: string;
  role?: string;
  tag?: string;
  sizeBytes?: number;
};
type Cluster = {
  id: string;
  name: string;
  kind: string;
  risk: string;
  copies: number;
  sizeGB?: number;
  totalBytes?: number;
  wastedBytes?: number;
  fingerprint?: string;
  recommendedKeepFileId?: string;
  project?: string;
  rec?: string;
  locations?: Location[];
};
type Snapshot = {
  clusterId: string;
  name: string;
  fingerprint?: string;
  keep: Location;
  files: Location[];
};
type Operation = {
  groupId: string;
  name: string;
  jobIds: string[];
  count: number;
};
export type V2DuplicateCenterProps = {
  go: (screen: string, params?: { id?: string }) => void;
  driveId?: string;
  toast: (message: string, icon?: string, kind?: string) => void;
  requestAnalysis: () => unknown | Promise<unknown>;
  actionBusy?: boolean;
  canRequest?: boolean;
};

const KINDS: Record<string, string> = {
  exact: "Exact match",
  likely: "Likely duplicate",
  same_name: "Same name",
  stock_reuse: "Stock reuse",
};
const amount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
const protectedLocation = (location: Location) =>
  /^protected(?:\s|$)/i.test(location.tag || "");
function eligible(cluster: Cluster, location: Location) {
  return (
    cluster.kind === "exact" &&
    cluster.risk !== "danger" &&
    Boolean(cluster.recommendedKeepFileId && location.fileId) &&
    location.fileId !== cluster.recommendedKeepFileId &&
    location.role === "quarantine" &&
    !protectedLocation(location)
  );
}
function errorText(error: unknown) {
  if (
    error &&
    typeof error === "object" &&
    "data" in error &&
    typeof error.data === "string"
  )
    return error.data;
  return error instanceof Error
    ? error.message
    : "The request could not finish. Please try again.";
}
function driveName(location: Location) {
  return (
    DB.driveById[location.drive || ""]?.name ||
    location.drive ||
    "Location not reported"
  );
}
function filterClusters(
  clusters: Cluster[],
  query: string,
  kind: string,
  risk: string,
  scope: string,
) {
  const needle = query.trim().toLocaleLowerCase();
  return clusters.filter((cluster) => {
    const locations = cluster.locations || [];
    return (
      (kind === "all" || cluster.kind === kind) &&
      (risk === "all" || cluster.risk === risk) &&
      (scope === "all" ||
        (scope === "drives" &&
          new Set(locations.map((location) => location.drive)).size > 1) ||
        (scope === "cloud" &&
          locations.some((location) => {
            const drive = DB.driveById[location.drive || ""];
            return drive?.tier === "cloud" || drive?.status === "cloud";
          })) ||
        (scope === "project" &&
          Boolean(cluster.project && cluster.project !== "—"))) &&
      (!needle ||
        [
          cluster.name,
          cluster.fingerprint,
          ...locations.flatMap((location) => [
            location.path,
            driveName(location),
          ]),
        ].some((value) =>
          String(value || "")
            .toLocaleLowerCase()
            .includes(needle),
        ))
    );
  });
}

function ApprovalDialog({
  snapshot,
  busy,
  canRequest,
  error,
  onClose,
  onConfirm,
}: {
  snapshot: Snapshot;
  busy: boolean;
  canRequest: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [approved, setApproved] = useState(false);
  const titleId = useId(),
    descriptionId = useId();
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => {
      if (element?.open) element.close();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className={s.approval}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className={s.dialogContent}>
        <div className={s.dialogHeading}>
          <span className={s.iconTile}>
            <Icon name="shield" size={23} />
          </span>
          <div>
            <p className={s.eyebrow}>FILE MOVE APPROVAL</p>
            <h2 id={titleId}>Approve duplicate quarantine</h2>
          </div>
          <button
            type="button"
            className={s.iconButton}
            aria-label="Close approval"
            disabled={busy}
            onClick={onClose}
          >
            <Icon name="x" size={19} />
          </button>
        </div>
        <p id={descriptionId} className={s.description}>
          Review these exact paths. Approval queues a move into quarantine; the
          owning agent must execute and confirm it.
        </p>
        <div className={s.keepSummary}>
          <span className={s.badge}>KEEP COPY</span>
          <strong>{driveName(snapshot.keep)}</strong>
          <code>{snapshot.keep.path}</code>
        </div>
        <div
          className={s.approvalList}
          aria-label="Selected files to quarantine"
        >
          {snapshot.files.map((file) => (
            <div key={file.fileId}>
              <span>
                {driveName(file)} <b>{formatBytes(amount(file.sizeBytes))}</b>
              </span>
              <code>{file.path}</code>
            </div>
          ))}
        </div>
        <p className={s.description}>
          {snapshot.files.length} selected{" "}
          {snapshot.files.length === 1 ? "copy" : "copies"} ·{" "}
          {formatBytes(
            snapshot.files.reduce(
              (sum, file) => sum + amount(file.sizeBytes),
              0,
            ),
          )}
          . The agent rechecks protection, content and the keep copy before
          moving anything.
        </p>
        {error && (
          <div className={s.error} role="alert">
            {error}
          </div>
        )}
        {!canRequest && (
          <div className={s.error} role="alert">
            Your workspace role cannot approve file operations.
          </div>
        )}
        <label className={s.approvalCheck}>
          <input
            type="checkbox"
            checked={approved}
            disabled={busy || !canRequest}
            onChange={(event) => setApproved(event.target.checked)}
          />
          <span>
            I approve moving the listed files to quarantine. The keep copy stays
            in place.
          </span>
        </label>
        <div className={s.dialogActions}>
          <button
            type="button"
            className={s.secondary}
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className={s.primary}
            disabled={!approved || busy || !canRequest}
            onClick={async () => {
              if (approved && !busy && canRequest) await onConfirm();
            }}
          >
            <Icon name="shield" size={16} />
            {busy ? "Queuing…" : "Move to Quarantine"}
          </button>
        </div>
      </div>
    </dialog>
  );
}

function JobProgress({
  operation,
  go,
}: {
  operation: Operation;
  go: V2DuplicateCenterProps["go"];
}) {
  const jobs = DB.jobs.filter((job) =>
    operation.jobIds.includes(String(job._id || job.id)),
  );
  const complete =
    operation.jobIds.length > 0 &&
    jobs.length === operation.jobIds.length &&
    jobs.every(
      (job) => job.status === "completed" && job.result?.partial !== true,
    );
  const failed = jobs.some(
    (job) => job.status === "failed" || job.result?.partial === true,
  );
  const cancelled = jobs.some((job) => job.status === "cancelled");
  const running = jobs.some((job) => job.status === "running");
  const missing =
    jobs.length !== operation.jobIds.length || operation.jobIds.length === 0;
  const label = failed
    ? "Needs attention"
    : cancelled
      ? "Request cancelled"
      : complete
        ? "Quarantine completed"
        : missing
          ? "Awaiting job update"
          : running
            ? "Agent reported running"
            : "Quarantine queued";
  const detail = failed
    ? "An agent reported a failed or incomplete operation. Review the job before requesting another move."
    : cancelled
      ? "A request was cancelled. This does not confirm that every selected copy moved."
      : complete
        ? `The agent confirmed the completed request for ${operation.count} ${operation.count === 1 ? "copy" : "copies"}. Refresh analysis to update the group totals.`
        : missing
          ? "Some job records are outside the current job window or have not arrived yet. Completion is not confirmed."
          : running
            ? "A job is marked running. Wait for the agent’s completion receipt before treating these files as moved."
            : "The request is approved and waiting for its owning agent. No completed move has been reported.";
  return (
    <article
      className={`${s.receipt} ${failed || cancelled ? s.receiptWarning : ""}`}
      aria-label={`Quarantine status for ${operation.name}`}
    >
      <div className={s.receiptIcon}>
        <Icon
          name={
            complete ? "checkCircle" : failed || cancelled ? "alert" : "clock"
          }
          size={23}
        />
      </div>
      <div>
        <span className={s.badge}>{label}</span>
        <h3>{operation.name}</h3>
        <p>{detail}</p>
      </div>
      <button
        type="button"
        className={s.secondary}
        onClick={() => go("quarantine")}
      >
        View Quarantine <Icon name="arrowR" size={15} />
      </button>
    </article>
  );
}

function DuplicateCard({
  cluster,
  canRequest,
  actionBusy,
  toast,
  onQueued,
}: {
  cluster: Cluster;
  canRequest: boolean;
  actionBusy: boolean;
  toast: V2DuplicateCenterProps["toast"];
  onQueued: (operation: Operation) => void;
}) {
  const queueQuarantine = useQueueQuarantine();
  const updateStatus = useMutation(api.duplicates.updateStatus);
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState<Record<string, boolean>>({});
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const pending = useRef(false),
    permission = useRef(canRequest && !actionBusy);
  permission.current = canRequest && !actionBusy;
  const detailsId = useId();
  const locations = cluster.locations || [];
  const keep = locations.find(
    (location) => location.fileId === cluster.recommendedKeepFileId,
  );
  const selected = locations.filter(
    (location) => eligible(cluster, location) && selection[location.fileId!],
  );
  const selectable = locations.filter((location) =>
    eligible(cluster, location),
  );
  const reason = !canRequest
    ? "Your workspace role can review this group but cannot change it."
    : cluster.kind !== "exact"
      ? "Review only: this group does not have a verified full-file match. Full-file SHA-256 verification is required before quarantine."
      : cluster.risk === "danger"
        ? "This group is protected. Review its classification and source files; quarantine is unavailable."
        : !keep
          ? "The recommended keep copy is not in these active locations. Refresh analysis before requesting a move."
          : !selectable.length
            ? "The other visible copies are protected or marked for review. No copy is eligible for quarantine."
            : !selected.length
              ? "Select a verified, unprotected copy below to review a quarantine request."
              : "Only your selected visible copies will be queued. The keep copy stays in place.";
  async function mark(status: "ignored" | "resolved") {
    if (!permission.current || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await updateStatus({ clusterId: cluster.id, status });
      toast(
        status === "ignored"
          ? "Group ignored. No files were changed."
          : "Marked as intentional redundancy. No files were changed.",
        "check",
        "ok",
      );
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function review() {
    if (
      !permission.current ||
      pending.current ||
      !keep ||
      !selected.length ||
      cluster.risk === "danger"
    )
      return;
    setError("");
    setSnapshot({
      clusterId: cluster.id,
      name: cluster.name,
      fingerprint: cluster.fingerprint,
      keep: { ...keep },
      files: selected.map((file) => ({ ...file })),
    });
  }
  async function queue() {
    if (!permission.current || pending.current || !snapshot?.files.length)
      return;
    const latest = (DB.duplicates as Cluster[]).find(
      (group) => group.id === snapshot.clusterId,
    );
    const currentKeep = latest?.locations?.find(
      (file) => file.fileId === snapshot.keep.fileId,
    );
    if (
      !latest ||
      latest.fingerprint !== snapshot.fingerprint ||
      latest.kind !== "exact" ||
      latest.risk === "danger" ||
      latest.recommendedKeepFileId !== snapshot.keep.fileId ||
      currentKeep?.path !== snapshot.keep.path ||
      snapshot.files.some(
        (file) =>
          !latest.locations?.some(
            (current) =>
              current.fileId === file.fileId &&
              current.path === file.path &&
              amount(current.sizeBytes) === amount(file.sizeBytes) &&
              eligible(latest, current),
          ),
      )
    ) {
      setError(
        "This group changed after you opened approval. Close this dialog and review the current paths again.",
      );
      return;
    }
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await queueQuarantine({
        fileIds: snapshot.files.map((file) => file.fileId!),
        clusterId: snapshot.clusterId,
      });
      if (!Number.isInteger(result.queued) || result.queued <= 0)
        throw new Error(
          "No file move was queued. Refresh the group before requesting another move.",
        );
      onQueued({
        groupId: snapshot.clusterId,
        name: snapshot.name,
        jobIds: [...new Set((result.jobIds || []).map(String))],
        count: result.queued,
      });
      setSnapshot(null);
      toast(
        `Queued ${result.queued} ${result.queued === 1 ? "copy" : "copies"} for quarantine. Waiting for the agent.`,
        "shield",
        "ok",
      );
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <article className={s.card} aria-labelledby={`${detailsId}-title`}>
      <div className={s.cardHeading}>
        <span className={s.fileIcon}>
          <Icon name="film" size={24} />
        </span>
        <div className={s.cardTitle}>
          <div className={s.labels}>
            <span
              className={`${s.badge} ${cluster.kind === "exact" ? s.sage : s.amber}`}
            >
              {KINDS[cluster.kind] || "Duplicate group"}
            </span>
            <span>{cluster.copies} catalogued copies</span>
          </div>
          <h2 id={`${detailsId}-title`}>
            {cluster.name || "Unnamed file group"}
          </h2>
          <p>
            {formatBytes(amount(cluster.sizeGB) * 1024 ** 3)} per copy ·{" "}
            {cluster.project && cluster.project !== "—"
              ? DB.projectById[cluster.project]?.name || "Linked project"
              : "No project linked"}
          </p>
        </div>
        <div className={s.groupSpace}>
          <strong>{formatBytes(amount(cluster.wastedBytes))}</strong>
          <span>Duplicate estimate</span>
        </div>
      </div>
      <div className={s.explanation}>
        <Icon
          name={cluster.kind === "exact" ? "shieldCheck" : "eye"}
          size={17}
        />
        <p>
          {cluster.kind === "exact"
            ? "Full-file hashes match. File protection and the keep copy still determine which copies can move."
            : cluster.kind === "likely"
              ? "Matching sampled hashes suggest these files may be copies. Their complete contents have not been verified as identical."
              : "This is a catalogue similarity or reuse suggestion. A full-file content match has not been verified."}
        </p>
      </div>
      <button
        type="button"
        className={s.compare}
        aria-expanded={expanded}
        aria-controls={detailsId}
        onClick={() => setExpanded((value) => !value)}
      >
        <Icon name="copy" size={17} />
        {expanded ? "Hide comparison" : "Compare locations"}
        <span>{locations.length} visible locations</span>
        <Icon name={expanded ? "chevD" : "chevR"} size={16} />
      </button>
      {expanded && (
        <div id={detailsId} className={s.comparison}>
          <p className={s.windowNote}>
            Up to 20 active locations per group. Only visible, selected copies
            can be queued.
          </p>
          {locations.map((location, index) => {
            const isKeep = location.fileId === cluster.recommendedKeepFileId;
            const allowed = eligible(cluster, location) && Boolean(keep);
            const isProtected = protectedLocation(location);
            return (
              <div
                key={location.fileId || `${location.path}-${index}`}
                className={`${s.location} ${isKeep ? s.keepLocation : ""}`}
              >
                <div className={s.locationHeading}>
                  <Icon name={isKeep ? "shieldCheck" : "drive"} size={18} />
                  <strong>{driveName(location)}</strong>
                  <span
                    className={`${s.badge} ${isKeep ? s.sage : isProtected ? s.amber : ""}`}
                  >
                    {isKeep
                      ? "Recommended keep"
                      : isProtected
                        ? location.tag
                        : "Review copy"}
                  </span>
                </div>
                <code>{location.path || "Path not reported"}</code>
                <FileLocationActions location={location} toast={toast} />
                <div className={s.locationFooter}>
                  <span>{formatBytes(amount(location.sizeBytes))}</span>
                  {allowed ? (
                    <label className={s.selectCopy}>
                      <input
                        type="checkbox"
                        aria-label={`Select ${location.path} for quarantine`}
                        checked={Boolean(selection[location.fileId!])}
                        disabled={!canRequest || busy || actionBusy}
                        onChange={(event) => {
                          if (!permission.current || pending.current) return;
                          setSelection((current) => ({
                            ...current,
                            [location.fileId!]: event.target.checked,
                          }));
                        }}
                      />
                      Select for quarantine
                    </label>
                  ) : (
                    <span>{isKeep ? "Retained in place" : "Review only"}</span>
                  )}
                </div>
                {isProtected && !isKeep && (
                  <p className={s.protectionNote}>
                    Protected flags, risk or path rules block file moves. “
                    {location.tag?.replace(/^protected\s*/i, "") || "Unknown"}”
                    is the stored classification; an unknown classification does
                    not remove protection.
                  </p>
                )}
              </div>
            );
          })}
          {!locations.length && (
            <p className={s.windowNote}>
              No active locations are available in this result. Refresh analysis
              before acting.
            </p>
          )}
          {cluster.fingerprint && (
            <details className={s.fingerprint}>
              <summary>View matching fingerprint</summary>
              <code>{cluster.fingerprint}</code>
            </details>
          )}
          <p className={s.keepCaution}>
            Recommended keep is a catalogue ranking. It does not confirm a
            verified backup or that a drive is currently connected.
          </p>
        </div>
      )}
      {error && !snapshot && (
        <div className={s.cardError} role="alert">
          {error}
        </div>
      )}
      <div className={s.cardActions}>
        <div>
          <strong>
            {selected.length} selected ·{" "}
            {formatBytes(
              selected.reduce((sum, file) => sum + amount(file.sizeBytes), 0),
            )}
          </strong>
          <p>{reason}</p>
        </div>
        <button
          type="button"
          className={s.primary}
          disabled={
            !canRequest ||
            busy ||
            actionBusy ||
            !keep ||
            selected.length === 0 ||
            cluster.risk === "danger"
          }
          onClick={review}
        >
          <Icon name="shield" size={16} />
          Review quarantine
        </button>
      </div>
      <div className={s.decisions}>
        <span>
          Keeping both? These choices change the group status and leave every
          file in place.
        </span>
        <div>
          <button
            type="button"
            disabled={!canRequest || busy || actionBusy}
            onClick={() => mark("ignored")}
          >
            Ignore
          </button>
          <button
            type="button"
            disabled={!canRequest || busy || actionBusy}
            onClick={() => mark("resolved")}
          >
            Intentional
          </button>
        </div>
      </div>
      {snapshot && (
        <ApprovalDialog
          snapshot={snapshot}
          busy={busy}
          canRequest={canRequest && !actionBusy}
          error={error}
          onClose={() => {
            if (!pending.current) {
              setSnapshot(null);
              setError("");
            }
          }}
          onConfirm={queue}
        />
      )}
    </article>
  );
}

export function V2DuplicateCenter({
  go,
  toast,
  requestAnalysis,
  actionBusy = false,
  canRequest = false,
  driveId,
}: V2DuplicateCenterProps) {
  const [query, setQuery] = useState(""),
    [kind, setKind] = useState("all"),
    [risk, setRisk] = useState("all"),
    [scope, setScope] = useState("all");
  const [operations, setOperations] = useState<Operation[]>([]),
    [error, setError] = useState("");
  const [analysisPending, setAnalysisPending] = useState(false);
  const pending = useRef(false),
    permission = useRef(canRequest && !actionBusy);
  permission.current = canRequest && !actionBusy;
  const selectedDrive = driveId && Object.hasOwn(DB.driveById, driveId) ? DB.driveById[driveId] : undefined;
  // Filter groups, never their locations: the keeper may be on another drive.
  // An unavailable drive must not silently expand to the whole workspace.
  const groups = (DB.duplicates as Cluster[]).filter((group) =>
    !driveId || (selectedDrive && group.locations?.some((location) => location.drive === driveId)),
  );
  const filtered = filterClusters(groups, query, kind, risk, scope).filter(
    (group) => !operations.some((operation) => operation.groupId === group.id),
  );
  const exact = groups.filter((group) => group.kind === "exact").length;
  const review = groups.filter(
    (group) => group.kind !== "exact" || group.risk !== "safe",
  ).length;
  async function refresh() {
    if (!permission.current || pending.current) return;
    pending.current = true;
    setAnalysisPending(true);
    setError("");
    try {
      await requestAnalysis();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      pending.current = false;
      setAnalysisPending(false);
    }
  }
  return (
    <section className={s.page} aria-labelledby="v2-duplicates-title">
      <header className={s.header}>
        <div>
          <p className={s.eyebrow}>MAINTENANCE / DUPLICATES</p>
          <h1 id="v2-duplicates-title">Duplicate review</h1>
          <p className={s.description}>
            Compare the copies. Keep the right one. Approve each move.
          </p>
        </div>
        <button
          type="button"
          className={s.secondary}
          disabled={!canRequest || actionBusy || analysisPending}
          aria-busy={analysisPending}
          onClick={refresh}
        >
          <Icon name="rotate" size={16} />
          {actionBusy || analysisPending ? "Requesting…" : "Refresh analysis"}
        </button>
      </header>
      <div className={s.driveScope}>
        <label className={s.filter}>
          Drive
          <select
            aria-label="Filter duplicates by drive"
            value={driveId || ""}
            onChange={(event) => go("duplicates", event.target.value ? { id: event.target.value } : {})}
          >
            <option value="">All drives</option>
            {driveId && !selectedDrive && <option value={driveId}>Drive unavailable</option>}
            {DB.drives.map((drive) => <option key={drive.id} value={drive.id}>{drive.name}</option>)}
          </select>
        </label>
        {driveId && <button type="button" className={s.secondary} onClick={() => go("duplicates")}>Show all drives</button>}
        {driveId && <p className={s.description} role="status">{selectedDrive
          ? `Showing groups with a displayed copy on ${selectedDrive.name}. Matching copies on other drives and the recommended keep copy remain visible.`
          : "This drive is unavailable in this workspace. Choose another drive or show all drives."}</p>}
      </div>
      {error && (
        <div className={s.error} role="alert">
          {error}
        </div>
      )}
      <div className={s.window}>
        <Icon name="eye" size={17} />
        <p>
          This view covers the latest query window of up to{" "}
          <strong>100 open groups</strong>, ranked by duplicate bytes. Counts
          and estimates below are for these groups, not the full catalogue.
          {driveId && " The drive filter checks the displayed locations (up to 20 per group), so other matching groups or copies may be outside this window."}
        </p>
      </div>
      <div className={s.stats}>
        <div>
          <span>Groups in this window</span>
          <strong>
            {groups.length}
            <small> / 100</small>
          </strong>
        </div>
        <div>
          <span>Exact matches</span>
          <strong>
            {exact}
            <small> groups</small>
          </strong>
        </div>
        <div>
          <span>Review or protected</span>
          <strong>
            {review}
            <small> groups</small>
          </strong>
        </div>
        <div>
          <span>Duplicate byte estimate</span>
          <strong>
            {formatBytes(
              groups.reduce((sum, group) => sum + amount(group.wastedBytes), 0),
            )}
          </strong>
          <small>Subject to protection and verification</small>
        </div>
      </div>
      <div className={s.toolbar}>
        <label className={s.search}>
          <Icon name="search" size={17} />
          <input
            type="search"
            aria-label="Search duplicate groups"
            placeholder="Find a file, drive or path…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label className={s.filter}>
          Match
          <select
            aria-label="Filter duplicate match"
            value={kind}
            onChange={(event) => setKind(event.target.value)}
          >
            {[
              ["all", "All matches"],
              ["exact", "Exact"],
              ["likely", "Likely"],
              ["same_name", "Same name"],
              ["stock_reuse", "Stock reuse"],
            ].map(([value, label]) => (
              <option value={value} key={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className={s.filter}>
          Risk
          <select
            aria-label="Filter duplicate risk"
            value={risk}
            onChange={(event) => setRisk(event.target.value)}
          >
            <option value="all">Any risk</option>
            <option value="safe">Safe to review</option>
            <option value="review">Needs review</option>
            <option value="danger">Protected</option>
          </select>
        </label>
        <label className={s.filter}>
          Location
          <select
            aria-label="Filter duplicate location"
            value={scope}
            onChange={(event) => setScope(event.target.value)}
          >
            <option value="all">All locations</option>
            <option value="drives">Across drives</option>
            <option value="project">Linked project</option>
            <option value="cloud">Cloud copies</option>
          </select>
        </label>
      </div>
      <div className={s.resultHeading}>
        <span>
          {filtered.length} matching{" "}
          {filtered.length === 1 ? "group" : "groups"}
        </span>
        <span>File moves require your approval</span>
      </div>
      {operations.map((operation) => (
        <JobProgress key={operation.groupId} operation={operation} go={go} />
      ))}
      <div className={s.groups}>
        {filtered.map((cluster) => (
          <DuplicateCard
            key={cluster.id}
            cluster={cluster}
            canRequest={canRequest}
            actionBusy={actionBusy}
            toast={toast}
            onQueued={(operation) =>
              setOperations((current) => [
                ...current.filter((item) => item.groupId !== operation.groupId),
                operation,
              ])
            }
          />
        ))}
      </div>
      {!filtered.length && (
        <div className={s.empty}>
          <span className={s.emptyIcon}>
            <Icon name={groups.length ? "search" : "copy"} size={29} />
          </span>
          <h2>
            {groups.length
              ? "No groups match these filters"
              : driveId && !selectedDrive ? "Drive unavailable" : driveId ? "No displayed groups match this drive" : "No open duplicate groups in this window"}
          </h2>
          <p>
            {groups.length
              ? "Try a different file name, match type or location."
              : "An empty window does not prove the full catalogue has no duplicates. Check analysis status and scan coverage."}
          </p>
          {groups.length > 0 && (
            <button
              type="button"
              className={s.secondary}
              onClick={() => {
                setQuery("");
                setKind("all");
                setRisk("all");
                setScope("all");
              }}
            >
              Clear filters
            </button>
          )}
        </div>
      )}
      {!canRequest && (
        <p className={s.windowNote}>
          Your workspace role has read-only access to this review.
        </p>
      )}
    </section>
  );
}
