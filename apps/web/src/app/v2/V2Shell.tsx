"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Icon, { DriveOSMark, type IconName } from "../dashboard-draft/DraftIcon";
import type { DashboardModel } from "./live-model";
import { AgentUpdateNotice } from "../../components/agent-update-notice";
import s from "./V2Shell.module.css";
import "./v2-theme.css";

export type V2ShellProps = {
  route: { screen: string; params: { id?: string } };
  model: DashboardModel;
  onNavigate: (screen: string, params?: { id?: string }) => void;
  onScan: () => void;
  onSignOut: () => Promise<void>;
  children: ReactNode;
};

const groups: { label: string; items: { id: string; label: string; icon: IconName }[] }[] = [
  { label: "Workspace", items: [
    { id: "overview", label: "Overview", icon: "grid" },
    { id: "drives", label: "Drives", icon: "drive" },
    { id: "projects", label: "Projects", icon: "folder" },
    { id: "cloud", label: "Cloud storage", icon: "cloud" },
    { id: "archive", label: "Archive", icon: "archive" },
  ] },
  { label: "Maintenance", items: [
    { id: "scans", label: "Scan & Analyze", icon: "refresh" },
    { id: "duplicates", label: "Duplicates", icon: "copy" },
    { id: "cleanup", label: "Cleanup", icon: "broom" },
    { id: "quarantine", label: "Quarantine", icon: "archive" },
  ] },
  { label: "Operations", items: [
    { id: "activity", label: "Activity", icon: "activity" },
    { id: "agents", label: "Agents", icon: "agents" },
    { id: "search", label: "Search", icon: "search" },
  ] },
  { label: "System", items: [
    { id: "settings", label: "Settings", icon: "settings" },
    { id: "download", label: "Get the app", icon: "download" },
  ] },
];
const labels = Object.fromEntries(groups.flatMap(group => group.items.map(item => [item.id, item.label])));
const parentScreen = (screen: string) => screen === "drive" ? "drives" : screen === "project" || screen === "wizard" ? "projects" : screen === "dashboard" ? "overview" : screen;
const v1Screens: Record<string, string> = { overview: "dashboard", activity: "dashboard", agents: "settings" };

export function v1HrefForRoute(route: V2ShellProps["route"]) {
  const screen = v1Screens[route.screen] || route.screen;
  return "/#" + screen + (route.params.id ? "/" + encodeURIComponent(route.params.id) : "");
}

export default function V2Shell({ route, model, onNavigate, onScan, onSignOut, children }: V2ShellProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState("");
  const signOutPending = useRef(false);
  const sidebar = useRef<HTMLElement>(null);
  const menuToggle = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLElement>(null);
  const active = parentScreen(route.screen);
  const title = route.screen === "drive"
    ? model.drives.find(drive => drive.id === route.params.id)?.name || "Drive details"
    : route.screen === "project" ? "Project details"
      : route.screen === "wizard" ? "Create project" : labels[active] || "Workspace";
  const recentAgents = model.agents.filter(agent => agent.connected).length;

  useEffect(() => {
    const previous = document.body.dataset.driveosUi;
    document.body.dataset.driveosUi = "v2";
    return () => {
      if (document.body.dataset.driveosUi !== "v2") return;
      if (previous === undefined) delete document.body.dataset.driveosUi;
      else document.body.dataset.driveosUi = previous;
    };
  }, []);
  useEffect(() => { setMobileOpen(false); }, [route.screen, route.params.id]);
  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        if (document.querySelector("dialog[open], .modal-scrim")) return;
        event.preventDefault();
        setMobileOpen(false);
        onNavigate("search");
      }
    };
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [onNavigate]);
  useEffect(() => {
    if (!mobileOpen) return;
    const media = window.matchMedia("(max-width: 1024px)");
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusable = () => Array.from(sidebar.current?.querySelectorAll<HTMLElement>("a[href],button:not([disabled]),[tabindex='0']") || []);
    focusable()[0]?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (!media.matches) return;
      if (event.key === "Escape") { event.preventDefault(); setMobileOpen(false); }
      if (event.key !== "Tab") return;
      const elements = focusable(), first = elements[0], last = elements.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    const resize = () => { if (!media.matches) setMobileOpen(false); };
    window.addEventListener("keydown", keyboard);
    media.addEventListener("change", resize);
    return () => {
      window.removeEventListener("keydown", keyboard);
      media.removeEventListener("change", resize);
      document.body.style.overflow = previousOverflow;
      if (media.matches) menuToggle.current?.focus();
    };
  }, [mobileOpen]);

  function navigate(screen: string, params?: { id?: string }) {
    setMobileOpen(false);
    onNavigate(screen, params);
  }
  async function signOut() {
    if (signOutPending.current) return;
    signOutPending.current = true;
    setSigningOut(true);
    setSignOutError("");
    try { await onSignOut(); }
    catch { setSignOutError("Sign out did not finish. Please try again."); }
    finally { signOutPending.current = false; setSigningOut(false); }
  }

  return <div className={s.shell}>
    <a className={s.skip} href="#v2-content" onClick={event => {
      event.preventDefault();
      content.current?.focus({ preventScroll: true });
      content.current?.scrollIntoView({ block: "start" });
    }}>Skip to page content</a>
    {mobileOpen ? <button type="button" className={s.scrim} aria-label="Close navigation" onClick={() => setMobileOpen(false)} /> : null}
    <aside ref={sidebar} id="v2-sidebar" className={`${s.sidebar} ${mobileOpen ? s.sidebarOpen : ""}`}
      role={mobileOpen ? "dialog" : undefined} aria-modal={mobileOpen || undefined} aria-label="Workspace navigation">
      <a className={s.brand} href="/v2" onClick={event => { event.preventDefault(); navigate("overview"); }}>
        <DriveOSMark /><span>Drive<span className={s.brandOS}>OS</span><small>STORAGE, IN ORDER.</small></span>
      </a>
      <button type="button" className={`${s.iconButton} ${s.mobileClose}`} aria-label="Close navigation" onClick={() => setMobileOpen(false)}><Icon name="x" size={19} /></button>
      <div className={s.workspace}>
        <span className={s.workspaceAvatar}>{model.workspaceName.slice(0, 1).toUpperCase()}</span>
        <div><strong>{model.workspaceName}</strong><small>Team workspace</small></div>
        <span className={s.workspaceVersion}>V2</span>
      </div>
      <nav className={s.navigation} aria-label="Main navigation">
        {groups.map(group => <div className={s.navGroup} key={group.label}>
          <div className={s.navLabel}>{group.label}</div>
          {group.items.map(item => <button type="button" key={item.id}
            className={`${s.navItem} ${active === item.id ? s.navActive : ""}`}
            aria-current={active === item.id ? "page" : undefined}
            onClick={() => navigate(item.id)}>
            <Icon name={item.icon} size={18} /><span>{item.label}</span>
            {item.id === "drives" ? <small>{model.drives.length}</small> : null}
          </button>)}
        </div>)}
      </nav>
      <div className={s.sidebarBottom}>
        <button type="button" className={s.agentSummary} onClick={() => navigate("agents")}>
          <span className={recentAgents ? s.recentDot : s.quietDot} />
          <span>{recentAgents} agents seen recently<small>View registration reports</small></span>
          <Icon name="chevron" size={15} />
        </button>
        <div className={s.profile}>
          <span className={s.avatar}>{model.member.initials}</span>
          <div><strong>{model.member.name}</strong><small>{model.member.role.replaceAll("_", " ")}</small></div>
          <button type="button" className={s.iconButton} aria-label={signingOut ? "Signing out" : "Sign out"}
            disabled={signingOut} onClick={() => { void signOut(); }}><Icon name="external" size={18} /></button>
        </div>
      </div>
    </aside>
    <div className={s.main}>
      <header className={s.topbar}>
        <button type="button" ref={menuToggle} className={`${s.iconButton} ${s.menuToggle}`}
          aria-label="Toggle navigation" aria-expanded={mobileOpen} aria-controls="v2-sidebar"
          onClick={() => setMobileOpen(open => !open)}><Icon name={mobileOpen ? "x" : "menu"} size={21} /></button>
        <nav className={s.breadcrumb} aria-label="Breadcrumb">
          <button type="button" onClick={() => navigate("overview")}>Workspace</button>
          <Icon name="chevron" size={13} />
          {route.screen === "drive" || route.screen === "project" || route.screen === "wizard" ? <>
            <button type="button" onClick={() => navigate(active)}>{labels[active]}</button><Icon name="chevron" size={13} />
          </> : null}
          <span aria-current="page">{title}</span>
        </nav>
        <div className={s.topActions}>
          <button type="button" className={s.searchShortcut} onClick={() => navigate("search")} aria-label="Search workspace (Control or Command K)">
            <Icon name="search" size={17} /><span>Search workspace</span><kbd>⌘ / Ctrl K</kbd>
          </button>
          <a className={s.v1Link} href={v1HrefForRoute(route)}>Open V1<Icon name="external" size={14} /></a>
          {route.screen !== "scans" && <button type="button" className={s.scanButton} aria-label="Scan & analyze" onClick={() => { setMobileOpen(false); onScan(); }}>
            <Icon name="refresh" size={16} /><span>Scan &amp; analyze</span>
          </button>}
        </div>
      </header>
      <AgentUpdateNotice />
      {signOutError ? <div className={s.error} role="alert">{signOutError}</div> : null}
      <main ref={content} id="v2-content" tabIndex={-1} data-v2-screen={route.screen}
        className={`v2-workspace-canvas ${s.canvas} ${active === "overview" ? s.overviewCanvas : ""}`}>
        {children}
      </main>
    </div>
  </div>;
}
