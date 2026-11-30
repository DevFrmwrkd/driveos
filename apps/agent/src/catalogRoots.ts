import fs from "node:fs";
import path from "node:path";
import { registeredCatalogRoot, windowsCatalogRoot } from "@driveos/shared";
import { directoryIdentity, type DirectoryIdentity } from "./watchQueue.js";

export function samePhysicalDirectory(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  return [a, b].every(identity => identity &&
    [identity.realPath, identity.device, identity.inode, identity.birthtime].every(value => typeof value === "string" && value.length > 0) &&
    /^[1-9]\d*$/.test(identity.inode)) &&
    a.device === b.device && a.inode === b.inode && a.birthtime === b.birthtime;
}

function* directoryNames(directory: string): Iterable<string> {
  const reader = fs.opendirSync(directory);
  try {
    for (let entry; (entry = reader.readSync()) !== null;) yield entry.name;
  } finally { reader.closeSync(); }
}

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

// Forget the literal root and its physically proven Windows aliases before a
// later scheduler cycle can recreate their removed catalog.
export function withoutScanRoot(
  roots: string[], forgottenRoot: string, platform = process.platform,
  inspect: (value: string) => DirectoryIdentity = directoryIdentity,
): string[] {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const resolvedRoot = paths.resolve(forgottenRoot);
  const windowsRoot = platform === "win32" ? windowsCatalogRoot(resolvedRoot) : null;
  return roots.filter(candidate => {
    const resolved = paths.resolve(candidate);
    if (resolved === resolvedRoot) return false;
    if (windowsRoot === null || windowsCatalogRoot(resolved) !== windowsRoot) return true;
    // A different spelling can be a different directory on case-sensitive
    // Windows volumes. Unavailable aliases stay scheduled until explicitly
    // forgotten by their original spelling or proven to be the same folder.
    try { return !samePhysicalDirectory(inspect(resolvedRoot), inspect(resolved)); }
    catch { return true; }
  });
}

// Full scans enumerate the real child names. Match that spelling when a user
// types a differently cased watcher subdirectory below a configured scan root.
export function registeredWatchRoot(
  requestedRoot: string,
  requestedWatch: string,
  mountPath: unknown,
  platform = process.platform,
  inspect: (value: string) => DirectoryIdentity = directoryIdentity,
  readNames: (directory: string) => Iterable<string> = directoryNames,
) {
  const root = verifiedCatalogRoot(requestedRoot, mountPath, platform, inspect);
  const paths = platform === "win32" ? path.win32 : path.posix;
  const relative = paths.relative(requestedRoot, requestedWatch);
  if (relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative))
    throw new Error("Watched path is outside the registered catalog root.");
  if (platform !== "win32") return paths.join(root, relative);

  // Keep the scanner's lexical path through junctions. Resolving realpath for
  // the suffix changes Root\Link into Root\Target and strands Link's records.
  const requestedIdentity = inspect(requestedWatch);
  const rootIdentity = inspect(root);
  const physicalRelative = paths.relative(rootIdentity.realPath, requestedIdentity.realPath);
  if (physicalRelative === ".." || physicalRelative.startsWith(`..${paths.sep}`) || paths.isAbsolute(physicalRelative))
    throw new Error("Watched path is outside the registered catalog root.");

  let watched = root;
  for (const part of relative.split(paths.sep).filter(Boolean)) {
    let exact: string | undefined, folded: string | undefined, ambiguous = false;
    for (const name of readNames(watched)) {
      if (name === part) { exact = name; break; }
      if (name.toLowerCase() === part.toLowerCase()) {
        if (folded !== undefined) ambiguous = true;
        else folded = name;
      }
    }
    const name = exact ?? (ambiguous ? undefined : folded);
    if (name === undefined) throw new Error("Cannot resolve the watched folder's catalog spelling. Use its exact path.");
    watched = paths.join(watched, name);
  }
  if (!samePhysicalDirectory(requestedIdentity, inspect(watched)))
    throw new Error("Registered watched path is a different physical directory. Use the original watched path.");
  return watched;
}
