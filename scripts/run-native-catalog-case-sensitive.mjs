// CI-only lifecycle for a mandatory native Windows case-sensitive catalog check.
// Creates a fresh anonymous loopback app; never selects a linked/hosted project.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { exportJWK, exportPKCS8, generateKeyPair } from "jose";

assert.equal(process.platform, "win32", "The mandatory native case-sensitive check runs on Windows.");
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const systemDrive = process.env.SystemDrive || "C:";
assert.match(systemDrive, /^[a-z]:$/i);
const temporaryRoot = [os.tmpdir(), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Temp")]
  .filter(Boolean).map(directory => path.resolve(directory)).find(directory =>
    path.parse(directory).root.toLowerCase() === `${systemDrive}\\`.toLowerCase() && fs.existsSync(directory) && fs.statSync(directory).isDirectory());
assert.ok(temporaryRoot, "A system-volume temporary directory is required; hosted runner workspaces may use ReFS.");
const volume = spawnSync("fsutil.exe", ["fsinfo", "volumeinfo", systemDrive], { encoding: "utf8", windowsHide: true });
assert.equal(volume.status, 0, "Cannot verify the system volume filesystem for the mandatory native check.");
assert.match(volume.stdout, /File System Name\s*:\s*NTFS/i, "The mandatory native case-sensitive fixture requires NTFS.");
// Convex 1.40 resolves component-package symlinks before computing relative
// bundle paths. Its app and installed modules must share a volume. Only the
// physical native test directory requires the system volume's NTFS semantics.
const appTemporaryRoot = [process.env.RUNNER_TEMP, os.tmpdir(), path.dirname(repository)]
  .filter(Boolean).map(directory => path.resolve(directory)).find(directory =>
    path.parse(directory).root.toLowerCase() === path.parse(repository).root.toLowerCase() &&
    fs.existsSync(directory) && fs.statSync(directory).isDirectory());
assert.ok(appTemporaryRoot, "The anonymous app must share a volume with its component dependencies.");
const app = fs.mkdtempSync(path.join(appTemporaryRoot, "driveos-native-catalog-app-"));
const nativeArea = fs.mkdtempSync(path.join(temporaryRoot, "driveos-native-catalog-"));
const evidence = path.join(nativeArea, "test-artifacts");
fs.mkdirSync(evidence);
const backendUrl = "http://127.0.0.1:3210", siteUrl = "http://127.0.0.1:3211";
const cli = path.join(repository, "node_modules", "convex", "bin", "main.js");
assert.ok(fs.statSync(cli).isFile(), "Install the locked dependencies first.");
assert.ok(fs.statSync(path.join(repository, "apps", "agent", "dist", "index.js")).isFile(), "Build the real agent first.");
const target = path.join(repository, "scripts", "test-local-catalog-case-sensitive.mjs");
assert.ok(fs.statSync(target).isFile());

// Ignore every inherited deployment selector and credential. The fresh app has
// no owner .env files or linked configuration, and agent mode creates local data.
const environment = { ...process.env, CONVEX_AGENT_MODE: "anonymous", CONVEX_DISABLE_TELEMETRY: "1" };
for (const key of Object.keys(environment)) {
  if (/^CONVEX_(?!AGENT_MODE$|DISABLE_TELEMETRY$)/.test(key) || /^NEXT_PUBLIC_CONVEX_/.test(key) ||
      /^DRIVEOS_(?:CONVEX|TEST)_/.test(key)) delete environment[key];
}
const save = (name, value) => fs.writeFileSync(path.join(evidence, name), JSON.stringify(value, null, 2), { mode: 0o600 });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function requireFreePort(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  await new Promise(resolve => server.close(resolve));
}
async function waitFor(read, ready, label, timeoutMs = 180_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (backend && (backend.exitCode !== null || backend.signalCode !== null)) throw new Error(`Owned backend exited before ${label}.`);
    try { const value = await read(); if (ready(value)) return value; } catch (error) {
      if (error?.message?.startsWith("Owned backend exited")) throw error;
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}. Inspect the private fixture log.`);
}

let backend;
let backendOutput = "";
let result = { status: "failed", mandatoryNative: true, app, evidence };
const privateValues = [];
function safeBackendTail() {
  let text = backendOutput;
  // Include credentials even when initialization failed before the config was
  // read by the normal path. Never expose the private file itself as an artifact.
  try {
    const config = JSON.parse(fs.readFileSync(path.join(app, ".convex", "local", "default", "config.json"), "utf8"));
    privateValues.push(config.adminKey, config.instanceSecret);
  } catch {}
  for (const value of privateValues) if (typeof value === "string" && value.length) text = text.split(value).join("<redacted>");
  return text.slice(-12_000);
}
try {
  await requireFreePort(3210); await requireFreePort(3211);
  fs.cpSync(path.join(repository, "convex"), path.join(app, "convex"), { recursive: true });
  fs.mkdirSync(path.join(app, "packages", "shared"), { recursive: true });
  fs.cpSync(path.join(repository, "packages", "shared", "src"), path.join(app, "packages", "shared", "src"), { recursive: true });
  fs.symlinkSync(path.join(repository, "node_modules"), path.join(app, "node_modules"), "junction");
  const manifest = JSON.parse(fs.readFileSync(path.join(repository, "package.json"), "utf8"));
  fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "driveos-native-catalog-fixture", private: true,
    dependencies: manifest.dependencies, devDependencies: { typescript: manifest.devDependencies.typescript } }, null, 2));
  const capture = bytes => { backendOutput += bytes; fs.appendFileSync(path.join(evidence, "private-backend.log"), bytes); };
  backend = spawn(process.execPath, [cli, "dev", "--tail-logs", "disable", "--typecheck", "enable",
    "--local-cloud-port", "3210", "--local-site-port", "3211"],
  { cwd: app, env: environment, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  backend.stdout.on("data", capture); backend.stderr.on("data", capture);
  backend.once("error", error => { backendOutput += String(error); });
  const configPath = path.join(app, ".convex", "local", "default", "config.json");
  const config = await waitFor(() => JSON.parse(fs.readFileSync(configPath, "utf8")), value =>
    value.deploymentName === "anonymous-agent" && value.ports?.cloud === 3210 && value.ports?.site === 3211, "owned anonymous configuration");
  assert.equal(config.deploymentName, "anonymous-agent");
  assert.ok(config.adminKey && typeof config.adminKey === "string");
  await waitFor(async () => { const response = await fetch(`${backendUrl}/instance_name`, { signal: AbortSignal.timeout(3000) });
    return response.ok ? response.text() : ""; }, name => name === config.deploymentName, "owned loopback backend");
  await waitFor(() => backendOutput, text => /Convex functions ready!/.test(text), "initial function preparation");
  const envPath = path.join(app, ".env.local");
  let envText = fs.readFileSync(envPath, "utf8");
  assert.match(envText, /^CONVEX_DEPLOYMENT=anonymous:/m);
  assert.match(envText, /^CONVEX_URL=http:\/\/127\.0\.0\.1:3210(?:\s|$)/m);
  // The CLI's plain Node app detection may omit the site variable. Store only
  // this verified local URL, so the target harness can validate both endpoints.
  if (!/^CONVEX_SITE_URL=/m.test(envText)) fs.appendFileSync(envPath, `\nCONVEX_SITE_URL=${siteUrl}\n`);
  const keys = await generateKeyPair("RS256", { extractable: true });
  const privateKey = (await exportPKCS8(keys.privateKey)).trimEnd().replace(/\n/g, " ");
  const publicKey = await exportJWK(keys.publicKey);
  privateValues.push(privateKey);
  const response = await fetch(`${backendUrl}/api/update_environment_variables`, { method: "POST", redirect: "error",
    signal: AbortSignal.timeout(20_000), headers: { Authorization: `Convex ${config.adminKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ changes: [
      { name: "JWT_PRIVATE_KEY", value: privateKey },
      { name: "JWKS", value: JSON.stringify({ keys: [{ use: "sig", ...publicKey }] }) },
      { name: "SITE_URL", value: "http://localhost:3215" },
      { name: "DRIVEOS_AUTO_ANALYSIS", value: "false" },
    ] }) });
  assert.ok(response.ok, `Local fixture environment update returned HTTP ${response.status}.`);
  await response.arrayBuffer();
  const child = spawn(process.execPath, [target], { cwd: repository, env: { ...environment,
    DRIVEOS_TEST_CATALOG_FIXTURE: app, DRIVEOS_TEST_DIRECTORY: evidence,
    DRIVEOS_TEST_URL: backendUrl, DRIVEOS_TEST_SITE_URL: siteUrl }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const captureTest = bytes => { fs.appendFileSync(path.join(evidence, "native-case-sensitive.log"), bytes); process.stdout.write(bytes); };
  child.stdout.on("data", captureTest); child.stderr.on("data", captureTest);
  const timeout = setTimeout(() => child.kill(), 180_000);
  const code = await new Promise((resolve, reject) => { child.once("close", resolve); child.once("error", reject); })
    .finally(() => clearTimeout(timeout));
  assert.equal(code, 0, "Mandatory native case-sensitive catalog check failed; no skip is accepted.");
  const runs = fs.readdirSync(evidence).filter(name => name.startsWith("catalog-case-sensitive-"));
  assert.equal(runs.length, 1, "The native check must create exactly one owned evidence directory.");
  const proof = JSON.parse(fs.readFileSync(path.join(evidence, runs[0], "summary.json"), "utf8"));
  assert.equal(proof.mandatoryNative, true);
  assert.equal(proof.filesystem, "NTFS");
  assert.equal(proof.flagEnabled, true);
  assert.equal(proof.distinctInodes, true);
  assert.ok(!proof.failure);
  assert.equal(proof.results.length, 7);
  assert.ok(proof.results.every(check => check.status === "passed"), "Every native check must pass; skips are forbidden.");
  assert.deepEqual(proof.cleanup, []);
  assert.equal(proof.tokenRevoked, true);
  assert.equal(proof.ownedChildrenStopped, true);
  result = { ...result, status: "passed", nativeExitCode: code, checksPassed: proof.results.length,
    filesystem: proof.filesystem, flagEnabled: proof.flagEnabled, distinctInodes: proof.distinctInodes,
    tokenRevoked: proof.tokenRevoked, ownedChildrenStopped: proof.ownedChildrenStopped };
} catch (error) {
  process.exitCode = 1;
  result = { ...result, error: String(error?.stack || error) };
  process.stderr.write(`FAIL ${error.message}\n`);
} finally {
  if (backend && backend.exitCode === null && backend.signalCode === null) {
    // Only the process tree spawned above is stopped; never kill by port/name.
    const stopped = spawnSync("taskkill.exe", ["/PID", String(backend.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 20_000 });
    if (stopped.status !== 0) { result.status = "failed"; result.cleanupError = "Could not stop the owned backend process tree."; process.exitCode = 1; }
  }
  save("runner-summary.json", result);
  fs.writeFileSync(path.join(evidence, "backend-diagnostics.log"), safeBackendTail(), { mode: 0o600 });
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `evidence=${evidence}\n`);
  process.stdout.write(`Mandatory native fixture results: ${path.join(evidence, "runner-summary.json")}\n`);
}
