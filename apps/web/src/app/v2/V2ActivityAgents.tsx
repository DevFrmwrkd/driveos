"use client";

import { useState } from "react";
import Icon, { type IconName } from "../dashboard-draft/DraftIcon";
import type { DashboardModel } from "./live-model";
import s from "./V2Shell.module.css";

type Props = { model: DashboardModel };
const dateFormat = new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" });
function timestamp(value: string | null) {
  return value && Number.isFinite(Date.parse(value)) ? dateFormat.format(new Date(value)) + " PHT" : "Not reported";
}
function Empty({ icon, title, detail }: { icon: IconName; title: string; detail: string }) {
  return <div className={s.nativeEmpty}><Icon name={icon} size={30} /><strong>{title}</strong><span>{detail}</span></div>;
}
function Heading({ eyebrow, title, detail }: { eyebrow: string; title: string; detail: string }) {
  return <header className={s.nativeHeading}><div className={s.nativeEyebrow}>{eyebrow}</div><h1>{title}</h1><p>{detail}</p></header>;
}

export function V2Activity({ model }: Props) {
  const [tab, setTab] = useState<"activity" | "history" | "queue">("activity");
  const driveById = new Map(model.drives.map(drive => [drive.id, drive]));
  const agentById = new Map(model.agents.map(agent => [agent.id, agent]));
  const rows = tab === "activity" ? model.activity.map(event => ({
    id: event.id, title: event.title, detail: event.detail, at: event.at,
    warning: event.kind === "scan_failed" || event.kind === "scan_partial",
    icon: (event.kind === "scan_failed" || event.kind === "scan_partial" ? "warning" : event.kind === "scan_started" ? "refresh" : event.kind === "scan_completed" ? "check" : "activity") as IconName,
    status: "",
  })) : tab === "history" ? model.history.map(item => ({
    id: item.id, title: item.title, detail: item.detail, at: item.at,
    warning: item.status === "failed", icon: (item.status === "failed" ? "warning" : item.status === "completed" ? "check" : "archive") as IconName,
    status: item.status,
  })) : model.queue.map(job => ({
    id: job.id, title: driveById.get(job.driveId)?.name || "Removed or unknown drive",
    detail: (agentById.get(job.agentId)?.name || "Owning agent not available") + " · " + job.reason,
    at: job.requestedAt, warning: job.status === "unconfirmed", icon: "clock" as IconName,
    status: job.status === "running" ? "Current lease" : job.status === "queued" ? "Queued" : "Execution unconfirmed",
  }));
  return <div className={s.nativePage}>
    <Heading eyebrow="Operations / Activity" title="Activity & job history" detail="Review recent workspace activity, completed requests, and work waiting for its owning agent." />
    <div className={s.nativeStats}>
      <div className={s.nativeStat}><small>Recent activity records</small><strong>{model.activity.length}</strong></div>
      <div className={s.nativeStat}><small>Open scan requests</small><strong>{model.queue.length}</strong></div>
      <div className={s.nativeStat}><small>Historical scan requests</small><strong>{model.history.length}</strong></div>
    </div>
    <section className={s.nativeCard} aria-label="Workspace activity records">
      <div className={s.nativeTabs} aria-label="Activity view">
        {([ ["activity", "Activity", model.activity.length], ["history", "Job history", model.history.length], ["queue", "Open requests", model.queue.length] ] as const).map(([id, label, count]) =>
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>{label}<small>{count}</small></button>)}
      </div>
      {rows.length ? <ol className={s.nativeList}>{rows.map(row => <li className={s.nativeEvent} key={row.id}>
        <span className={`${s.eventIcon} ${row.warning ? s.eventWarning : ""}`}><Icon name={row.icon} size={17} /></span>
        <div className={s.eventText}><strong>{row.title}</strong><p>{row.detail}</p><time dateTime={row.at}>{tab === "history" ? "Record updated · " : tab === "queue" ? "Requested · " : ""}{timestamp(row.at)}</time></div>
        {row.status ? <span className={`${s.nativePill} ${row.warning ? s.nativePillAmber : row.status === "cancelled" ? s.nativePillMuted : ""}`}>{row.status}</span> : null}
      </li>)}</ol> : <Empty icon="activity" title={tab === "queue" ? "No open requests in this window" : "No records in this window"} detail="New reports appear here as agents and workspace members take action." />}
      <p className={s.nativeNote}>Activity uses up to 100 recent audit records; requests and history use up to 200 recent jobs.{model.windows.auditLimited || model.windows.jobsLimited ? " At least one window is full; older records are omitted." : " Older records may fall outside these windows."} A record’s last-updated time is not necessarily its exact completion or cancellation time.</p>
    </section>
  </div>;
}

export function V2Agents({ model }: Props) {
  const recent = model.agents.filter(agent => agent.connected).length;
  const leased = model.drives.filter(drive => drive.scanningEvidence === "leased").length;
  return <div className={s.nativePage}>
    <Heading eyebrow="Operations / Agents" title="Agent reports" detail="See registered agents, their tracked drives, and the latest reports available to this workspace." />
    <div className={s.nativeStats}>
      <div className={s.nativeStat}><small>Registered agents</small><strong>{model.agents.length}</strong></div>
      <div className={s.nativeStat}><small>Seen in the last 5 minutes</small><strong>{recent}</strong></div>
      <div className={s.nativeStat}><small>Confirmed scan-job leases</small><strong>{leased}</strong></div>
    </div>
    <div className={s.nativeNotice}>Last-seen timestamps come from agent registration. A recent report does not confirm current availability, and an older report does not prove an agent is offline. Scan jobs are confirmed separately by their current lease.</div>
    <section className={s.nativeCard} aria-label="Registered agents">
      {model.agents.length ? <div className={s.nativeTableWrap}><table className={s.nativeTable}>
        <thead><tr><th scope="col">Agent / platform</th><th scope="col">Latest registration</th><th scope="col">Version</th><th scope="col">Tracked drives</th></tr></thead>
        <tbody>{model.agents.map(agent => {
          const drives = model.drives.filter(drive => drive.agentId === agent.id);
          return <tr key={agent.id}>
            <td><strong>{agent.name}</strong><small>{agent.platform || "Platform not reported"}</small></td>
            <td><span className={`${s.nativePill} ${agent.connected ? "" : s.nativePillMuted}`}>{agent.connected ? "Seen recently" : "No recent report"}</span><small>{timestamp(agent.lastSeenAt)}</small></td>
            <td>{agent.version === "Unknown" ? "Not reported" : agent.version}</td>
            <td>{drives.length ? <div className={s.driveChips}>{drives.map(drive => <span key={drive.id}>{drive.name}</span>)}</div> : <small>No current tracked drives</small>}</td>
          </tr>;
        })}</tbody>
      </table></div> : <Empty icon="agents" title="No agents registered yet" detail="Connect the DriveOS desktop agent to report this workspace’s local drives." />}
      <p className={s.nativeNote}>Current workspace snapshot · {timestamp(model.now)}. Drive ownership and job leases use the latest records available to this view.</p>
    </section>
  </div>;
}
