import fs from "node:fs";
import path from "node:path";
import { registeredCatalogRoot, windowsCatalogRoot } from "@driveos/shared";
import { directoryIdentity, type DirectoryIdentity } from "./watchQueue.js";

// Windows can opt into case-sensitive directories. Lexically equivalent roots
// may then be distinct folders, so never switch prefixes on spelling alone.
export function verifiedCatalogRoot(
  requestedRoot: string,
  mountPath: unknown,
  platform = process.platform,
  inspect: (value: string) => DirectoryIdentity = directoryIdentity,
): string {
  const root = registeredCatalogRoot(requestedRoot, mountPath, platform);
  if (platform !== "win32" || root === requestedRoot) return root;
  let requested: DirectoryIdentity;
  let registered: DirectoryIdentity;
  try {
    requested = inspect(requestedRoot);
    registered = inspect(root);
    for (const identity of [requested, registered]) {
      if (![identity.realPath, identity.device, identity.inode, identity.birthtime].every(value => typeof value === "string" && value.length > 0) ||
        !/^[1-9]\d*$/.test(identity.inode)) throw new Error("Directory identity is unavailable.");
    }
  } catch {
    throw new Error("Cannot verify the registered catalog root's physical directory. Reconnect the drive before scanning.");
  }
  if (requested.device !== registered.device || requested.inode !== registered.inode || requested.birthtime !== registered.birthtime)
    throw new Error("Registered catalog root is a different physical directory. Use the original root before scanning.");
  return root;
}

// Forget every spelling of the same Windows root before removing its backend
// catalog, so a remaining scheduled alias cannot recreate and replay it.
export function withoutScanRoot(roots: string[], forgottenRoot: string, platform = process.platform): string[] {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const resolvedRoot = paths.resolve(forgottenRoot);
  const windowsRoot = platform === "win32" ? windowsCatalogRoot(resolvedRoot) : null;
  return roots.filter(candidate => {
    const resolved = paths.resolve(candidate);
    return windowsRoot === null ? resolved !== resolvedRoot : windowsCatalogRoot(resolved) !== windowsRoot;
  });
}

// Full scans enumerate the real child names. Match that spelling when a user
// types a differently cased watcher subdirectory below a configured scan root.
export function registeredWatchRoot(
  requestedRoot: string,
  requestedWatch: string,
  mountPath: unknown,
  platform = process.platform,
  realpath: (value: string) => string = value => fs.realpathSync.native(value),
) {
  const root = registeredCatalogRoot(requestedRoot, mountPath, platform);
  const paths = platform === "win32" ? path.win32 : path.posix;
  const relative = platform === "win32"
    ? paths.relative(realpath(requestedRoot), realpath(requestedWatch))
    : paths.relative(requestedRoot, requestedWatch);
  if (relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative))
    throw new Error("Watched path is outside the registered catalog root.");
  return paths.join(root, relative);
}
