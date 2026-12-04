"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "convex/react";
import { api } from "@/convexApi";
import { Icon } from "./icons";
import { makeScanTracker, safeTrackerFailureReason, type ScanTrackerInput, type ScanTrackerModel, type TrackerAttempt, type TrackerDriveProgress, type TrackerStatus } from "@/lib/scan-tracker";
import s from "./scan-tracker.module.css";

type Callbacks = {
  canRequest?: boolean;
  busy?: boolean;
  onRequestScan?: () => void | Promise<unknown>;
  onRequestAnalysis?: () => void | Promise<unknown>;
  onNavigate?: (screen: string) => void;
};
export type ScanTrackerScreenProps = Omit<ScanTrackerInput, "now"> & Callbacks & { now?: number };
export type ScanTrackerViewProps = { model: ScanTrackerModel } & Callbacks;

const RELEASE = "https://github.com/DevFrmwrkd/driveos/releases";
const dateFormat = new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" });
const statusLabels: Record<TrackerStatus, string> = { loading: "Loading", idle: "Ready to scan", waiting: "Waiting", scanning: "Scanning", analyzing: "Analyzing", "needs-attention": "Needs attention", ready: "Successful" };
const dateValid = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8.64e15;
function Stamp({ value }: { value: number | null | undefined }) {
  return dateValid(value) ? <time dateTime={new Date(value).toISOString()}>{dateFormat.format(value)} PHT</time> : <span>Not reported</span>;
}
function Glyph({ name }: { name: string }) { return <span className={s.glyph} aria-hidden="true"><Icon name={name} size={16} /></span>; }
function Status({ status, label }: { status: TrackerStatus; label?: string }) { return <span className={s.status} data-status={status}>{label || statusLabels[status]}</span>; }
function rowIcon(row: TrackerDriveProgress) { return row.status === "completed" ? "checkCircle" : row.status === "scanning" ? "activity" : row.status === "waiting" ? "clock" : "alert"; }

function DriveRows({ rows }: { rows: TrackerDriveProgress[] }) {
  return <ul className={s.drives}>{rows.map((row, index) => {
    const reportedCount = row.evidence === "receipt" && row.status !== "unconfirmed" && row.completedAt !== null && row.filesScanned !== null;
    return <li className={s.drive} key={row.jobId || row.sessionId || `${row.machineId}:${row.driveId}:${index}`}>
      <div className={s.driveTitle}><Glyph name="drive" /><strong>{row.driveName}</strong></div>
      <span className={s.rowStatus} data-status={row.status}><Glyph name={rowIcon(row)} />{row.label}</span>
      <p className={s.owner}>{row.machineName}<span> · {row.agentVersion ? `Agent now ${row.agentVersion}` : "Current version not reported"}</span>{row.updateRequired && <span className={s.updateHint}> · update needed</span>}</p>
      <p className={s.rowDetail}>{row.detail}</p>
      {reportedCount && <p className={s.rowDetail}>{row.filesScanned!.toLocaleString("en-US")} files reported{row.errorsCount !== null ? ` · ${row.errorsCount === 0 ? "no scan errors" : `${row.errorsCount.toLocaleString("en-US")} scan error(s)`}` : ""}</p>}
      <p className={s.rowTime}>{row.jobId ? "Last request report" : "Last scan report"} · <Stamp value={row.updatedAt ?? row.completedAt ?? row.startedAt ?? row.requestedAt} />{row.agentLastSeenAt !== null && <span> · Agent last seen <Stamp value={row.agentLastSeenAt} /></span>}</p>
      {row.recovered && <p className={s.recovered}><Glyph name="check" />Recovery verified by current analysis</p>}
    </li>;
  })}</ul>;
}

function AttemptHistory({ attempt }: { attempt: TrackerAttempt }) {
  return <li className={s.historyItem}><details>
    <summary><div><strong>{attempt.source === "desktop" ? "Desktop attempt · one drive" : "Web scan attempt"}</strong><span><Stamp value={attempt.createdAt} /></span></div><Status status={attempt.recovered ? "ready" : attempt.status} label={attempt.recovered ? "Recovered later" : undefined} /><Glyph name="chevD" /></summary>
    <p className={s.historyDetail}>{attempt.recovered ? "The original failure stays in history. A clean scan and later current analysis confirmed recovery for the same drive." : attempt.detail}</p>
    <DriveRows rows={attempt.rows} />
  </details></li>;
}

/** Presentational tracker. Mutations are explicit callbacks owned by the shell. */
export function ScanTrackerView({ model, canRequest = false, busy = false, onRequestScan, onRequestAnalysis, onNavigate }: ScanTrackerViewProps) {
  const [actionBusy, setActionBusy] = useState(false);
  const [showUpdateHelp, setShowUpdateHelp] = useState(false);
  const [showDesktopHelp, setShowDesktopHelp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const actionLock = useRef(false);
  const rows = model.current?.rows || [];
  const relevantRows = [...rows, ...model.otherOpenRequests, ...model.otherAttentionRequests, ...model.agentReports];
  const updates = relevantRows.filter(row => row.updateRequired);
  const updateOwners = [...new Map(updates.map(row => [row.machineId || row.machineName, row.machineName])).values()];
  const unconfirmed = relevantRows.some(row => row.status === "unconfirmed");
  const open = [...rows, ...model.otherOpenRequests].some(row => row.status === "waiting" || row.status === "scanning");
  const analysisActive = model.analysis?.status === "queued" || model.analysis?.status === "running";
  const allScanned = Boolean(model.current?.completeWindow && rows.length && rows.every(row => row.scanCompleted && row.evidence === "receipt" && ["completed", "failed"].includes(row.status)));
  // Historical reports from another drive still need to be visible, but they
  // must not force a new disk scan or an unrelated agent update before an
  // analysis-only retry. An actually open job with unconfirmed execution is
  // different: keep waiting until its owning app confirms what happened.
  const openUnconfirmed = model.otherOpenRequests.some(row => row.status === "unconfirmed");
  const analysisRetry = allScanned && !open && !openUnconfirmed && !analysisActive && model.current?.status !== "ready";
  const locked = busy || actionBusy;
  const currentComplete = model.current?.status === "ready";

  useEffect(() => { setError(null); setNotice(null); setShowUpdateHelp(false); setShowDesktopHelp(false); }, [model.current?.id]);

  async function request(kind: "scan" | "analysis") {
    const callback = kind === "scan" ? onRequestScan : onRequestAnalysis;
    if (actionLock.current || locked || !canRequest || !callback || open || (kind === "scan" ? unconfirmed : !analysisRetry) || analysisActive || model.status === "loading" || model.current?.completeWindow === false) return;
    actionLock.current = true; setActionBusy(true); setError(null); setNotice(null);
    try {
      const result = await callback();
      if (typeof result === "string") setNotice(result);
      if (kind === "scan" && result && typeof result === "object" && "queued" in result && result.queued === 0)
        setNotice("No new scans were queued. Existing requests may still be waiting for their agents.");
      if (kind === "analysis" && result && typeof result === "object" && "message" in result && typeof result.message === "string")
        setNotice(result.message);
    } catch (failure: unknown) {
      const value = failure as { data?: unknown; message?: unknown } | null;
      setError(safeTrackerFailureReason(typeof value?.data === "string" ? value.data : value?.message,
        "The request could not be sent. Check the connection and try again."));
    } finally { actionLock.current = false; setActionBusy(false); }
  }

  let primary: { label: string; disabled: boolean; run: () => void };
  if (model.status === "ready") primary = { label: "Duplicate Center", disabled: !onNavigate, run: () => onNavigate?.("duplicates") };
  else if (analysisRetry) primary = { label: "Re-run analysis", disabled: !canRequest || !onRequestAnalysis || locked, run: () => { void request("analysis"); } };
  else if (updates.length) primary = { label: showUpdateHelp ? "Hide update guide" : "Update to 1.2.6", disabled: false, run: () => setShowUpdateHelp(value => !value) };
  else if (model.status === "loading") primary = { label: "Loading progress…", disabled: true, run() {} };
  else if (analysisActive) primary = { label: model.analysis?.status === "queued" ? "Analysis queued" : "Analysis in progress", disabled: true, run() {} };
  else if (open) primary = { label: rows.some(row => row.status === "scanning") ? "Scan in progress" : "Scan requests queued", disabled: true, run() {} };
  else if (unconfirmed) primary = { label: showDesktopHelp ? "Hide desktop guide" : "Check desktop app", disabled: false, run: () => setShowDesktopHelp(value => !value) };
  else if (model.current?.completeWindow === false) primary = { label: "History incomplete", disabled: true, run() {} };
  else primary = { label: locked ? "Sending request…" : "Scan & Analyze", disabled: !canRequest || !onRequestScan || locked, run: () => { void request("scan"); } };

  const verified = model.current?.verifiedAt ?? model.verifiedAt;
  const currentAnalysisVerified = model.analysisCurrent && (!model.current || model.current.verifiedAt !== null);
  const lastValidation = model.analysis?.validatedAt ?? model.analysis?.completedAt;
  const newerDesktopReport = model.agentReports.some(row => row.startedAt !== null &&
    row.startedAt > (model.current?.createdAt ?? 0) && !rows.some(current => current.sessionId === row.sessionId));
  const showDesktopExpanded = model.current === null || newerDesktopReport;
  const stageIcon = (state: string) => state === "done" ? "checkCircle" : state === "blocked" ? "alert" : state === "active" ? "activity" : "clock";
  const desktopGuide = showDesktopHelp && <section className={s.updateGuide} aria-label="Check desktop scan status"><h3>Confirm the scan on the owning computer</h3><ol><li>Open DriveOS on the computer listed for the drive.</li><li>If a scan is active, let it finish. Keep its drive connected.</li><li>If the app is idle, click Scan &amp; Analyze once inside the desktop app. Its new completed report will appear here.</li></ol><p className={s.sectionNote}>An unfinished older report does not prove a scan is still running. Opening this guide does not start another scan.</p></section>;
  const desktopReports = <><p className={s.sectionNote}>Latest reports from each drive’s agent. An unfinished report does not prove a scan is still active. A desktop attempt covers only its reported drive.</p>{model.status === "ready" && model.agentReports.some(row => row.status === "unconfirmed") && <div className={s.reportHelp}><button type="button" className={s.secondary} onClick={() => setShowDesktopHelp(value => !value)}>{showDesktopHelp ? "Hide desktop guide" : "Check desktop app"}</button></div>}{model.status === "ready" && desktopGuide}<DriveRows rows={model.agentReports} /></>;

  return <section className={s.tracker} aria-label="Scan & Analyze tracker">
    <header className={s.pageHeading}><div><p className={s.eyebrow}>Maintenance / Scan tracking</p><h1>Scan &amp; Analyze</h1><p className={s.intro}>Follow each drive from scan request to verified analysis. Scanning and tagging happen automatically.</p></div><Status status={model.status} /></header>
    <div className={s.panel}>
      <div className={s.attemptHeading}><div><p className={s.eyebrow}>{model.current ? "Current attempt" : "Scan progress"}</p><h2>{model.current ? model.current.source === "desktop" ? "Desktop Scan & Analyze · one drive" : "Web Scan & Analyze" : "Ready when you are"}</h2></div>{model.current && <span className={s.timestamp}><Stamp value={model.current.createdAt} /></span>}</div>
      {model.current?.grouping === "legacy" && <p className={s.sectionNote}>This older attempt is grouped by its request time. New requests are tracked as a separate batch.</p>}
      {model.current && newerDesktopReport && <p className={s.sectionNote}>A newer desktop scan report is shown below. It is tracked separately from this web request.</p>}
      <ol className={s.stages} aria-label="Scan and analysis stages">{model.stages.map(stage => <li key={stage.id} className={s.stage} data-stage={stage.status}><strong><Glyph name={stageIcon(stage.status)} />{stage.label}</strong><span>{stage.detail}</span></li>)}</ol>
      <div className={s.summary}>
        <div role="status" aria-live="polite" aria-atomic="true" className={s.summaryCopy}>
          <h3>{model.title}</h3><p>{model.detail}</p>
          {currentAnalysisVerified && dateValid(verified) ? <p className={s.freshness} data-current="true">Analysis verified current · <Stamp value={verified} /></p> : model.analysis && <p className={s.freshness}>{model.current ? "This attempt’s analysis is not verified yet" : "Results are not verified current"}{dateValid(lastValidation) && <> · Last analysis report <Stamp value={lastValidation} /></>}</p>}
          {notice && <p>{notice}</p>}
        </div>
        <div className={s.actions}>
          <button type="button" className={s.primary} disabled={primary.disabled} onClick={primary.run}>{primary.label}</button>
          {analysisRetry && updates.length > 0 && <button type="button" className={s.secondary} onClick={() => setShowUpdateHelp(value => !value)}>{showUpdateHelp ? "Hide update guide" : "Update to 1.2.6"}</button>}
          {analysisRetry && unconfirmed && <button type="button" className={s.secondary} onClick={() => setShowDesktopHelp(value => !value)}>{showDesktopHelp ? "Hide desktop guide" : "Check desktop app"}</button>}
          {model.status === "ready" && onNavigate && <button type="button" className={s.secondary} onClick={() => onNavigate("cleanup")}>Cleanup</button>}
        </div>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}
      {!canRequest && <p className={s.sectionNote}>Your workspace role can review progress. An editor or administrator can request scans and analysis.</p>}
      {unconfirmed && model.status !== "ready" && <p className={s.sectionNote}>Check the owning desktop app before starting another scan. Execution cannot be confirmed from the available reports.</p>}
      {showUpdateHelp && updates.length > 0 && <section className={s.updateGuide} aria-label="Update DriveOS agent"><h3>Update on {updateOwners.join(", ")}</h3><ol><li>Check the desktop app and let confirmed scans finish before quitting it.</li><li>Quit DriveOS, install version 1.2.6, and reopen it. Keep your existing profile and tracked folders.</li><li>When the app is connected and idle, click Scan &amp; Analyze once inside the desktop app. Follow its new report here.</li></ol><div className={s.downloads}><a href={`${RELEASE}/download/desktop-v1.2.6/DriveOS-Agent-win.exe`} target="_blank" rel="noopener noreferrer">Windows download<Glyph name="external" /></a><a href={`${RELEASE}/download/desktop-v1.2.6/DriveOS-Agent-mac.dmg`} target="_blank" rel="noopener noreferrer">Mac download<Glyph name="external" /></a><a href={`${RELEASE}/tag/desktop-v1.2.6`} target="_blank" rel="noopener noreferrer">Release instructions<Glyph name="external" /></a></div></section>}
      {model.status !== "ready" && desktopGuide}
      {rows.length > 0 && <section aria-label="Current attempt drive progress"><div className={s.sectionHeading}><h3>Drive progress</h3><span>{model.completedDrives} of {model.totalDrives} drive(s) finished</span></div><DriveRows rows={rows} />{currentComplete && <p className={s.sectionNote}>This attempt is verified. Zero duplicate groups or cleanup candidates can also be a successful result.</p>}</section>}
      {model.otherOpenRequests.length > 0 && <section className={s.separated} aria-label="Other open scan requests"><div className={s.sectionHeading}><h3>Other open requests</h3><span>{model.otherOpenRequests.length} request(s)</span></div><p className={s.sectionNote}>These requests belong to earlier attempts and are still waiting or have unconfirmed execution.</p><DriveRows rows={model.otherOpenRequests} /></section>}
      {model.otherAttentionRequests.length > 0 && <section className={s.separated} aria-label="Other requests needing attention"><h3>Other drives need attention</h3><p className={s.sectionNote}>A successful scan of another drive does not resolve these requests.</p><DriveRows rows={model.otherAttentionRequests} /></section>}
      {model.agentReports.length > 0 && (showDesktopExpanded ? <section className={s.separated} aria-label="Latest desktop reports"><h3>Latest desktop reports</h3>{desktopReports}</section> : <details className={s.details}><summary><span><Glyph name="server" />Latest desktop reports ({model.agentReports.length})</span><Glyph name="chevD" /></summary>{desktopReports}</details>)}
      {model.history.length > 0 && <details className={s.details}><summary><span><Glyph name="clock" />Earlier attempts ({model.history.length})</span><Glyph name="chevD" /></summary><p className={s.sectionNote}>Historical failures stay here. The current attempt’s status is shown above.</p><ol className={s.history}>{model.history.map(attempt => <AttemptHistory key={attempt.id} attempt={attempt} />)}</ol></details>}
      {(model.windows.jobsLimited || model.windows.scansLimited) && <p className={s.sectionNote}>Older records may be outside this recent history window. An incomplete attempt is never marked successful.</p>}
      <footer className={s.footer}><Glyph name="shieldCheck" /><span>Files stay in place. Moving or deleting requires your approval.</span></footer>
    </div>
  </section>;
}

/** Reuses scoped shell data; only missing linked receipts need bounded point reads. */
export function ScanTrackerScreen({ tenantId, jobs, scans, drives, agents, analysis, loading = false, windows, now, ...callbacks }: ScanTrackerScreenProps) {
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => { setClock(Date.now()); const timer = window.setInterval(() => setClock(Date.now()), 30_000); return () => window.clearInterval(timer); }, [tenantId]);
  const missingJobs = useMemo(() => {
    if (loading || !tenantId) return [];
    const present = new Set(scans.filter(scan => scan.tenantId === tenantId).map(scan => scan._id));
    return [...new Set(jobs.filter(job => job.tenantId === tenantId && job.action === "scan" && [job.result?.sessionId, job.result?.scanSessionId].some(id => typeof id === "string" && Boolean(id) && !present.has(id))).map(job => job._id))].slice(0, 200);
  }, [tenantId, jobs, scans, loading]);
  const receipts = useQuery(api.scans.receiptsForJobs, missingJobs.length ? { jobIds: missingJobs } : "skip");
  const combinedScans = useMemo(() => [...new Map([...scans, ...(receipts || [])].map(scan => [scan._id, scan])).values()], [scans, receipts]);
  // New subscription reports can arrive between interval ticks. Compare their
  // timestamps with this render's clock, not a clock captured 30 seconds ago.
  const observedNow = now ?? Date.now();
  const model = useMemo(() => makeScanTracker({ tenantId, jobs, scans: combinedScans, drives, agents, analysis, loading: loading || (missingJobs.length > 0 && receipts === undefined), now: observedNow, windows: { jobsLimited: windows?.jobsLimited ?? jobs.length >= 200, scansLimited: windows?.scansLimited ?? scans.length >= 50 } }), [tenantId, jobs, combinedScans, drives, agents, analysis, loading, missingJobs.length, receipts, observedNow, clock, windows, scans.length]);
  return <ScanTrackerView key={tenantId || "no-workspace"} model={model} {...callbacks} />;
}
