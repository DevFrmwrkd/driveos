"use client";

import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Authenticated,
  AuthLoading,
  Unauthenticated,
  useMutation,
  useQuery,
} from "convex/react";
import { useAuthActions } from "@convex-dev/auth/react";
import { api } from "@/convexApi";
import { LoginScreen } from "@/screens/screens-login";
import { WorkspaceAccess } from "@/screens/workspace-access";
import DashboardDraft from "../dashboard-draft/DashboardDraft";
import { makeDashboardModel } from "./live-model";

const SCAN_ROLES = new Set(["admin", "producer", "editor", "assistant_editor"]);
const pageStyle = {
  minHeight: "100dvh",
  display: "grid",
  placeItems: "center",
  padding: 24,
  background: "var(--bg-base)",
  color: "var(--tx)",
};

function LoadingWorkspace() {
  return (
    <div role="status" aria-live="polite" style={pageStyle}>
      Loading your DriveOS workspace…
    </div>
  );
}

class DashboardErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={pageStyle}>
        <div className="card card-pad" style={{ width: "100%", maxWidth: 460 }}>
          <h1 style={{ fontSize: 22 }}>V2 couldn’t load this workspace</h1>
          <p className="muted" role="alert" style={{ margin: "14px 0 20px" }}>
            Your sign-in is preserved. Reload to retry the connection, or open
            the original dashboard.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
            <button
              className="btn primary"
              onClick={() => window.location.reload()}
            >
              Reload dashboard
            </button>
            <a className="btn ghost" href="/">
              Open V1
            </a>
          </div>
        </div>
      </div>
    );
  }
}

export default function LiveDashboard() {
  return (
    <DashboardErrorBoundary>
      <AuthLoading>
        <LoadingWorkspace />
      </AuthLoading>
      <Unauthenticated>
        <LoginScreen />
      </Unauthenticated>
      <Authenticated>
        <WorkspaceAccess>
          <ScopedWorkspace />
        </WorkspaceAccess>
      </Authenticated>
    </DashboardErrorBoundary>
  );
}

function ScopedWorkspace() {
  const context = useQuery(api.tenants.currentContext);
  if (context === undefined) return <LoadingWorkspace />;
  if (!context?.tenant) {
    return (
      <div style={pageStyle}>
        <div className="card card-pad" role="alert">
          <h1 style={{ fontSize: 20 }}>Workspace details are unavailable</h1>
          <p className="muted">
            Ask your administrator to check your workspace membership.
          </p>
          <a className="btn ghost" href="/">
            Open V1
          </a>
        </div>
      </div>
    );
  }
  return (
    <DashboardErrorBoundary key={context.tenant.id + ":" + context.member.id}>
      <LiveWorkspace context={context} />
    </DashboardErrorBoundary>
  );
}

type WorkspaceContext = NonNullable<
  ReturnType<typeof useQuery<typeof api.tenants.currentContext>>
>;

function actionError(error: unknown) {
  if (error && typeof error === "object" && "data" in error) {
    const data = (error as { data: unknown }).data;
    if (typeof data === "string") return data;
  }
  return error instanceof Error
    ? error.message
    : "The request could not finish.";
}

function LiveWorkspace({ context }: { context: WorkspaceContext }) {
  const drives = useQuery(api.drives.list);
  const agents = useQuery(api.drives.listMachines);
  const scans = useQuery(api.scans.list);
  const jobs = useQuery(api.cleanup.listJobs);
  const audit = useQuery(api.audit.list);
  const analysis = useQuery(api.scans.analysisStatus);
  const queueScan = useMutation(api.drives.requestScan);
  const queueAnalysis = useMutation(api.scans.requestAnalysis);
  const { signOut } = useAuthActions();
  const [now, setNow] = useState(() => Date.now());
  const actionPending = useRef(false);
  const mounted = useRef(true);
  const canRequest = SCAN_ROLES.has(context.member.role);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const model = useMemo(() => {
    if (
      drives === undefined ||
      agents === undefined ||
      scans === undefined ||
      jobs === undefined ||
      audit === undefined ||
      analysis === undefined
    ) {
      return null;
    }
    return makeDashboardModel({
      context,
      drives,
      agents,
      scans,
      jobs,
      audit,
      analysis,
      now,
    });
  }, [context, drives, agents, scans, jobs, audit, analysis, now]);

  const requestScans = useCallback(
    async (driveIds: string[]) => {
      if (!canRequest) {
        throw new Error("Your workspace role cannot request scans.");
      }
      if (actionPending.current) {
        throw new Error("Another request is still being submitted.");
      }
      const selected = [...new Set(driveIds)];
      if (!selected.length) throw new Error("Select a drive to scan.");
      if (selected.length > 100) {
        throw new Error("Select up to 100 drives per request.");
      }
      const knownDrives = new Map(
        (drives || []).map((drive) => [String(drive._id), drive]),
      );
      if (selected.some((id) => !knownDrives.has(id))) {
        throw new Error("The selected drives changed. Refresh and try again.");
      }
      actionPending.current = true;
      let queued = 0;
      const failures: string[] = [];
      try {
        for (const driveId of selected) {
          if (!mounted.current) break;
          try {
            const result = await queueScan({ driveId });
            queued += result.queued;
          } catch (error) {
            failures.push(
              (knownDrives.get(driveId)?.label || "Drive") +
                ": " +
                actionError(error),
            );
          }
        }
        const message = queued
          ? queued +
            " drive scan request" +
            (queued === 1 ? "" : "s") +
            " queued. The owning agents will pick them up."
          : "No new requests were queued. Existing requests may already be waiting or running.";
        if (failures.length && queued === 0) {
          throw new Error(failures.join(" "));
        }
        return (
          message +
          (failures.length
            ? " Some requests could not be queued: " + failures.join(" ")
            : "")
        );
      } finally {
        actionPending.current = false;
      }
    },
    [canRequest, drives, queueScan],
  );

  const requestAnalysis = useCallback(async () => {
    if (!canRequest) {
      throw new Error("Your workspace role cannot request analysis.");
    }
    if (actionPending.current) {
      throw new Error("Another request is still being submitted.");
    }
    actionPending.current = true;
    try {
      const result = await queueAnalysis({});
      return (
        result.message ||
        (result.scheduled ? "Analysis queued." : "Analysis was not queued.")
      );
    } finally {
      actionPending.current = false;
    }
  }, [canRequest, queueAnalysis]);

  if (!model) return <LoadingWorkspace />;
  return (
    <DashboardDraft
      data={model}
      mode="live"
      canRequest={canRequest}
      onRequestScans={requestScans}
      onRequestAnalysis={requestAnalysis}
      onSignOut={signOut}
    />
  );
}
