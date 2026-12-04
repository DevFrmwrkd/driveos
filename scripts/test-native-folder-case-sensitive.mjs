// Explicit Windows native check; a denied NTFS flag is a failure, never a pass
// or silent skip. Run on an authorized native Windows test runner. No installed
// app, protocol association, backend, or user media is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

assert.equal(process.platform, "win32", "This check requires native Windows NTFS.");
const desktop = process.env.DRIVEOS_TEST_DESKTOP_SOURCE_ROOT || fileURLToPath(new URL("../apps/desktop", import.meta.url));
const filename = path.join(desktop, "src/folderReveal.ts"), module = { exports: {} };
const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
new Function("require", "module", "exports", code)(createRequire(import.meta.url), module, module.exports);
const { resolveRevealPath } = module.exports;
const base = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-reveal-case-native-"));
const tracked = path.join(base, "Media"), sibling = path.join(base, "media");
try {
  const flag = spawnSync("fsutil.exe", ["file", "setCaseSensitiveInfo", base, "enable"], { encoding: "utf8", windowsHide: true });
  assert.equal(flag.status, 0, "Native folder check cannot enable the NTFS case-sensitive fixture: " + (flag.stderr || flag.stdout));
  fs.mkdirSync(tracked); fs.mkdirSync(sibling);
  const rootInfo = fs.statSync(tracked, { bigint: true }), siblingInfo = fs.statSync(sibling, { bigint: true });
  assert.notEqual(rootInfo.ino, siblingInfo.ino, "The fixture must contain physically distinct case-sensitive siblings.");
  const owned = path.join(tracked, "clip.mov"), outside = path.join(sibling, "clip.mov");
  fs.writeFileSync(owned, "tracked synthetic media"); fs.writeFileSync(outside, "untracked synthetic media");
  const status = { connected: true, machineId: "case-machine", tenantId: "case-tenant",
    convexUrl: "https://case-test.convex.cloud", scanRoots: [tracked] };
  const request = filePath => ({ machineId: status.machineId, tenantId: status.tenantId, backend: status.convexUrl, filePath });
  assert.equal(resolveRevealPath(request(owned), status), fs.realpathSync(owned));
  assert.throws(() => resolveRevealPath(request(outside), status), /unavailable/);
  const driveAlias = tracked.replace(/^[a-z]:/i, match => match.toLowerCase());
  assert.equal(resolveRevealPath(request(owned), { ...status, scanRoots: [driveAlias] }), fs.realpathSync(owned));
  const junction = path.join(tracked, "outside-link");
  fs.symlinkSync(sibling, junction, "junction");
  assert.throws(() => resolveRevealPath(request(path.join(junction, "clip.mov")), status), /unavailable/);
  assert.equal(fs.readFileSync(owned, "utf8"), "tracked synthetic media");
  assert.equal(fs.readFileSync(outside, "utf8"), "untracked synthetic media");
  console.log(JSON.stringify({ status: "passed", nativeCaseSensitive: true, checks: [
    "tracked file allowed", "case-distinct untracked sibling refused", "drive-letter alias allowed", "junction escape refused", "files unchanged",
  ] }));
} finally {
  const absolute = path.resolve(base);
  assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
  assert.ok(path.basename(absolute).startsWith("driveos-reveal-case-native-"));
  fs.rmSync(absolute, { recursive: true, force: true });
}
