"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useMutation, useQuery } from "convex/react";
import { useAuthActions } from "@convex-dev/auth/react";
import { api } from "@/convexApi";
import { useCatalogFiles } from "@/lib/catalog";
import { DB } from "@/data";
import { useToast } from "@/components/components";
import { ScanTrackerScreen } from "@/components/scan-tracker";
import DashboardDraft from "../dashboard-draft/DashboardDraft";
import V2Shell from "./V2Shell";
import { makeDashboardModel, type DashboardModel } from "./live-model";
import {
  routeForScreen,
  routeToHash,
  watchRoutes,
  type V2Route,
} from "./routes";
import {
  adaptWorkspaceRows,
  queryNeeds,
  rowsForRoute,
  type WorkspaceRows,
} from "./workspace-data";

const Drives = dynamic<any>(
  () =>
    import("@/screens/screens-drives").then((module) => module.DrivesScreen),
  { loading: LoadingPage },
);
const Drive = dynamic<any>(
  () => import("@/screens/screens-drives").then((module) => module.DriveDetail),
  { loading: LoadingPage },
);
const Projects = dynamic<any>(
  () =>
    import("@/screens/screens-projects").then(
      (module) => module.ProjectsScreen,
    ),
  { loading: LoadingPage },
);
const Project = dynamic<any>(
  () =>
    import("@/screens/screens-projects").then((module) => module.ProjectDetail),
  { loading: LoadingPage },
);
const Duplicates = dynamic<any>(
  () =>
    import("./V2DuplicateCenter").then((module) => module.V2DuplicateCenter),
  { loading: LoadingPage },
);
const Cleanup = dynamic<any>(
  () =>
    import("@/screens/screens-cleanup").then((module) => module.CleanupScreen),
  { loading: LoadingPage },
);
const Quarantine = dynamic<any>(
  () =>
    import("@/screens/screens-cleanup").then(
      (module) => module.QuarantineScreen,
    ),
  { loading: LoadingPage },
);
const Cloud = dynamic<any>(
  () => import("@/screens/screens-cloud").then((module) => module.CloudScreen),
  { loading: LoadingPage },
);
const Archive = dynamic<any>(
  () =>
    import("@/screens/screens-archive").then((module) => module.ArchiveScreen),
  { loading: LoadingPage },
);
const Search = dynamic<any>(
  () =>
    import("@/screens/screens-search").then((module) => module.SearchScreen),
  { loading: LoadingPage },
);
const Settings = dynamic<any>(
  () =>
    import("@/screens/screens-settings").then(
      (module) => module.SettingsScreen,
    ),
  { loading: LoadingPage },
);
const Wizard = dynamic<any>(
  () =>
    import("@/screens/screens-wizard").then((module) => module.CreateWizard),
  { loading: LoadingPage },
);
const Download = dynamic<any>(
  () =>
    import("@/screens/screens-download").then(
      (module) => module.DownloadScreen,
    ),
  { loading: LoadingPage },
);
const Activity = dynamic<any>(
  () => import("./V2ActivityAgents").then((module) => module.V2Activity),
  { loading: LoadingPage },
);
const Agents = dynamic<any>(
  () => import("./V2ActivityAgents").then((module) => module.V2Agents),
  { loading: LoadingPage },
);

export type WorkspaceContext = NonNullable<
  ReturnType<typeof useQuery<typeof api.tenants.currentContext>>
>;
type Navigate = (screen: string, params?: { id?: string }) => void;
const roles = new Set(["admin", "producer", "editor", "assistant_editor"]);
const errorText = (error: unknown) =>
  error &&
  typeof error === "object" &&
  "data" in error &&
  typeof error.data === "string"
    ? error.data
    : error instanceof Error
      ? error.message
      : "The request could not finish.";
function LoadingPage() {
  return (
    <div className="page-inner">
      <div className="card card-pad muted" role="status">
        Loading workspace…
      </div>
    </div>
  );
}

function replaceLegacyData(tenantId?: string, input?: WorkspaceRows) {
  const data = adaptWorkspaceRows(tenantId, input);
  Object.assign(DB, data);
  DB.tiers = DB.tiers.map((tier) => ({
    ...tier,
    usedTB: data.drives
      .filter((drive) => drive.tier === tier.key)
      .reduce((sum, drive) => sum + drive.usedTB, 0),
    capTB: data.drives
      .filter((drive) => drive.tier === tier.key)
      .reduce((sum, drive) => sum + drive.capTB, 0),
  }));
}

export default function V2Workspace({
  context,
}: {
  context: WorkspaceContext;
}) {
  const drives = useQuery(api.drives.list);
  const agents = useQuery(api.drives.listMachines);
  const scans = useQuery(api.scans.list);
  const jobs = useQuery(api.cleanup.listJobs);
  const audit = useQuery(api.audit.list);
  const analysis = useQuery(api.scans.analysisStatus);
  const queueScan = useMutation(api.drives.requestScan);
  const queueAnalysis = useMutation(api.scans.requestAnalysis);
  const { signOut } = useAuthActions();
  const [push, toastNode] = useToast();
  const [route, setRoute] = useState<V2Route>(() => routeForScreen("overview"));
  const [clientReady, setClientReady] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [scanPanel, setScanPanel] = useState(0);
  const pending = useRef(false),
    mounted = useRef(true);
  const tenantId = context.tenant!.id;
  const canRequest = roles.has(context.member.role);
  const go = useCallback<Navigate>((screen, params = {}) => {
    const next = routeForScreen(screen, params);
    setRoute(next);
    if (window.location.hash !== routeToHash(next))
      window.location.hash = routeToHash(next);
  }, []);

  useEffect(() => {
    const stopWatching = watchRoutes(window, setRoute);
    setClientReady(true);
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      stopWatching();
      window.clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      replaceLegacyData();
    };
  }, []);
  useEffect(() => {
    const target = window as Window & { __go?: Navigate };
    target.__go = go;
    return () => {
      if (target.__go === go) delete target.__go;
    };
  }, [go]);
  useEffect(() => {
    document.querySelector("#v2-content")?.scrollTo(0, 0);
  }, [route.screen, route.params.id]);
  useEffect(() => {
    if (route.screen !== "overview") setScanPanel(0);
  }, [route.screen]);

  const model = useMemo(
    () =>
      drives !== undefined &&
      agents !== undefined &&
      scans !== undefined &&
      jobs !== undefined &&
      audit !== undefined &&
      analysis !== undefined
        ? makeDashboardModel({
            context,
            drives,
            agents,
            scans,
            jobs,
            audit,
            analysis,
            // Subscription reports can arrive between the lease-aging ticks.
            now: Date.now(),
          })
        : null,
    [context, drives, agents, scans, jobs, audit, analysis, now],
  );

  const perform = useCallback(
    async (operation: () => Promise<string>) => {
      if (!mounted.current)
        throw new Error("The workspace changed. Refresh and try again.");
      if (!canRequest)
        throw new Error(
          "Your workspace role cannot request scans or analysis.",
        );
      if (pending.current)
        throw new Error("Another request is still being submitted.");
      pending.current = true;
      setBusy(true);
      try {
        return await operation();
      } finally {
        pending.current = false;
        if (mounted.current) setBusy(false);
      }
    },
    [canRequest],
  );
  const requestScans = useCallback(
    async (ids: string[]) =>
      perform(async () => {
        const selected = [...new Set(ids)];
        if (!selected.length) throw new Error("Select a local drive to scan.");
        if (selected.length > 100)
          throw new Error("Select up to 100 drives per request.");
        const known = new Map(
          (model?.drives || []).map((drive) => [drive.id, drive]),
        );
        if (selected.some((id) => !known.get(id)?.scannable))
          throw new Error(
            "The selected drives changed. Refresh and try again.",
          );
        const { queued } = await queueScan({ driveIds: selected });
        if (mounted.current) go("scans");
        return queued
          ? `${queued} drive scan request${queued === 1 ? "" : "s"} queued. Follow progress in Scan & Analyze.`
          : "No new requests were queued. Existing requests may already be waiting or running. Follow their progress in Scan & Analyze.";
      }),
    [perform, model, queueScan, go],
  );
  const requestAnalysis = useCallback(
    async () =>
      perform(async () => {
        const result = await queueAnalysis({});
        return (
          result.message ||
          (result.scheduled ? "Analysis queued." : "Analysis was not queued.")
        );
      }),
    [perform, queueAnalysis],
  );
  const legacyScan = useCallback(
    async (id?: string) => {
      try {
        push(
          await requestScans(
            id
              ? [id]
              : (model?.drives || [])
                  .filter((drive) => drive.scannable)
                  .map((drive) => drive.id),
          ),
          "refresh",
          "accent",
        );
      } catch (error) {
        push(errorText(error), "alert", "risk");
      }
    },
    [push, requestScans, model],
  );
  const legacyAnalysis = useCallback(async () => {
    try {
      push(await requestAnalysis(), "cpu", "accent");
    } catch (error) {
      push(errorText(error), "alert", "risk");
    }
  }, [push, requestAnalysis]);
  const nativeAnalysis = useCallback(async () => {
    const message = await requestAnalysis();
    push(message, "cpu", "accent");
    return message;
  }, [push, requestAnalysis]);
  const leave = useCallback(async () => {
    await signOut();
    replaceLegacyData();
  }, [signOut]);

  if (!clientReady || !model) return <LoadingPage />;
  const core: WorkspaceRows = { drives, agents, scans, jobs, audit };
  const screenProps = {
    boundedSearch: true,
    go,
    toast: push,
    route,
    params: route.params,
    driveId: route.screen === "duplicates" ? route.params.id : undefined,
    tenantId,
    requestScan: legacyScan,
    requestAnalysis:
      route.screen === "duplicates" ? nativeAnalysis : legacyAnalysis,
    actionBusy: busy || !canRequest,
    canRequest,
  };
  return (
    <V2Shell
      route={route}
      model={model}
      onNavigate={go}
      onScan={() => {
        setScanPanel((value) => value + 1);
        go("overview");
      }}
      onSignOut={leave}
    >
      <RouteData
        key={tenantId + ":" + routeToHash(route)}
        tenantId={tenantId}
        route={route}
        core={core}
      >
        {route.screen === "scans" ? (
          <ScanTrackerScreen
            tenantId={tenantId}
            drives={drives || []}
            agents={agents || []}
            jobs={jobs || []}
            scans={scans || []}
            analysis={analysis}
            canRequest={canRequest}
            busy={busy}
            onRequestScan={() => legacyScan()}
            onRequestAnalysis={requestAnalysis}
            onNavigate={go}
          />
        ) : route.screen === "overview" ? (
          <DashboardDraft
            embedded
            onNavigate={go}
            initialPanel={scanPanel ? "scan" : undefined}
            scanRequestKey={scanPanel}
            data={model}
            mode="live"
            canRequest={canRequest}
            onRequestScans={requestScans}
            onRequestAnalysis={requestAnalysis}
            onSignOut={leave}
          />
        ) : (
          <Screen route={route} model={model} screenProps={screenProps} />
        )}
      </RouteData>
      {toastNode}
    </V2Shell>
  );
}

function RouteData({
  tenantId,
  route,
  core,
  children,
}: {
  tenantId: string;
  route: V2Route;
  core: WorkspaceRows;
  children: React.ReactNode;
}) {
  const needs = queryNeeds(route);
  const projects = useQuery(api.projects.list, needs.projects ? {} : "skip");
  const project = useQuery(
    api.projects.get,
    needs.project ? { projectId: route.params.id! } : "skip",
  );
  const team = useQuery(api.admin.listTeamMembers, needs.team ? {} : "skip");
  const duplicates = useQuery(
    api.duplicates.list,
    needs.duplicates ? {} : "skip",
  );
  const recommendations = useQuery(
    api.recommendations.list,
    needs.recommendations ? {} : "skip",
  );
  const files = useCatalogFiles(needs.files ? { limit: 200 } : "skip");
  const cloud = useQuery(api.cloud.listConnections, needs.cloud ? {} : "skip");
  // A newly keyed route starts with empty optional collections, never the last screen's rows.
  replaceLegacyData(
    tenantId,
    rowsForRoute(route, core, {
      projects,
      project,
      team,
      duplicates,
      recommendations,
      files,
      cloud,
    }),
  );
  const loading =
    (needs.projects && projects === undefined) ||
    (needs.project && project === undefined) ||
    (needs.team && team === undefined) ||
    (needs.duplicates && duplicates === undefined) ||
    (needs.recommendations && recommendations === undefined) ||
    (needs.files && files === undefined) ||
    (needs.cloud && cloud === undefined);
  if (loading) return <LoadingPage />;
  return (
    <>
      {route.screen === "search" ? (
        <div className="page-inner" role="note" style={{ paddingBottom: 0 }}>
          <div className="card card-pad muted">
            File search covers a sample of up to 200 catalogue files. Project
            and drive names use the loaded workspace metadata.
          </div>
        </div>
      ) : null}
      {children}
    </>
  );
}

function Screen({
  route,
  model,
  screenProps,
}: {
  route: V2Route;
  model: DashboardModel;
  screenProps: Record<string, any>;
}) {
  const screens: Record<string, React.ComponentType<any>> = {
    drives: Drives,
    drive: Drive,
    projects: Projects,
    project: Project,
    duplicates: Duplicates,
    cleanup: Cleanup,
    quarantine: Quarantine,
    cloud: Cloud,
    archive: Archive,
    search: Search,
    settings: Settings,
    wizard: Wizard,
    download: Download,
  };
  if (route.screen === "activity") return <Activity model={model} />;
  if (route.screen === "agents") return <Agents model={model} />;
  const Current = screens[route.screen];
  return Current ? (
    <Current
      {...screenProps}
      {...(route.screen === "download" ? { embedded: true } : {})}
    />
  ) : null;
}
