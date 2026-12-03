import type { Metadata } from "next";
import LiveDashboard from "./LiveDashboard";

export const metadata: Metadata = {
  title: "DriveOS V2 — Storage overview",
  robots: { index: false, follow: false },
};

export default function DashboardV2Page() {
  return <LiveDashboard />;
}
