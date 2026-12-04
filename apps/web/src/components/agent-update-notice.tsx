"use client";

import { useEffect, useState } from "react";
import s from "./agent-update-notice.module.css";

const RELEASE = "https://github.com/DevFrmwrkd/driveos/releases";
const DISMISSED_KEY = "driveos:agent-update:1.2.6";

export function AgentUpdateNotice() {
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    try { setDismissed(window.sessionStorage.getItem(DISMISSED_KEY) === "dismissed"); }
    catch { /* The notice still works when browser storage is unavailable. */ }
  }, []);

  function dismiss() {
    setDismissed(true);
    try { window.sessionStorage.setItem(DISMISSED_KEY, "dismissed"); }
    catch { /* Dismiss for this view even when storage is blocked. */ }
  }

  if (dismissed) return null;

  return <section className={s.notice} aria-label="DriveOS app update">
    <div className={s.copy}>
      <strong>DriveOS 1.2.6 is ready — please update your app</strong>
      <p>Update each computer for scan progress, clearer failures, and Open in Finder / File Explorer. Click Scan &amp; Analyze once; tagging is automatic. Moves and deletion still need approval. Quit DriveOS before installing; your settings and tracked folders stay.</p>
    </div>
    <div className={s.links}>
      <a href={`${RELEASE}/download/desktop-v1.2.6/DriveOS-Agent-win.exe`} target="_blank" rel="noopener noreferrer">Windows download</a>
      <a href={`${RELEASE}/download/desktop-v1.2.6/DriveOS-Agent-mac.dmg`} target="_blank" rel="noopener noreferrer">Mac download</a>
      <a href={`${RELEASE}/tag/desktop-v1.2.6`} target="_blank" rel="noopener noreferrer">How to update</a>
    </div>
    <button className={s.dismiss} type="button" onClick={dismiss} aria-label="Dismiss DriveOS 1.2.6 update notice">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
    </button>
  </section>;
}
