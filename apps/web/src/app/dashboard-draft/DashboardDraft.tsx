"use client";

import { useEffect, useRef, useState } from "react";
import Icon, { DriveOSMark, type IconName } from "./DraftIcon";
import type { DashboardModel, LiveDrive as Drive } from "../v2/live-model";
import LiveDetails from "./LiveDetails";
import s from "./dashboard-draft.module.css";

type Panel =
  | "scan"
  | "queue"
  | "analysis"
  | "agents"
  | "history"
  | "notifications"
  | "cleanup"
  | "archive"
  | Drive["id"]
  | null;
type DriveFilter = "all" | "capacity" | "scanning";
const timeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Manila",
  hour: "numeric",
  minute: "2-digit",
});
const time = (value: string) => timeFormat.format(new Date(value));
function age(value: string, now: string) {
  const minutes = Math.max(
    0,
    Math.floor((Date.parse(now) - Date.parse(value)) / 60_000),
  );
  if (minutes < 1) return "Just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1_440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1_440) + "d ago";
}
const utilization = (drive: Drive) =>
  drive.capacityTB > 0
    ? Math.min(100, (drive.usedTB / drive.capacityTB) * 100)
    : 0;
function space(value: number) {
  if (value >= 1) return value.toFixed(2) + " TiB";
  const gb = value * 1_024;
  return gb >= 1 ? gb.toFixed(1) + " GiB" : (gb * 1_024).toFixed(0) + " MiB";
}
function Status({
  tone = "muted",
  children,
  dot = true,
}: {
  tone?: "green" | "amber" | "blue" | "muted";
  children: React.ReactNode;
  dot?: boolean;
}) {
  return (
    <span className={s.status + " " + s[tone]}>
      {dot ? <span className={s.statusDot} /> : null}
      {children}
    </span>
  );
}
function SmallHeading({
  children,
  icon,
}: {
  children: React.ReactNode;
  icon?: IconName;
}) {
  return (
    <div className={s.smallHeading}>
      {icon ? <Icon name={icon} size={16} /> : null}
      {children}
    </div>
  );
}
function CapacityBar({ drive }: { drive: Drive }) {
  const percent = utilization(drive);
  if (drive.capacityTB <= 0) return null;
  return (
    <div
      className={s.capacityTrack}
      role="meter"
      aria-label={drive.name + " capacity used"}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(percent)}
    >
      <span
        className={
          percent >= 98
            ? s.capacityCritical
            : percent >= 90
              ? s.capacityWarning
              : s.capacityNormal
        }
        style={{ width: percent + "%" }}
      />
    </div>
  );
}

type Props = {
  data: DashboardModel;
  mode: "live";
  embedded?: boolean;
  initialPanel?: "scan" | null;
  scanRequestKey?: number;
  onNavigate?: (screen: string, params?: { id?: string }) => void;
  canRequest?: boolean;
  onRequestScans?: (ids: string[]) => Promise<string>;
  onRequestAnalysis?: () => Promise<string>;
  onSignOut?: () => Promise<void>;
};
export default function DashboardDraft({
  data,
  embedded = false,
  initialPanel = null,
  scanRequestKey = 0,
  onNavigate,
  canRequest = false,
  onRequestScans,
  onRequestAnalysis,
  onSignOut,
}: Props) {
  const {
    drives: DRIVES,
    agents: AGENTS,
    activity: ACTIVITY,
    queue,
    analysis,
  } = data;
  const agentById = new Map(AGENTS.map((agent) => [agent.id, agent]));
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const actionPending = useRef(false);
  const [panel, setPanel] = useState<Panel>(initialPanel);
  const [filter, setFilter] = useState<DriveFilter>("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("used");
  const [activityTab, setActivityTab] = useState("all");
  const [showAll, setShowAll] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const [mobileMenu, setMobileMenu] = useState(false);
  const [activeNav, setActiveNav] = useState("overview");
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const drivesSection = useRef<HTMLElement>(null);

  useEffect(() => {
    if (initialPanel) setPanel(initialPanel);
  }, [initialPanel, scanRequestKey]);
  useEffect(() => {
    setActionError("");
    if (panel && !dialog.current?.open) dialog.current?.showModal();
    if (!panel && dialog.current?.open) dialog.current.close();
  }, [panel]);
  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(""), 5_000);
    return () => window.clearTimeout(timeout);
  }, [notice]);
  useEffect(() => {
    if (embedded) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        drivesSection.current?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
        search.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [embedded]);

  const used = DRIVES.reduce((sum, drive) => sum + drive.usedTB, 0);
  const capacity = DRIVES.reduce((sum, drive) => sum + drive.capacityTB, 0);
  const nearFull = DRIVES.filter((drive) => utilization(drive) >= 90);
  const activeDrives = DRIVES.filter(
    (drive) => drive.scanStatus === "scanning",
  );
  const freshAgents = AGENTS.filter((agent) => agent.connected);
  const waiting = queue.filter((job) => job.status === "queued");
  const unconfirmed = DRIVES.filter(
    (drive) => drive.scanStatus === "unconfirmed",
  );
  const currentDrive = activeDrives[0];
  const eligibleIds = selected.filter(
    (id) =>
      DRIVES.some(
        (drive) =>
          drive.id === id &&
          drive.scannable &&
          !["scanning", "unconfirmed"].includes(drive.scanStatus),
      ) && !queue.some((job) => job.driveId === id),
  );
  const percentUsed = capacity > 0 ? Math.min(100, (used / capacity) * 100) : 0;
  const free = DRIVES.reduce((sum, drive) => sum + drive.freeTB, 0);
  const analysisLabel = analysis.resultsCurrent
    ? "Analysis is current"
    : {
        idle: "Awaiting analysis",
        queued: "Analysis queued",
        running: "Analysis running",
        failed: "Analysis needs attention",
        stale: "Analysis needs a refresh",
        completed: "Analysis completed",
      }[analysis.status];
  const analysisDetail = analysis.resultsCurrent
    ? onNavigate
      ? "Review the current duplicate and cleanup results in this workspace."
      : "View the current duplicate and cleanup results in V1."
    : analysis.status === "failed"
      ? "The last analysis attempt failed. Open details to review the error."
      : analysis.status === "running" || analysis.status === "queued"
        ? "Drive scanning and workspace analysis have separate statuses."
        : "Fresh results are not available yet. Empty results do not prove there is nothing to find.";
  const filteredDrives = DRIVES.filter((drive) => {
    const needle = query.trim().toLowerCase();
    const matchesSearch =
      !needle ||
      [drive.name, drive.path, agentById.get(drive.agentId)?.name || ""].some(
        (value) => value.toLowerCase().includes(needle),
      );
    return (
      matchesSearch &&
      (filter === "all" ||
        (filter === "capacity"
          ? utilization(drive) >= 90
          : drive.scanStatus === "scanning"))
    );
  }).sort((a, b) =>
    sort === "free"
      ? a.freeTB - b.freeTB
      : sort === "name"
        ? a.name.localeCompare(b.name)
        : b.usedTB - a.usedTB,
  );
  const displayedDrives = showAll ? filteredDrives : filteredDrives.slice(0, 5);
  const recentActivity = ACTIVITY.filter(
    (event) => activityTab === "all" || event.kind === "scan_completed",
  ).slice(0, 5);
  const selectedDrive = DRIVES.find((drive) => drive.id === panel);
  const title =
    selectedDrive?.name ||
    (
      {
        scan: "Scan & analyze",
        queue: "Scan queue",
        analysis: "Analysis status",
        agents: "Agent connections",
        history: "Job history",
        notifications: "Needs attention",
        cleanup: "Cleanup recommendations",
        archive: "Archive workspace",
      } as Record<string, string>
    )[panel || ""] ||
    "";

  function navigate(id: string) {
    setActiveNav(id);
    setMobileMenu(false);
    if (id === "cleanup" || id === "archive" || id === "duplicates") {
      if (onNavigate) {
        onNavigate(id);
        return;
      }
      window.location.assign("/#" + id);
      return;
    }
    if (id === "agents" || id === "history" || id === "analysis") {
      setActionError("");
      setPanel(id);
      return;
    }
    document
      .getElementById(id)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function reviewCapacity() {
    setFilter("capacity");
    setShowAll(true);
    navigate("drives");
  }
  async function submitAction(action: (() => Promise<string>) | undefined) {
    if (!action || !canRequest || actionPending.current) return;
    actionPending.current = true;
    setBusy(true);
    setActionError("");
    try {
      const message = await action();
      setSelected([]);
      setPanel(null);
      setNotice(message);
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : "The request could not finish.",
      );
    } finally {
      actionPending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className={s.shell + (embedded ? " " + s.embedded : "")}>
      {!embedded ? (
        <>
          <a href="#overview" className={s.skip}>
            Skip to dashboard
          </a>
          <aside
            className={s.sidebar + (mobileMenu ? " " + s.sidebarOpen : "")}
          >
            <a
              className={s.brand}
              href="#overview"
              onClick={() => navigate("overview")}
            >
              <DriveOSMark />
              <span>
                Drive<span className={s.brandOS}>OS</span>
                <small>STORAGE, IN ORDER.</small>
              </span>
            </a>
            <div className={s.workspace}>
              <span className={s.workspaceAvatar}>
                {data.workspaceName.slice(0, 1)}
              </span>
              <span>
                <strong>{data.workspaceName}</strong>
                <small>Team workspace</small>
              </span>
              <span className={s.workspaceGlyph}>⌘</span>
            </div>
            <div className={s.navLabel}>WORKSPACE</div>
            <nav aria-label="Main navigation">
              {(
                [
                  ["overview", "grid", "Overview"],
                  ["drives", "drive", "Drives"],
                  ["activity", "activity", "Activity"],
                  ["agents", "agents", "Agents"],
                ] as [string, IconName, string][]
              ).map(([id, icon, label]) => (
                <button
                  key={id}
                  className={
                    s.navItem + (activeNav === id ? " " + s.navActive : "")
                  }
                  aria-current={activeNav === id ? "page" : undefined}
                  onClick={() => navigate(id)}
                >
                  <Icon name={icon} size={18} />
                  <span>{label}</span>
                  {id === "drives" ? (
                    <span className={s.navCount}>{DRIVES.length}</span>
                  ) : null}
                  {id === "agents" ? <span className={s.onlineDot} /> : null}
                </button>
              ))}
            </nav>
            <div className={s.navLabel}>MAINTENANCE</div>
            <nav aria-label="Maintenance navigation">
              {(
                [
                  ["duplicates", "copy", "Duplicates"],
                  ["cleanup", "broom", "Cleanup"],
                  ["archive", "archive", "Archive"],
                ] as [string, IconName, string][]
              ).map(([id, icon, label]) => (
                <button
                  key={id}
                  className={s.navItem}
                  onClick={() => navigate(id)}
                >
                  <Icon name={icon} size={18} />
                  <span>{label}</span>
                </button>
              ))}
            </nav>
            <div className={s.sidebarBottom}>
              <button
                className={s.agentHealth}
                onClick={() => setPanel("agents")}
              >
                <span className={s.onlineDot} />
                <span>
                  <strong>{freshAgents.length} agents seen recently</strong>
                  <small>Based on recent agent registrations</small>
                </span>
                <Icon name="chevron" size={15} />
              </button>
              <button
                className={s.historyButton}
                onClick={() => setPanel("history")}
              >
                <Icon name="clock" size={17} />
                Job history
                <Icon name="chevron" size={14} />
              </button>
              <div className={s.profile}>
                <span className={s.avatar}>{data.member.initials}</span>
                <span>
                  <strong>{data.member.name}</strong>
                  <small>{data.member.role.replaceAll("_", " ")}</small>
                </span>
                <button
                  className={s.iconButton}
                  aria-label="Sign out"
                  onClick={() => {
                    void onSignOut?.().catch(() =>
                      setNotice("Sign out failed. Please retry."),
                    );
                  }}
                >
                  <Icon name="external" size={15} />
                </button>
              </div>
            </div>
          </aside>
        </>
      ) : null}

      <div className={embedded ? undefined : s.mainShell}>
        {!embedded ? (
          <header className={s.topbar}>
            <button
              className={s.mobileToggle}
              aria-label="Toggle navigation"
              aria-expanded={mobileMenu}
              onClick={() => setMobileMenu((value) => !value)}
            >
              <Icon name="menu" />
            </button>
            <div className={s.breadcrumb}>
              Workspace <Icon name="chevron" size={13} />
              <strong>Overview</strong>
            </div>
            <div className={s.topActions}>
              <span className={s.previewTag}>
                <span />
                V2 <b>Live workspace</b>
              </span>
              <a className={s.textButton} href="/">
                Open V1 <Icon name="external" size={13} />
              </a>
              <span className={s.topDivider} />
              <button
                className={s.iconButton}
                aria-label="View notifications"
                onClick={() => setPanel("notifications")}
              >
                <Icon name="bell" size={19} />
                <i />
              </button>
              <span className={s.avatarSmall}>{data.member.initials}</span>
            </div>
          </header>
        ) : null}

        <main className={s.main} id="overview">
          <div className={s.pageHeading}>
            <div>
              <div className={s.overline}>YOUR WORKSPACE AT A GLANCE</div>
              <h1>
                Storage overview<span>.</span>
              </h1>
              <p>A clearer view of your storage. A calmer way to manage it.</p>
            </div>
            <div className={s.headingActions}>
              <span className={s.snapshot}>
                <Icon name="clock" size={14} />
                Updated {time(data.now)} PHT
              </span>
              <button
                className={s.primaryButton}
                onClick={() => {
                  setSelected([]);
                  setActionError("");
                  setPanel("scan");
                }}
              >
                <Icon name="refresh" size={17} />
                Scan & analyze
              </button>
            </div>
          </div>

          <section className={s.metrics} aria-label="Workspace metrics">
            <div className={s.metric}>
              <div className={s.metricLabel}>
                Tracked storage
                <Icon name="drive" size={17} />
              </div>
              <div className={s.metricValue}>
                {used.toFixed(1)}
                <span>TiB</span>
              </div>
              <div className={s.metricFooter}>
                <span className={s.miniTrack}>
                  <span style={{ width: percentUsed + "%" }} />
                </span>
                {capacity > 0
                  ? percentUsed.toFixed(0) + "% of "
                  : "No reported capacity · "}
                {capacity.toFixed(1)} TiB
              </div>
            </div>
            <div className={s.metric}>
              <div className={s.metricLabel}>
                Available space
                <Icon name="folder" size={17} />
              </div>
              <div className={s.metricValue}>
                {free.toFixed(2)}
                <span>TiB</span>
              </div>
              <div className={s.metricFooter}>
                <span className={s.softDot} />
                Across {DRIVES.length} tracked drives
              </div>
            </div>
            <button
              className={s.metric + " " + s.metricClickable}
              onClick={reviewCapacity}
            >
              <div className={s.metricLabel}>
                Drives near capacity
                <Icon name="warning" size={17} />
              </div>
              <div className={s.metricValue}>
                {nearFull.length}
                <span className={s.metricDenominator}>/ {DRIVES.length}</span>
              </div>
              <div className={s.metricFooter + " " + s.amberText}>
                Over 90% used
                <Icon name="arrow" size={14} />
              </div>
            </button>
            <button
              className={s.metric + " " + s.metricClickable}
              onClick={() => setPanel("agents")}
            >
              <div className={s.metricLabel}>
                Agents seen recently
                <Icon name="agents" size={17} />
              </div>
              <div className={s.metricValue}>
                {freshAgents.length}
                <span className={s.metricDenominator}>/ {AGENTS.length}</span>
              </div>
              <div className={s.metricFooter}>
                <span className={s.onlineDot} />
                Reported within 5 minutes
                <Icon name="arrow" size={14} />
              </div>
            </button>
          </section>

          <div className={s.primaryGrid}>
            <section
              className={s.panel + " " + s.workPanel}
              aria-labelledby="work-title"
            >
              <div className={s.panelHeading}>
                <div>
                  <SmallHeading icon="activity">WORKFLOW</SmallHeading>
                  <h2 id="work-title">Work in progress</h2>
                </div>
                <Status
                  tone={
                    activeDrives.length
                      ? "green"
                      : unconfirmed.length
                        ? "amber"
                        : "muted"
                  }
                >
                  {activeDrives.length
                    ? activeDrives.length + " scan reports"
                    : unconfirmed.length
                      ? "Scan status unconfirmed"
                      : "No active scan reported"}
                </Status>
              </div>
              <div className={s.workGrid}>
                <div className={s.currentScan}>
                  <div className={s.workLabel}>
                    <Icon name={currentDrive ? "refresh" : "clock"} size={13} />
                    {currentDrive ? "RECENT SCAN EVIDENCE" : "SCAN STATUS"}
                    <span>{String(activeDrives.length).padStart(2, "0")}</span>
                  </div>
                  <div className={s.currentDrive}>
                    <div className={s.largeDriveIcon}>
                      <Icon name="drive" size={28} />
                    </div>
                    <div>
                      <h3>
                        {currentDrive?.name ||
                          (unconfirmed.length
                            ? "Awaiting confirmation"
                            : "No active scan reported")}
                      </h3>
                      <p>
                        {currentDrive
                          ? agentById.get(currentDrive.agentId)?.name ||
                            "Owning agent"
                          : "Agents report their scan status here."}
                      </p>
                    </div>
                  </div>
                  <div className={s.scanProgressMeta}>
                    <span>
                      {currentDrive?.scanningEvidence === "leased"
                        ? "Active job confirmed"
                        : currentDrive
                          ? "Scan reported by agent"
                          : unconfirmed.length + " unconfirmed scan states"}
                    </span>
                    <span>
                      {currentDrive?.currentScanStartedAt
                        ? "Session started " +
                          time(currentDrive.currentScanStartedAt)
                        : "No percentage reported"}
                    </span>
                  </div>
                  <p className={s.panelDescription}>
                    {currentDrive
                      ? "A recent agent report is available. Completion and total progress are not yet reported."
                      : "Open the queue to review waiting requests and scan states that need confirmation."}
                  </p>
                  <button
                    className={s.textButton}
                    onClick={() => setPanel(currentDrive?.id || "queue")}
                  >
                    {currentDrive ? "View scan details" : "Review scan queue"}
                    <Icon name="arrow" size={14} />
                  </button>
                </div>
                <div className={s.queueSummary}>
                  <div className={s.workLabel}>
                    <Icon name="clock" size={13} />
                    QUEUED<span>{String(waiting.length).padStart(2, "0")}</span>
                  </div>
                  <div className={s.queueDrive}>
                    <Icon name="drive" size={20} />
                    <strong>
                      {waiting.length === 1
                        ? DRIVES.find(
                            (drive) => drive.id === waiting[0].driveId,
                          )?.name || "Removed tracked drive"
                        : waiting.length
                          ? waiting.length + " drive requests"
                          : "No waiting requests"}
                    </strong>
                  </div>
                  <p>
                    Waiting for the owning agent.
                    <br />A queued request hasn’t started yet.
                  </p>
                  <div className={s.queueSince}>
                    <span className={s.smallDot} />
                    Oldest visible request ·{" "}
                    {waiting.length
                      ? age(waiting[0].requestedAt, data.now)
                      : "None"}
                  </div>
                  <button
                    className={s.textButton}
                    onClick={() => setPanel("queue")}
                  >
                    View queue
                    <Icon name="arrow" size={14} />
                  </button>
                </div>
              </div>
              <button
                className={s.analysisStrip}
                onClick={() => setPanel("analysis")}
              >
                <span className={s.analysisIcon}>
                  <Icon name="info" size={18} />
                </span>
                <span>
                  <strong>{analysisLabel}</strong>
                  <small>{analysisDetail}</small>
                </span>
                <Status
                  tone={
                    analysis.resultsCurrent
                      ? "green"
                      : analysis.status === "failed" ||
                          analysis.status === "stale"
                        ? "amber"
                        : "muted"
                  }
                  dot={false}
                >
                  {analysis.status}
                </Status>
                <Icon name="chevron" size={17} />
              </button>
            </section>

            <section
              className={s.panel + " " + s.attention}
              aria-labelledby="attention-title"
            >
              <div className={s.panelHeading}>
                <div>
                  <SmallHeading icon="warning">A LITTLE ATTENTION</SmallHeading>
                  <h2 id="attention-title">Make some room</h2>
                </div>
                <span className={s.countBadge}>{nearFull.length}</span>
              </div>
              <p className={s.panelDescription}>
                {nearFull.length
                  ? "These drives are getting close to full."
                  : "No tracked drives are above 90% of reported capacity."}
              </p>
              <div className={s.attentionList}>
                {[...nearFull]
                  .sort((a, b) => a.freeTB - b.freeTB)
                  .slice(0, 3)
                  .map((drive) => (
                    <button
                      key={drive.id}
                      className={s.attentionRow}
                      onClick={() => setPanel(drive.id)}
                    >
                      <span className={s.attentionIcon}>
                        <Icon name="drive" size={17} />
                      </span>
                      <span>
                        <strong>{drive.name}</strong>
                        <small>{space(drive.freeTB)} available</small>
                      </span>
                      <span className={s.utilization}>
                        {utilization(drive).toFixed(1)}%
                      </span>
                    </button>
                  ))}
              </div>
              <button
                className={s.outlineButton + " " + s.fullWidth}
                onClick={reviewCapacity}
              >
                Review all {nearFull.length} drives
                <Icon name="arrow" size={14} />
              </button>
            </section>
          </div>

          <div className={s.secondaryGrid}>
            <section
              className={s.panel + " " + s.drivesPanel}
              id="drives"
              ref={drivesSection}
              aria-labelledby="drives-title"
            >
              <div className={s.panelHeading}>
                <div>
                  <SmallHeading icon="drive">YOUR STORAGE</SmallHeading>
                  <h2 id="drives-title">
                    Tracked drives <span>{DRIVES.length}</span>
                  </h2>
                </div>
                <button
                  className={s.textButton}
                  onClick={() => {
                    setQuery("");
                    setFilter("all");
                    setShowAll(true);
                    setNotice("Showing all tracked drives in your workspace.");
                  }}
                >
                  View all drives
                  <Icon name="arrow" size={14} />
                </button>
              </div>
              <div className={s.driveToolbar}>
                <div className={s.tabs} aria-label="Filter drives">
                  {(
                    [
                      ["all", "All drives", DRIVES.length],
                      ["capacity", "Near capacity", nearFull.length],
                      ["scanning", "Scanning", activeDrives.length],
                    ] as const
                  ).map(([id, label, count]) => (
                    <button
                      key={id}
                      aria-pressed={filter === id}
                      className={filter === id ? s.tabActive : ""}
                      onClick={() => {
                        setFilter(id);
                        setShowAll(false);
                      }}
                    >
                      {label}
                      <span>{count}</span>
                    </button>
                  ))}
                </div>
                <div className={s.driveTools}>
                  <label className={s.search}>
                    <Icon name="search" size={15} />
                    <input
                      ref={search}
                      value={query}
                      onChange={(event) => {
                        setQuery(event.target.value);
                        setShowAll(true);
                      }}
                      placeholder="Find a drive..."
                      aria-label="Search drives"
                    />
                    {!embedded && <kbd>⌘ K</kbd>}
                  </label>
                  <label className={s.sortControl}>
                    <span className={s.srOnly}>Sort drives</span>
                    <Icon name="filter" size={15} />
                    <select
                      aria-label="Sort drives"
                      value={sort}
                      onChange={(event) => setSort(event.target.value)}
                    >
                      <option value="used">Storage used</option>
                      <option value="free">Least space</option>
                      <option value="name">Name A–Z</option>
                    </select>
                  </label>
                </div>
              </div>
              <div className={s.tableViewport}>
                <table className={s.driveTable}>
                  <thead>
                    <tr>
                      <th scope="col">Drive / owner</th>
                      <th scope="col">Storage used</th>
                      <th scope="col">Available</th>
                      <th scope="col">Scan status</th>
                      <th scope="col">
                        <span className={s.srOnly}>Details</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayedDrives.map((drive) => (
                      <tr key={drive.id}>
                        <th scope="row">
                          <button
                            className={s.driveName}
                            onClick={() => setPanel(drive.id)}
                          >
                            <span className={s.tableDriveIcon}>
                              <Icon name="drive" size={19} />
                            </span>
                            <span>
                              <strong>{drive.name}</strong>
                              <small>
                                {agentById.get(drive.agentId)?.name}
                              </small>
                            </span>
                          </button>
                        </th>
                        <td>
                          <div className={s.capacityNumbers}>
                            {drive.capacityTB <= 0 ? (
                              <span>Not reported</span>
                            ) : (
                              <>
                                <span>
                                  {drive.usedTB.toFixed(2)}
                                  <small>
                                    {" "}
                                    / {drive.capacityTB.toFixed(2)} TiB
                                  </small>
                                </span>
                                <b>{Math.round(utilization(drive))}%</b>
                              </>
                            )}
                          </div>
                          <CapacityBar drive={drive} />
                        </td>
                        <td>
                          <span
                            className={
                              drive.freeTB < 0.1 ? s.lowSpace : s.freeSpace
                            }
                          >
                            {drive.capacityTB > 0
                              ? space(drive.freeTB)
                              : "Not reported"}
                          </span>
                        </td>
                        <td>
                          {drive.scanStatus === "scanning" ? (
                            <Status tone="green">
                              {drive.scanningEvidence === "leased"
                                ? "Active job"
                                : "Scan reported"}
                            </Status>
                          ) : drive.scanStatus === "unconfirmed" ? (
                            <Status tone="amber">Unconfirmed</Status>
                          ) : drive.scanStatus === "queued" ? (
                            <Status tone="blue">Queued</Status>
                          ) : drive.scanStatus === "partial" ? (
                            <Status tone="amber">Partial scan</Status>
                          ) : (
                            <span className={s.scanComplete}>
                              <Icon
                                name={drive.lastScanAt ? "check" : "clock"}
                                size={13}
                              />
                              {drive.lastScanAt
                                ? time(drive.lastScanAt)
                                : "Not scanned"}
                            </span>
                          )}
                        </td>
                        <td>
                          <button
                            className={s.rowArrow}
                            aria-label={"View " + drive.name}
                            onClick={() => setPanel(drive.id)}
                          >
                            <Icon name="chevron" size={16} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!displayedDrives.length ? (
                  <div className={s.noResults}>
                    <Icon name="search" size={25} />
                    <strong>No matching drives</strong>
                    <span>Try another drive name, path or machine.</span>
                    <button
                      className={s.textButton}
                      onClick={() => {
                        setQuery("");
                        setFilter("all");
                      }}
                    >
                      Clear filters
                    </button>
                  </div>
                ) : null}
              </div>
              <div className={s.tableFooter}>
                <span>
                  Showing {displayedDrives.length} of {filteredDrives.length}{" "}
                  drives
                </span>
                {filteredDrives.length > 5 ? (
                  <button
                    className={s.textButton}
                    onClick={() => setShowAll((value) => !value)}
                  >
                    {showAll
                      ? "Show fewer"
                      : "Show all " + filteredDrives.length}
                    <Icon name={showAll ? "arrowUp" : "arrowDown"} size={14} />
                  </button>
                ) : (
                  <span>Capacity from drive reports</span>
                )}
              </div>
            </section>

            <section
              className={s.panel + " " + s.activityPanel}
              id="activity"
              aria-labelledby="activity-title"
            >
              <div className={s.panelHeading}>
                <div>
                  <SmallHeading icon="clock">THE LATEST</SmallHeading>
                  <h2 id="activity-title">Recent activity</h2>
                </div>
                <span className={s.activityDate}>LATEST RECORDS</span>
              </div>
              <div className={s.activityTabs}>
                <button
                  className={activityTab === "all" ? s.activityTabActive : ""}
                  aria-pressed={activityTab === "all"}
                  onClick={() => setActivityTab("all")}
                >
                  All activity
                </button>
                <button
                  className={
                    activityTab === "completed" ? s.activityTabActive : ""
                  }
                  aria-pressed={activityTab === "completed"}
                  onClick={() => setActivityTab("completed")}
                >
                  Completed
                </button>
              </div>
              <ol className={s.timeline}>
                {recentActivity.map((event) => (
                  <li key={event.id}>
                    <span
                      className={
                        s.timelineMark +
                        (["scan_partial", "scan_failed", "job_failed", "analysis_failed"].includes(event.kind)
                          ? " " + s.timelineWarning
                          : event.kind === "scan_started"
                            ? " " + s.timelineRunning
                            : event.kind === "scan_completed"
                              ? ""
                              : " " + s.timelineNeutral)
                      }
                    >
                      <Icon
                        name={
                          ["scan_partial", "scan_failed", "job_failed", "analysis_failed"].includes(event.kind)
                            ? "warning"
                            : event.kind === "scan_started"
                              ? "refresh"
                              : event.kind === "queue_cleared"
                                ? "archive"
                                : event.kind === "scan_completed"
                                  ? "check"
                                  : "activity"
                        }
                        size={13}
                      />
                    </span>
                    <button
                      onClick={() =>
                        setPanel(
                          DRIVES.some((drive) => drive.id === event.driveId)
                            ? event.driveId!
                            : "history",
                        )
                      }
                    >
                      <span className={s.activityTitle}>{event.title}</span>
                      <span className={s.activityDetail}>{event.detail}</span>
                      <time dateTime={event.at}>
                        {age(event.at, data.now)} · {time(event.at)}
                      </time>
                    </button>
                  </li>
                ))}
              </ol>
              {!recentActivity.length ? (
                <p className={s.panelDescription}>
                  No matching activity in the latest records.
                </p>
              ) : null}
              <button
                className={s.activityFooter}
                onClick={() => setPanel("history")}
              >
                View activity & history
                <Icon name="arrow" size={14} />
              </button>
            </section>
          </div>

          <section
            className={s.resultsPanel}
            aria-label="Analysis result freshness"
          >
            <div className={s.resultsSymbol}>
              <Icon name="copy" size={23} />
            </div>
            <div className={s.resultsCopy}>
              <h2>
                {analysis.resultsCurrent
                  ? "Current analysis is ready to review."
                  : "A fresh analysis makes the next step clearer."}
              </h2>
              <p>{analysisDetail}</p>
            </div>
            <button
              className={s.outlineButton}
              onClick={() => setPanel("analysis")}
            >
              Review analysis
              <Icon name="arrow" size={14} />
            </button>
          </section>
          {Object.values(data.windows).some(Boolean) ? (
            <p className={s.panelDescription}>
              Activity and job counts cover recent records only: up to 200 jobs,
              50 scan sessions and 100 audit events.
            </p>
          ) : null}
          <footer className={s.pageFooter}>
            <span>
              <span className={s.sampleDot} />
              Live production workspace · {data.workspaceName}
            </span>
            <span>
              All times in Manila (PHT)
              <span className={s.footerSeparator}>/</span>DriveOS
            </span>
          </footer>
        </main>
      </div>

      <dialog
        ref={dialog}
        className={s.drawer}
        aria-labelledby="draft-panel-title"
        onCancel={() => setPanel(null)}
        onClick={(event) => {
          if (event.target === event.currentTarget) setPanel(null);
        }}
      >
        <div className={s.drawerContent}>
          <div className={s.drawerHeader}>
            <div>
              <div className={s.overline}>DRIVEOS / V2 LIVE</div>
              <h2 id="draft-panel-title">{title}</h2>
            </div>
            <button
              className={s.iconButton}
              aria-label="Close details"
              onClick={() => setPanel(null)}
            >
              <Icon name="x" size={20} />
            </button>
          </div>
          <div className={s.drawerBody}>
            <LiveDetails
              panel={panel}
              data={data}
              selected={selected}
              onSelected={setSelected}
              canRequest={canRequest}
              busy={busy}
              error={actionError}
              onRequestScans={() => {
                void submitAction(
                  onRequestScans
                    ? () => onRequestScans(eligibleIds)
                    : undefined,
                );
              }}
              onRequestAnalysis={() => {
                void submitAction(onRequestAnalysis);
              }}
              onNavigate={(next) => {
                setActionError("");
                setPanel(next);
              }}
              onWorkspaceNavigate={
                onNavigate
                  ? (screen) => {
                      setPanel(null);
                      onNavigate(screen);
                    }
                  : undefined
              }
            />
          </div>
          <div className={s.drawerFoot}>
            <span className={s.sampleDot} />
            Live workspace · All times in Manila
          </div>
        </div>
      </dialog>
      {notice ? (
        <div className={s.toast} role="status">
          <span>
            <Icon name="check" size={18} />
          </span>
          {notice}
          <button
            aria-label="Dismiss notification"
            onClick={() => setNotice("")}
          >
            <Icon name="x" size={16} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
