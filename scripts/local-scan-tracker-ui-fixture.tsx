// Only bundled by test-local-scan-tracker.mjs for an owned loopback browser.
// The auth token is supplied in memory by that harness, never committed here.
import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient, useMutation, useQuery } from "convex/react";
import { anyApi } from "convex/server";
import { ScanTrackerScreen } from "../apps/web/src/components/scan-tracker";
import { makeScanTracker } from "../apps/web/src/lib/scan-tracker";
import { CleanupScreen } from "../apps/web/src/screens/screens-cleanup";
import { V2Activity } from "../apps/web/src/app/v2/V2ActivityAgents";
import { makeDashboardModel } from "../apps/web/src/app/v2/live-model";
import "../apps/web/src/app/globals.css";
import "../apps/web/src/app/v2/v2-theme.css";

const windowState = window as typeof window & {
  __scanTrackerFixture: { backendUrl: string; token: string };
  __scanTrackerModel?: ReturnType<typeof makeScanTracker>;
  __scanTrackerReady?: boolean;
  __scanTrackerErrors: string[];
  __scanTrackerNavigation?: string;
  __scanTrackerLoad?: string;
  __setScanTrackerNow?: (value: number | null) => void;
};
windowState.__scanTrackerErrors = [];
windowState.__scanTrackerLoad = crypto.randomUUID();
window.addEventListener("error", event => windowState.__scanTrackerErrors.push(event.message));
window.addEventListener("unhandledrejection", event => windowState.__scanTrackerErrors.push(String(event.reason)));
const config = windowState.__scanTrackerFixture;
if (new URL(config.backendUrl).hostname !== "127.0.0.1") throw new Error("Expected owned loopback backend");
const client = new ConvexReactClient(config.backendUrl, { unsavedChangesWarning: false });
client.setAuth(async () => config.token);

function Fixture() {
  const context = useQuery(anyApi.tenants.currentContext);
  const drives = useQuery(anyApi.drives.list);
  const agents = useQuery(anyApi.drives.listMachines);
  const jobs = useQuery(anyApi.cleanup.listJobs);
  const scans = useQuery(anyApi.scans.list);
  const analysis = useQuery(anyApi.scans.analysisStatus);
  const audit = useQuery(anyApi.audit.list);
  const requestScan = useMutation(anyApi.drives.requestScan);
  const requestAnalysis = useMutation(anyApi.scans.requestAnalysis);
  const [now, setNow] = useState(Date.now);
  const [clock, setClock] = useState<number | null>(null);
  const [screen, setScreen] = useState("scans");
  const [busy, setBusy] = useState(false);
  useEffect(() => { const interval = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(interval); }, []);
  // Query updates can arrive between interval ticks. Mirror the real Screen's
  // render-time clock so a new server report is not temporarily in the future.
  const observedNow = clock ?? Date.now();
  const input = {
    tenantId: context?.tenant?.id, now: observedNow, jobs: jobs || [], scans: scans || [], drives: drives || [], agents: agents || [], analysis,
    loading: [context, jobs, scans, drives, agents, analysis, audit].some(value => value === undefined),
  };
  const model = useMemo(() => makeScanTracker(input), [context, jobs, scans, drives, agents, analysis, audit, observedNow, now]);
  const activityModel = useMemo(() => makeDashboardModel({ context, drives: drives || [], agents: agents || [], jobs: jobs || [], scans: scans || [], audit: audit || [], analysis, now: observedNow }), [context, drives, agents, jobs, scans, audit, analysis, observedNow, now]);
  useEffect(() => { windowState.__scanTrackerModel = model; windowState.__scanTrackerReady = ![context, jobs, scans, drives, agents, analysis, audit].some(value => value === undefined); }, [model, context, jobs, scans, drives, agents, analysis, audit]);
  useEffect(() => { windowState.__setScanTrackerNow = setClock; return () => { delete windowState.__setScanTrackerNow; }; }, []);
  async function invoke(action: () => Promise<unknown>) { setBusy(true); try { return await action(); } catch (error) { windowState.__scanTrackerErrors.push(String(error)); throw error; } finally { setBusy(false); } }
  return <main style={{ maxWidth: 1100, margin: "0 auto", padding: 20 }}>
    <nav aria-label="Local verification views" style={{ display: "flex", gap: 10, marginBottom: 20 }}>
      <button type="button" className="btn" onClick={() => setScreen("scans")}>Scan tracker</button>
      <button type="button" className="btn" onClick={() => setScreen("activity")}>Activity &amp; job history</button>
    </nav>
    {screen === "activity" ? <V2Activity model={activityModel} /> : screen === "cleanup" ? <CleanupScreen go={next => setScreen(next)} toast={() => {}} /> : <ScanTrackerScreen {...input} now={clock ?? undefined} onRequestScan={() => invoke(() => requestScan({}))}
      onRequestAnalysis={() => invoke(async () => (await requestAnalysis({})).message)}
      onNavigate={next => { windowState.__scanTrackerNavigation = next; setScreen(next); }} canRequest busy={busy} />}
  </main>;
}
document.body.dataset.driveosUi = "v2";
createRoot(document.getElementById("root")!).render(<ConvexProvider client={client}><Fixture /></ConvexProvider>);
