"use client";

import React, { useState } from "react";
import { DB } from "@/data";
import { fileLocationContext, revealLocationUrl, type FileLocationMetadata } from "@/lib/file-location";
import s from "./file-location-actions.module.css";

export function FileLocationActions({ location, toast, backendUrl = process.env.NEXT_PUBLIC_CONVEX_URL }: {
  location: FileLocationMetadata;
  toast?: (message: string, icon?: string, kind?: string) => void;
  backendUrl?: string;
}) {
  const [notice, setNotice] = useState("");
  const context = fileLocationContext(location, DB.machines, DB.driveById);
  const href = context.local ? revealLocationUrl({ ...location, platform: context.platform, backendUrl }) : null;
  const copyable = typeof location.path === "string" && location.path.length > 0;
  async function copy() {
    if (!copyable) return;
    try {
      await navigator.clipboard.writeText(location.path!);
      setNotice("Path copied.");
      toast?.("Path copied", "copy", "ok");
    } catch {
      const message = "Could not copy. Select the displayed path and copy it manually.";
      setNotice(message);
      toast?.(message, "alert", "risk");
    }
  }
  return <div className={s.locationActions}>
    <p className={s.context}>Computer: <strong>{context.computerName}</strong> · Drive: <strong>{context.driveName}</strong></p>
    <div className={s.actions}>
      {href && <a href={href} onClick={() => setNotice("Continue in the DriveOS desktop app. If no app opens, install a release with folder-opening support, then try again.")}>{context.label}</a>}
      <button type="button" disabled={!copyable} onClick={copy}>Copy path</button>
    </div>
    <p className={s.hint}>{!href && context.local && "Folder opening is unavailable for this location. "}{context.explanation}{href && " Requires an updated DriveOS desktop app with folder-opening support."}</p>
    {notice && <p className={s.notice} role="status">{notice}</p>}
  </div>;
}
