import path from "node:path";
import fs from "node:fs";
import { windowsCatalogRoot } from "@driveos/shared";
import { samePhysicalDirectory } from "./catalogRoots.js";
import { directoryIdentity, type DirectoryIdentity } from "./watchQueue.js";

function ordinaryWindowsPath(value: string): string {
  if (value.startsWith("\\\\?\\")) {
    const tail = value.slice(4);
    if (/^[a-z]:\\/i.test(tail)) return tail;
    if (/^UNC\\[^\\]+\\[^\\]+(?:\\|$)/i.test(tail)) return `\\\\${tail.slice(4)}`;
    throw new Error("This Windows namespace cannot be watched safely. Use a drive-letter or UNC folder path.");
  }
  if (value.startsWith("\\\\.\\"))
    throw new Error("Windows device paths cannot be watched safely. Use a drive-letter or UNC folder path.");
  return value;
}

// Chokidar 3 interprets an extended namespace prefix as a glob and cannot watch
// it reliably. Use the equivalent verified native path only for notifications;
// metadata, hashes, receipts and deletion CAS keep the exact catalog prefix.
export function watchTransport(
  catalogRoot: string,
  platform = process.platform,
  inspect: (value: string) => DirectoryIdentity = directoryIdentity,
  resolve: (value: string) => string = value => fs.realpathSync.native(value),
): { watchRoot: string; catalogPath: (eventPath: string) => string } {
  if (platform !== "win32") return { watchRoot: catalogRoot, catalogPath: value => value };
  let watchRoot: string;
  try { watchRoot = ordinaryWindowsPath(catalogRoot); }
  catch (error) {
    if (!catalogRoot.startsWith("\\\\?\\")) throw error;
    // A volume-GUID path has no syntactic drive-letter equivalent. A mounted
    // ordinary path may be used only when the filesystem resolves it and its
    // physical identity is verified below; never strip the opaque prefix.
    watchRoot = ordinaryWindowsPath(resolve(catalogRoot));
    if (windowsCatalogRoot(watchRoot) === null) throw error;
  }
  if (watchRoot === catalogRoot) return { watchRoot, catalogPath: value => value };
  if (!path.win32.isAbsolute(watchRoot) || !samePhysicalDirectory(inspect(catalogRoot), inspect(watchRoot)))
    throw new Error("Cannot verify the namespace watch transport's physical directory. Use the original root.");
  return { watchRoot, catalogPath(eventPath) {
    const nativePath = ordinaryWindowsPath(eventPath);
    if (!path.win32.isAbsolute(nativePath)) throw new Error("Watcher notification is not an absolute path.");
    const relative = path.win32.relative(watchRoot, nativePath);
    if (relative === ".." || relative.startsWith("..\\") || path.win32.isAbsolute(relative))
      throw new Error("Watcher notification is outside its verified transport root.");
    return path.win32.join(catalogRoot, relative);
  } };
}
