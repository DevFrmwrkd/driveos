// Actual seven-to-five Convex schema transition on an owned anonymous backend.
// Synthetic metadata only; no physical file operations or hosted deployment.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { anyApi, makeFunctionReference } from "convex/server";
import { prepareIndexOnlyBackend } from "./prepare-index-only-backend.mjs";
import { installIndexOnlyLifecycle } from "./lib/index-only-lifecycle.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backendUrl = "http://127.0.0.1:3230", siteUrl = "http://127.0.0.1:3231";
const stamp = `IndexOnlyE2E-${crypto.randomBytes(10).toString("hex")}`;
const token = crypto.randomBytes(32).toString("hex");
const environment = { ...process.env };
for (const key of Object.keys(environment)) if (/^CONVEX_|^NEXT_PUBLIC_|^DRIVEOS_(?:TEST|CONVEX)_/.test(key)) delete environment[key];
Object.assign(environment, { CONVEX_AGENT_MODE: "anonymous", CONVEX_DISABLE_TELEMETRY: "1" });
const area = fs.mkdtempSync(path.join(path.dirname(repository), "driveos-index-only-e2e-"));
const app = path.join(area, "app"), evidence = path.join(area, "evidence"); fs.mkdirSync(evidence);
const cli = path.join(repository, "node_modules/convex/bin/main.js");
const results = [], privateValues = [token];
let backend, output = "", config;
const save = (name, value) => fs.writeFileSync(path.join(evidence, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
const record = (name, details = {}) => { lifecycle.throwIfInterrupted(); results.push({ name, status: "passed", ...details }); process.stdout.write(`PASS ${name}\n`); };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  await new Promise(resolve => server.close(resolve));
}
async function listenersReleased() {
  for (const port of [3230, 3231]) {
    try { await freePort(port); } catch (error) {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") return false;
      throw error;
    }
  }
  return true;
}
const ownedGroupExists = pid => {
  try { process.kill(-pid, 0); return true; } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
};
const signalOwnedGroup = (pid, signal) => {
  try { process.kill(-pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
};
async function waitForOwnedStop(child, processGroup, timeout) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const parentExited = child.exitCode !== null || child.signalCode !== null;
    const groupExited = !processGroup || !ownedGroupExists(child.pid);
    if (parentExited && groupExited && await listenersReleased()) return true;
    await delay(100);
  }
  return false;
}
async function stopOwnedBackend(child) {
  if (!child.pid) return true; // A spawn error created no owned process.
  assert.ok(Number.isInteger(child.pid) && child.pid > 0, "Expected the backend process created by this harness");
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null)
      spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 20000 });
    return waitForOwnedStop(child, false, 10000);
  }
  // detached:true below creates this child's own process group. Signal that
  // exact group, never a process discovered through a listening port. Convex's
  // CLI handles SIGINT by gracefully stopping its backend subprocess.
  signalOwnedGroup(child.pid, "SIGINT");
  if (await waitForOwnedStop(child, true, 10000)) return true;
  if (ownedGroupExists(child.pid)) signalOwnedGroup(child.pid, "SIGKILL");
  return waitForOwnedStop(child, true, 5000);
}
async function waitFor(read, ready, label, timeout = 180_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    lifecycle.throwIfInterrupted();
    if (backend && (backend.exitCode !== null || backend.signalCode !== null)) throw new Error(`Owned backend exited before ${label}`);
    try { const value = await lifecycle.run(read); if (ready(value)) return value; } catch (error) {
      lifecycle.throwIfInterrupted();
      if (String(error?.message).startsWith("Owned backend exited")) throw error;
    }
    await lifecycle.run(() => delay(250));
  }
  throw new Error(`Timed out waiting for ${label}; inspect redacted local diagnostics`);
}
function collectPrivateValues() {
  try {
    const local = JSON.parse(fs.readFileSync(path.join(app, ".convex/local/default/config.json"), "utf8"));
    privateValues.push(local.adminKey, local.instanceSecret);
  } catch {}
}
function redactedTail() {
  collectPrivateValues();
  let text = output;
  for (const value of privateValues) if (typeof value === "string" && value.length) text = text.split(value).join("<redacted>");
  return text.slice(-16000);
}
function redact(value) {
  collectPrivateValues();
  let text = JSON.stringify(value);
  for (const secret of privateValues) if (typeof secret === "string" && secret.length) text = text.split(secret).join("<redacted>");
  return JSON.parse(text);
}
const sortKeys = value => Array.isArray(value) ? value.map(sortKeys) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])])) : value;
const hash = value => crypto.createHash("sha256").update(JSON.stringify(sortKeys(value))).digest("hex");
let summary = { status: "failed", app, evidence, backendUrl, siteUrl, results };
const lifecycle = installIndexOnlyLifecycle({
  stop: () => backend ? stopOwnedBackend(backend) : true,
  onInterrupt(signal) {
    summary.status = "failed";
    summary.interruptedBy = signal;
    summary.error = `Interrupted by ${signal}`;
    process.stderr.write(`Interrupted by ${signal}; stopping the owned local backend.\n`);
  },
  save(result) {
    summary.ownedBackendStopped = result.stopped;
    if (result.error || !result.stopped) {
      summary.status = "failed";
      summary.cleanupError = String(result.error?.message || "Owned local backend tree or listeners did not stop");
    }
    if (result.signal) { summary.status = "failed"; summary.interruptedBy = result.signal; }
    // Read possible startup credentials before redacting any failure evidence.
    const diagnostics = redactedTail();
    save("summary.json", redact(summary));
    fs.writeFileSync(path.join(evidence, "backend-diagnostics.log"), diagnostics, { mode: 0o600 });
    process.stdout.write(`Local index-only results: ${path.join(evidence, "summary.json")}\n`);
  },
});
try {
  await lifecycle.run(() => freePort(3230)); await lifecycle.run(() => freePort(3231));
  assert.ok(fs.statSync(cli).isFile(), "Install locked dependencies first");
  const release = prepareIndexOnlyBackend({ repository, outputDirectory: app });
  const candidate = new Map(release.changedFiles.map(filename => [filename, fs.readFileSync(path.join(app, filename))]));
  for (const filename of candidate.keys()) fs.writeFileSync(path.join(app, filename),
    execFileSync("git", ["show", `${release.baseCommit}:${filename}`], { cwd: repository }));
  const template = fs.readFileSync(path.join(repository, "scripts/fixtures/qaIndexOnly.ts.template"), "utf8");
  assert.equal(template.split("__INDEX_ONLY_FIXTURE_GUARD__").length, 2);
  fs.writeFileSync(path.join(app, "convex/qaIndexOnly.ts"), template.replace("__INDEX_ONLY_FIXTURE_GUARD__", JSON.stringify(stamp)));
  fs.symlinkSync(path.join(repository, "node_modules"), path.join(app, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  lifecycle.throwIfInterrupted();
  backend = spawn(process.execPath, [cli, "dev", "--tail-logs", "disable", "--typecheck", "enable",
    "--local-cloud-port", "3230", "--local-site-port", "3231"],
  { cwd: app, env: environment, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  // A native interruption driver can retain the exact process it owns for
  // failure cleanup without discovering or killing a process through its port.
  if (process.send) process.send({ kind: "index-only-owned", backendPid: backend.pid, app, evidence });
  const capture = bytes => { output = (output + bytes).slice(-1_000_000); };
  backend.stdout.on("data", capture); backend.stderr.on("data", capture);
  backend.once("error", error => { output += String(error); });
  config = await waitFor(() => JSON.parse(fs.readFileSync(path.join(app, ".convex/local/default/config.json"), "utf8")), value =>
    value.deploymentName === "anonymous-agent" && value.ports?.cloud === 3230 && value.ports?.site === 3231, "owned anonymous configuration");
  privateValues.push(config.adminKey, config.instanceSecret);
  assert.ok(config.adminKey);
  await waitFor(async () => { const response = await fetch(`${backendUrl}/instance_name`, { signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(3000)]) });
    return response.ok ? response.text() : ""; }, value => value === config.deploymentName, "owned loopback instance");
  await waitFor(() => output, text => /Convex functions ready!/.test(text), "baseline functions");
  const localEnv = fs.readFileSync(path.join(app, ".env.local"), "utf8");
  assert.match(localEnv, /^CONVEX_DEPLOYMENT=anonymous:/m);
  assert.match(localEnv, /^CONVEX_URL=http:\/\/127\.0\.0\.1:3230(?:\s|$)/m);
  const admin = new ConvexHttpClient(backendUrl, { logger: false }); admin.setAdminAuth(config.adminKey);
  admin.setFetchOptions({ signal: lifecycle.signal });
  const schema = async () => JSON.parse((await admin.query(makeFunctionReference("_system/frontend/getSchemas"), {})).active);
  const fileIndexes = async () => (await schema()).tables.find(table => table.tableName === "files").indexes.map(index => index.indexDescriptor).sort();
  assert.equal((await fileIndexes()).length, 7);
  const seed = await admin.mutation(anyApi.qaIndexOnly.seed, { guard: stamp, tokenHash: crypto.createHash("sha256").update(token).digest("hex") });
  assert.equal(seed.guard, stamp);
  const identity = userId => { const client = new ConvexHttpClient(backendUrl, { logger: false });
    client.setFetchOptions({ signal: lifecycle.signal });
    client.setAdminAuth(config.adminKey, { subject: `${userId}|index-only-local`, issuer: backendUrl }); return client; };
  const own = identity(seed.owner.userId), deletedOnly = identity(seed.deletedUser.userId), empty = identity(seed.emptyUser.userId), viewer = identity(seed.viewer.userId);
  const snapshot = () => admin.query(anyApi.qaIndexOnly.snapshot, { guard: stamp });
  const analysisResults = [];
  const idle = async () => {
    const value = await waitFor(snapshot, state => state.analysisState.every(row => !row.scheduled), "synthetic analysis completion", 90_000);
    assert.equal(value.analysisState.length, 2);
    for (const state of value.analysisState) assert.equal(state.analysisStatus, "completed", state.analysisError || "Synthetic analysis did not complete successfully");
    analysisResults.push(value.analysisState.map(({ tenantId, analysisStatus }) => ({ tenantId, analysisStatus })));
    return value;
  };
  const agent = async (operation, body, expected = 200) => {
    lifecycle.throwIfInterrupted();
    const response = await fetch(`${siteUrl}/api/${operation}`, { method: "POST", redirect: "error", signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(20000)]),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json(); assert.equal(response.status, expected, `${operation}: ${JSON.stringify(result)}`); return result;
  };
  const session = await agent("startScan", { machineId: seed.machineId, driveId: seed.driveId, rootPath: seed.root, agentVersion: "index-only-e2e" });
  const uploadBody = { machineId: seed.machineId, driveId: seed.driveId, scanSessionId: session.sessionId, catalogReceiptProtocol: 1, files: [seed.upload] };
  const replayBefore = await agent("uploadBatch", uploadBody);
  assert.equal(replayBefore.newFiles, 0); assert.equal(replayBefore.changedFiles, 0);
  const fingerprint = Object.fromEntries(["path", "sizeBytes", "modifiedAtFile", "quickHash", "fullHash"].map(key => [key, seed.upload[key]]));
  const receiptBody = { machineId: seed.machineId, driveId: seed.driveId, scanSessionId: session.sessionId, files: [fingerprint] };
  const receiptsBefore = await agent("getCatalogReceipts", receiptBody);
  assert.equal(receiptsBefore.receipts.length, 1); assert.equal(receiptsBefore.receipts[0].catalogVersion, 7);
  record("baseline seven-index backend accepts a token-authenticated unchanged upload and returns stable CAS receipts");
  async function readFlows() {
    const outputs = [];
    for (const args of [{}, { projectId: seed.projectId }, { driveId: seed.driveId }, { classification: "DOCUMENT" }, { riskLevel: "green" }])
      outputs.push(await own.query(anyApi.files.list, { ...args, limit: 20 }));
    assert.deepEqual(outputs[0].map(row => row._id), seed.ownActiveIds);
    assert.deepEqual(outputs[1].map(row => row._id), seed.ownActiveIds);
    assert.deepEqual(outputs[2].map(row => row._id), seed.ownActiveIds);
    assert.deepEqual(outputs[3].map(row => row._id), [seed.ownActiveIds[0], seed.ownActiveIds[2]]);
    assert.deepEqual(outputs[4].map(row => row._id), [seed.ownActiveIds[1]]);
    assert.deepEqual((await own.query(anyApi.files.list, { limit: 1 })).map(row => row._id), seed.ownActiveIds.slice(0, 1));
    assert.deepEqual(await own.query(anyApi.files.list, { projectId: seed.foreignProject }), []);
    assert.deepEqual(await own.query(anyApi.files.list, { driveId: seed.foreignDrive }), []);
    assert.deepEqual(await deletedOnly.query(anyApi.files.list, {}), []);
    await assert.rejects(viewer.mutation(anyApi.scans.requestAnalysis, {}), /requires one of/);
    const pages = [];
    let cursor = null;
    for (let page = 0; page < 10; page++) {
      const result = await admin.query(anyApi.files.pageForAnalysis, { tenantId: seed.own, cursor, numItems: page === 0 ? 1 : 2 });
      pages.push(result);
      if (result.isDone) break;
      cursor = result.continueCursor;
    }
    assert.equal(pages[0].isDone, false); assert.equal(pages.at(-1).isDone, true);
    assert.deepEqual(pages.flatMap(page => page.files).map(row => row._id), seed.ownActiveIds);
    return { outputs, pages: pages.map(({ files, isDone }) => ({ files, isDone })) };
  }
  const beforeReads = await readFlows();
  assert.equal((await own.mutation(anyApi.scans.requestAnalysis, {})).scheduled, true);
  assert.equal((await deletedOnly.mutation(anyApi.scans.requestAnalysis, {})).scheduled, true);
  assert.equal((await empty.mutation(anyApi.scans.requestAnalysis, {})).scheduled, false);
  await idle();
  const before = await snapshot(), readyCount = (output.match(/Convex functions ready!/g) || []).length;
  record("baseline queries enforce active/deleted/tenant/role boundaries and deleted-only analysis existence");
  lifecycle.throwIfInterrupted();
  for (const [filename, bytes] of candidate) fs.writeFileSync(path.join(app, filename), bytes);
  await waitFor(() => output, text => (text.match(/Convex functions ready!/g) || []).length > readyCount, "index-only function refresh");
  await waitFor(fileIndexes, names => names.length === 5 && !names.includes("by_tenant") && !names.includes("by_project"), "five-index active schema");
  const after = await snapshot();
  assert.deepEqual(after, before, "Index-only transition must preserve every synthetic business document byte and ID");
  record("actual seven-to-five schema transition preserves all business documents, IDs, fingerprints, histories and references", {
    tables: Object.keys(before).length, files: before.files.length, businessDocumentSha256: hash(before),
  });
  assert.deepEqual(await readFlows(), beforeReads);
  const replayAfter = await agent("uploadBatch", uploadBody);
  assert.deepEqual(replayAfter, replayBefore);
  assert.deepEqual(await agent("getCatalogReceipts", receiptBody), receiptsBefore);
  assert.deepEqual((await snapshot()).files, before.files);
  record("five-index backend preserves dashboard lists, pagination, unchanged agent uploads and receipt IDs/CAS values");
  await admin.mutation(anyApi.qaIndexOnly.resetAnalysis, { guard: stamp });
  assert.equal((await own.mutation(anyApi.scans.requestAnalysis, {})).scheduled, true);
  assert.equal((await deletedOnly.mutation(anyApi.scans.requestAnalysis, {})).scheduled, true);
  assert.equal((await empty.mutation(anyApi.scans.requestAnalysis, {})).scheduled, false);
  await idle();
  assert.deepEqual((await snapshot()).files, before.files);
  record("actual active and deleted-only analysis requests still work after index removal without changing file records");
  const legacyBefore = (await snapshot()).files;
  const batches = [];
  for (let index = 0; index < 2; index++) batches.push(await admin.mutation(anyApi.tenants.backfillTablePage, { table: "files", tenantId: seed.own, batch: 2 }));
  assert.deepEqual(batches, [{ patched: 2, done: false }, { patched: 1, done: true }]);
  const legacyAfter = (await snapshot()).files;
  for (const row of legacyBefore) assert.deepEqual(legacyAfter.find(next => next._id === row._id), seed.legacyIds.includes(row._id) ? { ...row, tenantId: seed.own } : row);
  record("actual bounded tenant-prefix backfill includes active and deleted legacy files and preserves every other field");
  summary = { ...summary, status: "passed", baseCommit: release.baseCommit, baselineIndexes: 7, candidateIndexes: 5,
    checksPassed: results.length, files: before.files.length, businessDocumentSha256: hash(before), analysisResults, physicalFileOperations: 0, hostedCalls: 0 };
} catch (error) {
  process.exitCode = 1; summary.error = String(error?.stack || error); process.stderr.write(`FAIL ${redact(String(error.message || error))}\n`);
} finally {
  const result = await lifecycle.cleanup();
  if (!result.stopped || result.error) process.exitCode ||= 1;
  lifecycle.dispose();
}
