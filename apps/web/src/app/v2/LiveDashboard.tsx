"use client";

import { Component, type ReactNode } from "react";
import {
  Authenticated,
  AuthLoading,
  Unauthenticated,
  useQuery,
} from "convex/react";
import { api } from "@/convexApi";
import { LoginScreen } from "@/screens/screens-login";
import { WorkspaceAccess } from "@/screens/workspace-access";
import V2Workspace from "./V2Workspace";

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
      <V2Workspace context={context} />
    </DashboardErrorBoundary>
  );
}
