export type FileLocationMetadata = {
  path?: string;
  drive?: string;
  machineId?: string;
  tenantId?: string;
  source?: string;
};

type Machine = { _id?: string; tenantId?: string; name?: string; platform?: string };
type Drive = { tenantId?: string; machineId?: string; name?: string; status?: string; tier?: string };

const identity = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

export function canonicalRevealBackend(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    if (url.protocol === "https:" && /^[a-z0-9-]+\.convex\.site$/.test(url.hostname))
      url.hostname = url.hostname.replace(/\.convex\.site$/, ".convex.cloud");
    return url.origin;
  } catch { return null; }
}

export function isRevealPath(value: unknown, platform: string): value is string {
  if (typeof value !== "string" || !value || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) return false;
  if (platform === "win32") {
    if (!/^[a-zA-Z]:[\\/]/.test(value) || /[:*?"<>|]/.test(value.slice(2))) return false;
    const parts = value.slice(3).split(/[\\/]/);
    return parts.every(part => part !== "." && part !== ".." && !/[. ]$/.test(part) &&
      !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part));
  }
  return ["darwin", "linux"].includes(platform) && value.startsWith("/") &&
    !value.startsWith("//") && !value.includes("\\") &&
    value.split("/").every(part => part !== "." && part !== "..");
}

export function revealLocationUrl(input: {
  machineId?: string; tenantId?: string; path?: string; platform?: string; backendUrl?: string;
}): string | null {
  const backend = canonicalRevealBackend(input.backendUrl);
  if (!identity(input.machineId) || !identity(input.tenantId) || !backend ||
    !isRevealPath(input.path, input.platform || "")) return null;
  const url = new URL("driveos://reveal");
  url.search = new URLSearchParams({ v: "1", machine: input.machineId, tenant: input.tenantId, backend, path: input.path }).toString();
  const result = url.toString();
  return result.length <= 16384 ? result : null;
}

/** Only joined tenant-owned rows can supply the computer and platform label. */
export function fileLocationContext(location: FileLocationMetadata, machines: readonly Machine[], drives: Record<string, Drive>) {
  const machine = location.tenantId && location.machineId
    ? machines.find(row => row._id === location.machineId && row.tenantId === location.tenantId)
    : undefined;
  const candidate = location.drive && Object.hasOwn(drives, location.drive) ? drives[location.drive] : undefined;
  const drive = location.tenantId && location.machineId && candidate?.tenantId === location.tenantId && candidate?.machineId === location.machineId ? candidate : undefined;
  const computerName = machine?.name || "Computer not reported";
  const driveName = drive?.name || "Drive not reported";
  const cloud = location.source === "cloud" || drive?.tier === "cloud" || drive?.status === "cloud";
  const local = location.source === "local" && Boolean(machine && drive) && !cloud;
  const label = machine?.platform === "darwin" ? "Open in Finder" : machine?.platform === "win32" ? "Open in File Explorer" : "Open in file manager";
  const explanation = cloud
    ? "This is a cloud location. Copy its path to find it in the connected service."
    : !local
      ? "Local computer or drive details are unavailable. Copy the path and open it on the computer that owns this file."
      : drive?.status === "offline"
        ? `This drive was last reported disconnected. Reconnect ${driveName} on ${computerName} before opening it.`
        : `Open this page on ${computerName} with ${driveName} connected. The desktop app checks this computer before opening the folder.`;
  return { computerName, driveName, platform: machine?.platform, local, label, explanation };
}
