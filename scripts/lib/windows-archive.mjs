import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync } from "node:child_process";

export function windowsArchiveEnvironment(source) {
  const env = { ...source };
  // Windows PowerShell 5 must discover its own .NET Framework modules. A build
  // launched from pwsh can otherwise inject PowerShell 7/.NET Core modules.
  for (const key of Object.keys(env)) if (key.toLowerCase() === "psmodulepath") delete env[key];
  return env;
}

export function runWindowsArchive(operation, source, destination, { env = process.env } = {}) {
  assert.equal(process.platform, "win32");
  assert.ok(["extract", "compress"].includes(operation));
  for (const filename of [source, destination]) assert.ok(path.isAbsolute(filename));
  const command = operation === "extract"
    ? "Expand-Archive -LiteralPath $env:DRIVEOS_ARCHIVE_SOURCE -DestinationPath $env:DRIVEOS_ARCHIVE_DEST -Force"
    : "Compress-Archive -LiteralPath $env:DRIVEOS_ARCHIVE_SOURCE -DestinationPath $env:DRIVEOS_ARCHIVE_DEST -Force";
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + command], {
    env: { ...windowsArchiveEnvironment(env), DRIVEOS_ARCHIVE_SOURCE: source, DRIVEOS_ARCHIVE_DEST: destination },
    encoding: "utf8", stdio: "pipe", windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024,
  });
}
