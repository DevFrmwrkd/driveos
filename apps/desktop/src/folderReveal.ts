import fs from "fs";
import path from "path";

// A browser link is untrusted input. It can only reveal a verified local file;
// it never opens a file, runs a command, or changes the catalog.
export type RevealRequest = { machineId: string; tenantId: string; backend: string; filePath: string };
export type RevealStatus = {
  connected: boolean;
  machineId?: string;
  tenantId?: string;
  machineName?: string;
  convexUrl?: string;
  scanRoots: string[];
};
const MAX_LINK_LENGTH = 16_384;
const invalidLink = () => new Error("This DriveOS folder link is invalid. Open the file location from the dashboard again.");

export function backendOrigin(value: string): string {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) throw invalidLink();
  if (/^[a-z0-9-]+\.convex\.site$/.test(url.hostname)) url.hostname = url.hostname.replace(/\.site$/, ".cloud");
  return url.origin;
}

export function parseRevealLink(value: string): RevealRequest {
  if (typeof value !== "string" || value.length > MAX_LINK_LENGTH || /[\u0000-\u0020\u007f]/.test(value) || /%(?![0-9a-fA-F]{2})/.test(value)) throw invalidLink();
  let url: URL;
  try { url = new URL(value); } catch { throw invalidLink(); }
  if (url.protocol !== "driveos:" || url.hostname !== "reveal" || url.port || url.username || url.password ||
      url.hash || (url.pathname !== "" && url.pathname !== "/")) throw invalidLink();
  const keys = ["v", "machine", "tenant", "backend", "path"];
  if ([...url.searchParams.keys()].length !== keys.length || keys.some(key => url.searchParams.getAll(key).length !== 1) ||
      [...url.searchParams.keys()].some(key => !keys.includes(key)) || url.searchParams.get("v") !== "1") throw invalidLink();
  const machineId = url.searchParams.get("machine")!, tenantId = url.searchParams.get("tenant")!, filePath = url.searchParams.get("path")!;
  if (!/^[a-zA-Z0-9_-]{1,256}$/.test(machineId) || !/^[a-zA-Z0-9_-]{1,256}$/.test(tenantId) ||
      !filePath || filePath.length > 4096 || /[\u0000-\u001f\u007f]/.test(filePath)) throw invalidLink();
  let backend: string;
  try { backend = backendOrigin(url.searchParams.get("backend")!); } catch { throw invalidLink(); }
  return { machineId, tenantId, backend, filePath };
}

type RevealFileSystem = Pick<typeof fs, "realpathSync" | "lstatSync"> & {
  statSync: (filename: string, options: { bigint: true }) => Pick<fs.BigIntStats, "dev" | "ino" | "isDirectory">;
};
type Environment = { platform?: NodeJS.Platform; files?: RevealFileSystem };
function within(api: typeof path, root: string, target: string): boolean {
  const relative = api.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + api.sep) && !api.isAbsolute(relative);
}

function directoryIdentity(files: RevealFileSystem, directory: string): string {
  // Bigints preserve NTFS's complete file index. Numeric stat fields can round
  // distinct large indexes to the same value and are unsuitable for ownership.
  const entry = files.statSync(directory, { bigint: true });
  if (!entry.isDirectory() || typeof entry.dev !== "bigint" || typeof entry.ino !== "bigint" || entry.ino <= 0n)
    throw new Error("directory identity unavailable");
  return `${entry.dev}:${entry.ino}`;
}

function hasTrackedAncestor(files: RevealFileSystem, api: typeof path, target: string, roots: string[]): boolean {
  const identities = new Set<string>();
  for (const root of roots) {
    try { identities.add(directoryIdentity(files, root)); } catch { /* An unavailable root cannot authorize the reveal. */ }
  }
  if (!identities.size) return false;
  let current = api.dirname(target);
  // The input is limited to 4096 characters, so this also bounds every possible
  // ancestor walk without assuming that Windows directories ignore letter case.
  for (let depth = 0; depth < 4096; depth++) {
    if (identities.has(directoryIdentity(files, current))) return true;
    const parent = api.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

function localPath(value: string, platform: NodeJS.Platform, api: typeof path): boolean {
  if (!value || /[\u0000-\u001f\u007f]/.test(value) || !api.isAbsolute(value)) return false;
  if (platform === "win32") {
    if (!/^[a-zA-Z]:[\\/]/.test(value) || /[:"<>|?*]/.test(value.slice(2))) return false;
    return !value.slice(3).split(/[\\/]/).some(part => part === "." || part === ".." || /[ .]$/.test(part) ||
      /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part));
  }
  return value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") && !value.split("/").some(part => part === "." || part === "..");
}

export function resolveRevealPath(request: RevealRequest, status: RevealStatus, environment: Environment = {}): string {
  const platform = environment.platform || process.platform, files = environment.files || fs;
  const api = platform === "win32" ? path.win32 : path.posix;
  if (!status.connected || !status.machineId || !status.tenantId || !status.convexUrl)
    throw new Error("DriveOS could not verify this computer. Connect the desktop app and try again.");
  let localBackend: string;
  try { localBackend = backendOrigin(status.convexUrl); } catch { throw new Error("DriveOS could not verify this computer's workspace."); }
  if (request.backend !== localBackend || request.tenantId !== status.tenantId || request.machineId !== status.machineId)
    throw new Error("This file belongs to a different computer or workspace. Open this link on the computer listed in the dashboard.");
  if (!localPath(request.filePath, platform, api)) throw new Error("This is not a supported local file path. Use Copy path for network locations.");
  if (!Array.isArray(status.scanRoots) || status.scanRoots.length > 1000) throw new Error("The tracked folders could not be verified.");
  const roots = status.scanRoots.filter(root => typeof root === "string" && localPath(root, platform, api));
  if (!roots.some(root => within(api, root, request.filePath))) throw new Error("This file is outside the folders tracked by this computer.");
  try {
    const entry = files.lstatSync(request.filePath);
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("not-file");
    const actual = String(files.realpathSync(request.filePath));
    // A lexical Windows comparison is intentionally case-insensitive so normal
    // spelling aliases work. It is insufficient for final authorization: NTFS
    // also supports distinct directories named Media and media. Match actual
    // ancestor directory identities after realpath resolves junctions instead.
    const matchingRoots = roots.filter(root => within(api, root, request.filePath));
    if (!localPath(actual, platform, api) || !hasTrackedAncestor(files, api, actual, matchingRoots)) throw new Error("outside-root");
    return actual;
  } catch {
    throw new Error("The file is unavailable or is no longer in its tracked folder. Connect its drive, or scan again to update its location.");
  }
}

export type RevealDependencies = {
  getStatus: () => Promise<RevealStatus>;
  confirm: (filePath: string, machineName?: string) => Promise<boolean>;
  reveal: (filePath: string) => void;
  notify: (message: string) => Promise<void>;
  environment?: Environment;
};

// Serialize protocol events, including launch-before-ready and repeat browser
// handoffs. The bounded queue and in-flight dedup avoid stacked native dialogs.
export function createFolderRevealQueue(dependencies: RevealDependencies) {
  const pending: string[] = [], known = new Set<string>();
  let ready = false, working = false;
  let idle: (() => void)[] = [];
  async function run() {
    if (!ready || working) return;
    working = true;
    while (pending.length) {
      const link = pending.shift()!;
      try {
        const request = parseRevealLink(link), status = await dependencies.getStatus();
        const selected = resolveRevealPath(request, status, dependencies.environment);
        if (await dependencies.confirm(selected, status.machineName)) {
          // Recheck identity, roots and links after the user reviews the path.
          const current = resolveRevealPath(request, await dependencies.getStatus(), dependencies.environment);
          if (current !== selected) throw new Error("This file's location changed. Open it again from the dashboard.");
          dependencies.reveal(current);
        }
      } catch (error) {
        await dependencies.notify(error instanceof Error ? error.message : "DriveOS could not reveal this file.").catch(() => {});
      } finally { known.delete(link); }
    }
    working = false;
    for (const finish of idle) finish();
    idle = [];
  }
  return {
    enqueue(link: string): boolean {
      if (typeof link !== "string" || link.length > MAX_LINK_LENGTH || !/^driveos:/i.test(link) || known.has(link) || known.size >= 5) return false;
      known.add(link); pending.push(link); void run(); return true;
    },
    start() { ready = true; void run(); },
    drained() { return !working && !pending.length ? Promise.resolve() : new Promise<void>(resolve => idle.push(resolve)); },
  };
}

export function folderLinksFromArguments(args: string[]): string[] {
  return args.slice(0, 256).filter(value => typeof value === "string" && /^driveos:/i.test(value)).slice(0, 5);
}
