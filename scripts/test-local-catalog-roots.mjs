// Real Windows filesystem -> compiled agent -> HTTP -> disposable local Convex.
// A transparent loopback observer records real upload counts without mocking.
// Run normally, then --revoke <evidence-directory> after browser review.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backendUrl = process.env.DRIVEOS_TEST_URL || "http://127.0.0.1:3210";
const siteUrl = process.env.DRIVEOS_TEST_SITE_URL || "http://127.0.0.1:3211";
for (const value of [backendUrl, siteUrl]) {
  const url = new URL(value);
  assert.ok(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash,
  "Catalog root checks require plain loopback endpoints without credentials or paths.");
}
assert.ok(process.env.DRIVEOS_TEST_CATALOG_FIXTURE, "An explicit disposable catalog fixture app is required.");
const app = fs.realpathSync(process.env.DRIVEOS_TEST_CATALOG_FIXTURE);
const env = fs.readFileSync(path.join(app, ".env.local"), "utf8");
const envValue = key => env.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith(`${key}=`))?.slice(key.length + 1).split(" #")[0].replace(/^['"]|['"]$/g, "");
assert.match(envValue("CONVEX_DEPLOYMENT") || "", /^anonymous:[a-zA-Z0-9_-]+$/, "Only an anonymous local app is allowed.");
assert.equal(envValue("CONVEX_URL"), backendUrl, "Fixture app must own this exact loopback backend URL.");
const localConfig = JSON.parse(fs.readFileSync(path.join(app, ".convex/local/default/config.json"), "utf8"));
assert.equal(String(localConfig.ports.cloud), new URL(backendUrl).port, "Fixture cloud port must match.");
assert.equal(String(localConfig.ports.site), new URL(siteUrl).port, "Fixture site port must match.");
const artifactParent = path.resolve(process.env.DRIVEOS_TEST_DIRECTORY || path.join(app, "test-artifacts"));
const contained = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const privateJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
const client = new ConvexHttpClient(backendUrl, { logger: false });
async function signin(email, password, flow = "signIn") {
  const auth = await client.action(anyApi.auth.signIn, { provider: "password", params: {
    flow, email, password, name: "Physical Catalog Roots QA", orgName: `Physical Catalog Roots ${email.split("@")[0]}`,
  } });
  assert.ok(auth.tokens?.token, "Fixture account must have an authenticated session.");
  client.setAuth(auth.tokens.token);
  return (await client.query(anyApi.tenants.currentContext, {})).tenant.id;
}
const query = (module, name, args = {}) => client.query(anyApi[module][name], args);
const mutation = (module, name, args = {}) => client.mutation(anyApi[module][name], args);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

if (process.argv[2] === "--revoke") {
  assert.equal(process.argv.length, 4, "Usage: --revoke <owned evidence directory>.");
  const evidence = fs.realpathSync(process.argv[3]);
  assert.ok(contained(artifactParent, evidence) && evidence !== artifactParent, "Revocation requires this fixture app's owned evidence directory.");
  const control = JSON.parse(fs.readFileSync(path.join(evidence, "control.json"), "utf8"));
  assert.equal(control.kind, "driveos-catalog-roots-v1");
  assert.equal(control.app, app); assert.equal(control.backendUrl, backendUrl); assert.equal(control.siteUrl, siteUrl);
  assert.equal(await signin(control.email, control.password), control.tenantId);
  await mutation("agentAuth", "revokeMachineToken", { machineId: control.machineId });
  const agentConfigPath = path.join(evidence, "agent-home", "driveos-config.json");
  if (fs.existsSync(agentConfigPath)) {
    const config = JSON.parse(fs.readFileSync(agentConfigPath, "utf8"));
    assert.equal(config.machineName, control.machineName);
    delete config.authToken;
    privateJson(agentConfigPath, config);
  }
  const revokedAt = new Date().toISOString();
  privateJson(path.join(evidence, "revoked.json"), { machineId: control.machineId, revokedAt });
  const summaryPath = path.join(evidence, "summary.json");
  if (fs.existsSync(summaryPath)) {
    const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    privateJson(summaryPath, { ...summary, tokensActive: false, tokenRevokedAt: revokedAt });
  }
  process.stdout.write(`Revoked owned fixture agent token; preserved evidence: ${evidence}\n`);
} else {
assert.equal(process.argv.length, 2, "Run without arguments, or use --revoke <owned evidence directory>.");
assert.equal(process.platform, "win32", "This case/slash filesystem regression must run on Windows.");
const entry = process.env.DRIVEOS_TEST_AGENT_ENTRY || path.join(repository, "apps/agent/dist/index.js");
assert.ok(path.isAbsolute(entry) && fs.statSync(entry).isFile(), "Build the real agent before running this harness.");
const backendHttpEntry = path.join(path.dirname(entry), "backendHttp.js");
const compiledSource = fs.readFileSync(entry, "utf8") + (fs.existsSync(backendHttpEntry) ? fs.readFileSync(backendHttpEntry, "utf8") : "");
assert.match(compiledSource, /catalogRootProtocol:\s*1|X-DriveOS-Catalog-Root-Protocol/i, "Use the newly compiled root-protocol agent.");
assert.ok(typeof localConfig.adminKey === "string" && localConfig.adminKey.length > 0);
const admin = new ConvexHttpClient(backendUrl, { logger: false });
admin.setAdminAuth(localConfig.adminKey); // Only the bounded own-tenant generation query below.
fs.mkdirSync(artifactParent, { recursive: true });
const fixture = fs.mkdtempSync(path.join(artifactParent, "catalog-roots-"));
const media = path.join(fixture, "CatalogMedia");
const cacheFolder = path.join(media, "06_RENDERS_CACHE");
const home = path.join(fixture, "agent-home");
const storedRoot = media.toUpperCase();
const stamp = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
const email = `qa-physical-roots-${stamp}@driveos.test`;
const password = `LocalRoots-${crypto.randomBytes(20).toString("hex")}!`;
const results = [], trace = [], children = new Set(), physical = new Map();
const stableTime = new Date(Date.now() - 120_000);
let observer, observerUrl, machine, tenantId, watcher, watcherOutput = "", watcherLog = "nested-watcher.log", control, staleSession;
const record = (name, details = {}) => { results.push({ name, status: "passed", ...details }); process.stdout.write(`PASS ${name}\n`); };
const save = (name, value) => privateJson(path.join(fixture, name), value);
const checksum = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const generation = () => admin.query(anyApi.scans.captureAnalysisGeneration, { tenantId });
const rows = () => query("files", "list", { limit: 20 });
const drives = () => query("drives", "list");
const cache = () => JSON.parse(fs.readFileSync(path.join(home, "driveos-hash-cache.json"), "utf8"));
const environment = () => ({ ...process.env, DRIVEOS_AGENT_HOME: home, DRIVEOS_CONVEX_URL: observerUrl });
function writeOwned(file, fill) {
  assert.ok(contained(media, file), "Only generated media files may be written.");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 17, fill));
  fs.utimesSync(file, stableTime, stableTime);
  physical.set(file, { fill, hash: checksum(file) });
}
function assertPhysical() { for (const [file, expected] of physical) assert.equal(checksum(file), expected.hash, `Source bytes changed: ${file}`); }
function launch(args, label) {
  const child = spawn(process.execPath, [entry, ...args], { cwd: repository, env: environment(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let output = "";
  const log = path.join(fixture, `${label}.log`);
  if (label.endsWith("-watcher")) watcherLog = `${label}.log`;
  const append = data => { output += data; fs.appendFileSync(log, data); if (label.endsWith("-watcher")) watcherOutput += data; };
  child.stdout.on("data", append); child.stderr.on("data", append);
  child.finished = new Promise((resolve, reject) => { child.once("exit", code => { children.delete(child); resolve(code); }); child.once("error", reject); });
  return { child, output: () => output };
}
async function agent(args, label, { expectFailure = false } = {}) {
  const running = launch(args, label);
  const timeout = setTimeout(() => running.child.kill(), 90_000);
  const code = await running.child.finished.finally(() => clearTimeout(timeout));
  if (expectFailure) assert.notEqual(code, 0, `${label} unexpectedly succeeded; inspect ${path.join(fixture, `${label}.log`)}`);
  else assert.equal(code, 0, `${label} failed; inspect ${path.join(fixture, `${label}.log`)}`);
  return running.output();
}
async function stop(child) {
  if (!child || !children.has(child)) return;
  child.kill();
  let timer;
  await Promise.race([child.finished, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Owned agent did not stop.")), 5000); })]).finally(() => clearTimeout(timer));
}
async function waitFor(read, ready, label, timeout = 90_000) {
  const start = Date.now(); let nextNotice = 15_000;
  while (Date.now() - start < timeout) {
    if (watcher && !children.has(watcher)) throw new Error(`Owned watcher exited during ${label}; inspect ${watcherLog}.`);
    const value = await read(); if (ready(value)) return value;
    if (Date.now() - start >= nextNotice) { process.stdout.write(`Waiting for ${label} (${Math.round((Date.now() - start) / 1000)}s)\n`); nextNotice += 15_000; }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}
async function api(operation, body) {
  const response = await fetch(`${siteUrl}/api/${operation}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${machine.token}` }, body: JSON.stringify(body) });
  const value = await response.json();
  assert.equal(response.status, 200, `${operation}: ${JSON.stringify(value)}`); assert.equal(value.success, true);
  return value;
}
async function startObserver() {
  observer = http.createServer(async (request, response) => {
    try {
      assert.equal(request.method, "POST");
      assert.match(request.url || "", /^\/api\/[a-zA-Z]+$/, "Observer only forwards fixed agent API paths.");
      const chunks = []; let length = 0;
      for await (const chunk of request) { length += chunk.length; assert.ok(length < 4 * 1024 * 1024); chunks.push(chunk); }
      const bytes = Buffer.concat(chunks);
      const headers = new Headers();
      const hopByHop = new Set(["host", "connection", "content-length", "transfer-encoding", "expect", "upgrade", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer"]);
      for (const [name, value] of Object.entries(request.headers)) if (!hopByHop.has(name) && value !== undefined) {
        for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
      }
      const upstream = await fetch(`${siteUrl}${request.url}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
        headers, body: bytes });
      const result = Buffer.from(await upstream.arrayBuffer());
      const operation = request.url.slice("/api/".length);
      if (["uploadBatch", "registerDrive", "reportMissingFiles", "getCatalogReceipts", "resolveDrive", "removeDrive"].includes(operation)) {
        const submitted = JSON.parse(bytes.toString("utf8"));
        // Capture only catalog observations; never headers, auth or job leases.
        trace.push({ operation, status: upstream.status, driveId: submitted.driveId,
          files: submitted.files?.map(file => ({ path: file.path, fileId: file.fileId, catalogVersion: file.catalogVersion })),
          response: JSON.parse(result.toString("utf8")) });
      }
      response.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") || "application/json" });
      response.end(result);
    } catch (error) { response.writeHead(502, { "Content-Type": "application/json" }); response.end(JSON.stringify({ error: String(error) })); }
  });
  await new Promise((resolve, reject) => { observer.once("error", reject); observer.listen(0, "127.0.0.1", resolve); });
  observerUrl = `http://127.0.0.1:${observer.address().port}`;
}
function observedUploads(start) { return trace.slice(start).filter(call => call.operation === "uploadBatch"); }
function configureRoots(scanRoots) {
  const file = path.join(home, "driveos-config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(config.machineName, machine.machineName);
  config.scanRoots = scanRoots;
  privateJson(file, config);
}
const driveRows = driveId => query("files", "list", { driveId, limit: 20 });

// A narrow watcher must reconcile the same lexical path the real scanner wrote,
// even when that path traverses a junction or uses a Windows namespace prefix.
async function watchRecreation({ driveId, watchPath, expectedPath, physicalFile, label, untouched = [] }) {
  const baseline = await driveRows(driveId);
  const original = baseline.find(file => file.path === expectedPath);
  assert.ok(original, `${label}: the scanner must have cataloged the exact watched path.`);
  const cacheKey = `${expectedPath}-${fs.statSync(physicalFile).size}`;
  const receipt = cache()[cacheKey]?.catalogReceipt;
  assert.equal(receipt?.fileId, original._id);
  watcherOutput = "";
  watcher = launch(["watch", "--path", watchPath, "--interval-minutes", "1", "--debounce-seconds", "1"], `${label}-watcher`).child;
  await waitFor(async () => watcherOutput, output => output.includes(`[Watcher Started] Watching ${watchPath}`) && output.includes("[Watcher Ready]"),
    `${label} lexical watcher readiness`, 15_000);
  assert.ok(contained(media, physicalFile) && fs.lstatSync(physicalFile).isFile() && !fs.lstatSync(physicalFile).isSymbolicLink());
  fs.unlinkSync(physicalFile);
  const removed = await waitFor(() => driveRows(driveId), files => !files.some(file => file._id === original._id), `${label} deletion receipt`);
  assert.ok(trace.some(call => call.operation === "reportMissingFiles" && call.response.receipts?.some(item => item.path === expectedPath && item.status === "deleted")));
  for (const row of untouched) assert.deepEqual(removed.find(file => file._id === row._id), row, `${label}: another lexical path was changed.`);
  await waitFor(async () => !fs.existsSync(path.join(home, "driveos-scan.lock")), Boolean, `${label} deletion flush completion`, 15_000);
  const expected = physical.get(physicalFile);
  fs.writeFileSync(physicalFile, Buffer.alloc(1024 * 1024 + 17, expected.fill));
  fs.utimesSync(physicalFile, stableTime, stableTime);
  const recreated = await waitFor(() => driveRows(driveId), files => files.some(file => file._id === original._id && file.observationRevision > original.observationRevision), `${label} identical recreation`);
  const next = recreated.find(file => file._id === original._id);
  assert.equal(next.path, expectedPath);
  for (const row of untouched) assert.deepEqual(recreated.find(file => file._id === row._id), row);
  await waitFor(async () => cache()[cacheKey]?.catalogReceipt,
    current => current?.fileId === receipt.fileId && current.catalogVersion > receipt.catalogVersion,
    `${label} persisted recreation receipt`, 15_000);
  await waitFor(async () => !fs.existsSync(path.join(home, "driveos-scan.lock")), Boolean, `${label} recreation flush completion`, 15_000);
  await stop(watcher); watcher = undefined;
  assertPhysical();
  return recreated;
}

try {
  tenantId = await signin(email, password, "signUp");
  assert.deepEqual(await rows(), []); assert.deepEqual(await drives(), []);
  machine = await mutation("agentAuth", "issueMachineToken", { machineName: `PhysicalRoots-${stamp}` });
  control = { kind: "driveos-catalog-roots-v1", app, backendUrl, siteUrl, email, password, tenantId,
    machineId: machine.machineId, machineName: machine.machineName, media, storedRoot };
  save("control.json", control); save("browser-login.json", { email, password, backendUrl, siteUrl });
  const watchedFile = path.join(cacheFolder, "preview.dat"), protectedFile = path.join(media, "02_RAW", "take.mov");
  writeOwned(watchedFile, 65); writeOwned(protectedFile, 66);
  assert.notEqual(storedRoot, media, "Fixture root must have intentionally different spelling.");
  assert.equal(fs.realpathSync.native(storedRoot), fs.realpathSync.native(media));
  const legacy = await api("registerDrive", { label: "Existing legacy root", volumeId: `win32:${storedRoot}`, machineId: machine.machineId,
    ownerId: email, mountPath: storedRoot, capacityBytes: 10 ** 10, freeBytes: 9 * 10 ** 9, usedBytes: 10 ** 9, tier: "hot" });
  assert.equal(legacy.mountPath, storedRoot);
  await startObserver();
  await agent(["init", "--machine", machine.machineName, "--owner", email, "--convex", observerUrl, "--auth-token", machine.token,
    "--roots", media, "--full-hash", "--central-quarantine", "--quarantine", path.join(fixture, "quarantine")], "init");
  const initialStart = trace.length;
  await agent(["scan", "--path", storedRoot, "--full-hash"], "initial-legacy-root-scan");
  const initial = await rows();
  assert.equal(initial.length, 2); assert.equal((await drives()).length, 1);
  assert.ok(initial.every(file => file.driveId === legacy.driveId && file.path.startsWith(`${storedRoot}\\`)));
  assert.equal(observedUploads(initialStart).reduce((sum, call) => sum + call.response.newFiles, 0), 2);
  const baselineGeneration = await generation();
  const baseline = initial;
  for (const [label, spelling] of [["exact", storedRoot], ["original-case", media], ["lower-slashes", media.toLowerCase().replace(/\\/g, "/")]]) {
    const traceStart = trace.length;
    const output = await agent(["scan", "--path", spelling, "--full-hash"], `replay-${label}`);
    assert.match(output, /0 uploaded, 2 unchanged/);
    assert.equal(observedUploads(traceStart).length, 0);
    assert.deepEqual(await rows(), baseline); assert.equal(await generation(), baselineGeneration);
  }
  const forcedStart = trace.length;
  await agent(["scan", "--path", media.toLowerCase().replace(/\\/g, "/"), "--full-hash", "--force-full"], "force-full-alias-replay");
  const forced = observedUploads(forcedStart);
  assert.ok(forced.length > 0 && forced.reduce((sum, call) => sum + call.files.length, 0) === 2);
  assert.ok(forced.every(call => call.status === 200 && call.response.newFiles === 0 && call.response.changedFiles === 0));
  assert.deepEqual(await rows(), baseline); assert.equal(await generation(), baselineGeneration);
  assertPhysical();
  record("real scans preserve one legacy drive and exact file IDs, paths, revisions and generation across Windows aliases", { initialFiles: 2, forceFullNewFiles: 0, forceFullChangedFiles: 0 });

  const requested = await mutation("drives", "requestScan", { driveId: legacy.driveId });
  assert.equal(requested.queued, 1);
  const dashboardStart = trace.length;
  await agent(["run-jobs"], "dashboard-scan-job");
  const jobs = await query("cleanup", "listJobs");
  assert.equal(jobs.find(job => job._id === requested.jobIds[0]).status, "completed");
  assert.deepEqual(await rows(), baseline); assert.equal(await generation(), baselineGeneration);
  assert.equal(observedUploads(dashboardStart).length, 0); assertPhysical();
  record("dashboard scan jobs reuse the existing catalog and delta cache without new rows or uploads");

  const expectedPath = path.join(storedRoot, "06_RENDERS_CACHE", "preview.dat");
  const originalRow = baseline.find(file => file.path === expectedPath);
  assert.ok(originalRow);
  const cacheKey = `${expectedPath}-${fs.statSync(watchedFile).size}`;
  const originalReceipt = cache()[cacheKey].catalogReceipt;
  assert.equal(originalReceipt.fileId, originalRow._id);
  const nestedAlias = cacheFolder.toLowerCase().replace(/\\/g, "/");
  watcher = launch(["watch", "--path", nestedAlias, "--interval-minutes", "1", "--debounce-seconds", "1"], "nested-watcher").child;
  await waitFor(async () => watcherOutput,
    output => output.includes(`[Watcher Started] Watching ${path.join(storedRoot, "06_RENDERS_CACHE")}`) && output.includes("[Watcher Ready]"),
    "canonical nested watcher readiness", 15_000);
  assert.ok(contained(media, watchedFile) && fs.lstatSync(watchedFile).isFile() && !fs.lstatSync(watchedFile).isSymbolicLink());
  fs.unlinkSync(watchedFile);
  await waitFor(rows, files => files.length === 1 && files[0]._id !== originalRow._id, "real watcher deletion receipt");
  assert.ok(trace.some(call => call.operation === "reportMissingFiles" && call.response.receipts?.some(receipt => receipt.path === expectedPath && receipt.status === "deleted")));
  await waitFor(async () => !fs.existsSync(path.join(home, "driveos-scan.lock")), Boolean, "watcher deletion flush completion", 15_000);
  assert.equal(checksum(protectedFile), physical.get(protectedFile).hash);
  fs.writeFileSync(watchedFile, Buffer.alloc(1024 * 1024 + 17, physical.get(watchedFile).fill));
  fs.utimesSync(watchedFile, stableTime, stableTime);
  const recreated = await waitFor(rows, files => files.length === 2 && files.some(file => file._id === originalRow._id && file.observationRevision > originalRow.observationRevision), "real watcher identical recreation");
  const recreatedRow = recreated.find(file => file._id === originalRow._id);
  assert.equal(recreatedRow.path, expectedPath);
  const recreatedReceipt = await waitFor(async () => cache()[cacheKey]?.catalogReceipt,
    receipt => receipt?.fileId === originalReceipt.fileId && receipt.catalogVersion > originalReceipt.catalogVersion,
    "persisted watcher recreation receipt", 15_000);
  assert.equal(recreatedReceipt.fileId, originalReceipt.fileId);
  assert.ok(recreatedReceipt.catalogVersion > originalReceipt.catalogVersion);
  const active = await api("startScan", { machineId: machine.machineId, driveId: legacy.driveId, rootPath: storedRoot, agentVersion: "catalog-roots-local-e2e" });
  staleSession = active.sessionId;
  const stale = await api("reportMissingFiles", { machineId: machine.machineId, driveId: legacy.driveId, scanSessionId: staleSession, files: [originalReceipt] });
  assert.equal(stale.receipts[0].status, "conflict");
  assert.deepEqual(await rows(), recreated);
  assert.equal((await drives()).length, 1); assertPhysical();
  record("a differently cased nested watcher deletes and recreates the same row with exact receipts and a fresh CAS fence");
  await waitFor(async () => !fs.existsSync(path.join(home, "driveos-scan.lock")), Boolean, "watcher recreation flush completion", 15_000);
  await stop(watcher); watcher = undefined;
  const postWatchGeneration = await generation(), postWatch = await rows();
  const finalStart = trace.length;
  await agent(["scan", "--path", media.toLowerCase().replace(/\\/g, "/"), "--full-hash"], "post-watcher-alias-replay");
  assert.equal(observedUploads(finalStart).length, 0);
  assert.deepEqual(await rows(), postWatch); assert.equal(await generation(), postWatchGeneration); assertPhysical();
  record("scanner replay after watcher recreation retains both file IDs and uploads nothing");

  // Older local configs can retain several spellings of the same tracked root.
  // This file belongs only to the disposable agent home created above.
  const ownedConfigPath = path.join(home, "driveos-config.json");
  const ownedConfig = JSON.parse(fs.readFileSync(ownedConfigPath, "utf8"));
  const forgottenAlias = media.toLowerCase().replace(/\\/g, "/");
  ownedConfig.scanRoots = [...new Set([...ownedConfig.scanRoots, storedRoot, forgottenAlias])];
  privateJson(ownedConfigPath, ownedConfig);
  const beforeUnverifiedRemoval = { drives: await drives(), files: await rows(), generation: await generation() };
  const unverifiedRemoval = await api("removeDrive", { volumeId: `win32:${forgottenAlias}` });
  assert.equal(unverifiedRemoval.removed, false);
  assert.equal(unverifiedRemoval.reason, "catalog_root_verification_required");
  assert.deepEqual(await drives(), beforeUnverifiedRemoval.drives);
  assert.deepEqual(await rows(), beforeUnverifiedRemoval.files);
  assert.equal(await generation(), beforeUnverifiedRemoval.generation);
  record("an unverified backend root alias cannot remove another spelling's catalog");
  await agent(["forget-drive", "--path", forgottenAlias], "forget-root-alias");
  assert.deepEqual(JSON.parse(fs.readFileSync(ownedConfigPath, "utf8")).scanRoots, []);
  assert.deepEqual(await drives(), []);
  await waitFor(rows, files => files.length === 0, "owned removed-drive catalog purge", 15_000);
  const forgottenTraceStart = trace.length;
  const noRoots = await agent(["scan-now"], "scan-now-after-forget");
  assert.match(noRoots, /No folders are being tracked yet/);
  assert.equal(trace.length, forgottenTraceStart, "An empty root list must not register or upload a drive again.");
  assert.deepEqual(await drives(), []); assert.deepEqual(await rows(), []); assertPhysical();
  record("forgetting a Windows alias removes every configured spelling and a later scan-now cannot recreate its catalog");

  const junctionRoot = path.join(media, "JunctionCase", "Root");
  const junctionTarget = path.join(junctionRoot, "Target");
  const junctionLink = path.join(junctionRoot, "Link");
  const junctionFile = path.join(junctionTarget, "preview.dat");
  writeOwned(junctionFile, 67);
  assert.ok(contained(media, junctionLink) && contained(media, junctionTarget));
  fs.symlinkSync(junctionTarget, junctionLink, "junction");
  configureRoots([junctionRoot]);
  await agent(["scan", "--path", junctionRoot, "--full-hash"], "junction-initial-scan");
  const junctionDrive = (await drives()).find(drive => drive.mountPath === junctionRoot);
  assert.ok(junctionDrive);
  const junctionRows = await driveRows(junctionDrive._id);
  assert.equal(junctionRows.length, 2);
  const linkedPath = path.join(junctionLink, "preview.dat");
  const targetRow = junctionRows.find(file => file.path === junctionFile);
  assert.ok(targetRow);
  assert.ok(junctionRows.some(file => file.path === linkedPath));
  const afterJunctionWatch = await watchRecreation({ driveId: junctionDrive._id, watchPath: junctionLink,
    expectedPath: linkedPath, physicalFile: junctionFile, label: "junction", untouched: [targetRow] });
  const junctionReplay = trace.length;
  await agent(["scan", "--path", junctionRoot, "--full-hash", "--force-full"], "junction-forced-replay");
  assert.ok(observedUploads(junctionReplay).every(call => call.response.newFiles === 0 && call.response.changedFiles === 0));
  assert.deepEqual(await driveRows(junctionDrive._id), afterJunctionWatch);
  record("a real nested junction watcher deletes and recreates the scanner's Link path without changing Target catalog rows");

  const namespaceFolder = path.join(media, "NamespaceCase");
  const namespaceFile = path.join(namespaceFolder, "06_RENDERS_CACHE", `long-${"a".repeat(60)}`,
    `long-${"b".repeat(60)}`, `long-${"c".repeat(60)}`, "preview.dat");
  assert.ok(namespaceFile.length > 260, "Namespace regression must exercise an actual long child path.");
  writeOwned(namespaceFile, 68);
  const namespaceRoot = path.toNamespacedPath(namespaceFolder);
  const namespaceCatalogPath = path.join(namespaceRoot, path.relative(namespaceFolder, namespaceFile));
  assert.notEqual(namespaceRoot, namespaceFolder);
  assert.ok(fs.statSync(namespaceRoot).isDirectory());
  configureRoots([namespaceRoot]);
  await agent(["scan", "--path", namespaceRoot, "--full-hash"], "namespace-initial-scan");
  const namespaceDrive = (await drives()).find(drive => drive.mountPath === namespaceRoot);
  assert.ok(namespaceDrive);
  assert.equal((await driveRows(namespaceDrive._id)).length, 1);
  assert.equal((await driveRows(namespaceDrive._id))[0].path, namespaceCatalogPath);
  const namespaceBefore = await driveRows(namespaceDrive._id), namespaceGeneration = await generation();
  const namespaceReplay = trace.length;
  await agent(["scan", "--path", namespaceRoot, "--full-hash", "--force-full"], "namespace-forced-replay");
  assert.ok(observedUploads(namespaceReplay).length > 0);
  assert.ok(observedUploads(namespaceReplay).every(call => call.response.newFiles === 0 && call.response.changedFiles === 0));
  assert.deepEqual(await driveRows(namespaceDrive._id), namespaceBefore);
  assert.equal(await generation(), namespaceGeneration);
  record("an exact extended Windows namespace root scans and replays a long child path without duplicate records", { childPathLength: namespaceFile.length });
  await watchRecreation({ driveId: namespaceDrive._id, watchPath: namespaceRoot,
    expectedPath: namespaceCatalogPath, physicalFile: namespaceFile, label: "namespace" });
  record("an exact extended Windows namespace watcher deletes and recreates its original catalog record");

  const caseParent = path.join(media, "CaseSensitiveCase");
  assert.ok(contained(media, caseParent));
  fs.mkdirSync(caseParent);
  const caseFlag = spawnSync("fsutil.exe", ["file", "setCaseSensitiveInfo", caseParent, "enable"],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  save("case-sensitive-capability.json", { status: caseFlag.status, error: caseFlag.error?.message,
    stdout: caseFlag.stdout, stderr: caseFlag.stderr, directory: caseParent });
  if (caseFlag.status === 0) {
    const trackedCaseRoot = path.join(caseParent, "Studio"), otherCaseRoot = path.join(caseParent, "STUDIO");
    const trackedCaseFile = path.join(trackedCaseRoot, "06_RENDERS_CACHE", "preview.dat");
    const otherCaseFile = path.join(otherCaseRoot, "06_RENDERS_CACHE", "preview.dat");
    writeOwned(trackedCaseFile, 69); writeOwned(otherCaseFile, 70);
    assert.notEqual(fs.statSync(trackedCaseRoot, { bigint: true }).ino, fs.statSync(otherCaseRoot, { bigint: true }).ino,
      "The owned case-sensitive fixture must contain distinct physical directories.");
    configureRoots([trackedCaseRoot]);
    await agent(["scan", "--path", trackedCaseRoot, "--full-hash"], "case-sensitive-initial-scan");
    const beforeWrongForget = { config: fs.readFileSync(ownedConfigPath, "utf8"), drives: await drives(), files: await rows(), generation: await generation() };
    await agent(["forget-drive", "--path", otherCaseRoot], "case-sensitive-wrong-forget", { expectFailure: true });
    assert.equal(fs.readFileSync(ownedConfigPath, "utf8"), beforeWrongForget.config);
    assert.deepEqual(await drives(), beforeWrongForget.drives);
    assert.deepEqual(await rows(), beforeWrongForget.files);
    assert.equal(await generation(), beforeWrongForget.generation);
    assertPhysical();
    await agent(["forget-drive", "--path", trackedCaseRoot], "case-sensitive-exact-forget");
    assert.deepEqual(JSON.parse(fs.readFileSync(ownedConfigPath, "utf8")).scanRoots, []);
    assert.ok(!(await drives()).some(drive => drive.mountPath === trackedCaseRoot));
    assert.ok(!(await rows()).some(file => file.path.startsWith(trackedCaseRoot + path.sep)));
    assertPhysical();
    record("distinct case-sensitive Windows folders cannot untrack or delete one another's catalog while exact forgetting still works");
  } else {
    results.push({ name: "physical case-sensitive Windows folder forgetting", status: "skipped",
      reason: "This host cannot enable the case-sensitive flag on the owned disposable directory; runtime helper and backend fixtures cover distinct physical identities." });
    process.stdout.write("SKIP physical case-sensitive folders: this host denied the owned directory flag; see case-sensitive-capability.json.\n");
  }
} catch (error) {
  process.exitCode = 1;
  results.push({ name: "physical catalog roots local E2E", status: "failed", error: String(error?.stack || error) });
  process.stderr.write(`FAIL ${error?.stack || error}\n`);
} finally {
  const cleanup = [];
  for (const child of [...children]) { try { await stop(child); } catch (error) { cleanup.push(String(error)); } }
  watcher = undefined;
  if (staleSession && machine) {
    try { await api("completeScan", { sessionId: staleSession, status: "completed", errorsCount: 0 }); }
    catch (error) { cleanup.push(String(error)); }
  }
  // Restore only a missing generated file, so failed checks leave reviewable media.
  for (const [file, expected] of physical) if (!fs.existsSync(file)) {
    try { assert.ok(contained(media, file)); fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 17, expected.fill)); fs.utimesSync(file, stableTime, stableTime); }
    catch (error) { cleanup.push(String(error)); }
  }
  const configPath = path.join(home, "driveos-config.json");
  if (fs.existsSync(configPath)) {
    try { const config = JSON.parse(fs.readFileSync(configPath, "utf8")); config.convexUrl = siteUrl; privateJson(configPath, config); }
    catch (error) { cleanup.push(String(error)); }
  }
  if (observer) { observer.closeAllConnections(); await new Promise(resolve => observer.close(resolve)); }
  if (cleanup.length) process.exitCode = 1;
  save("http-observations.json", trace);
  save("summary.json", { fixture, backendUrl, siteUrl, media, storedRoot, tenantId, machineId: machine?.machineId,
    results, cleanup, tokensActive: Boolean(machine), tokenRevocation: "Run this script with --revoke and this evidence directory after browser review.",
    observer: "Transparent loopback proxy forwarding unchanged HTTP request/response bodies to the verified local backend; no authorization headers recorded.",
    physicalFiles: [...physical].map(([file, value]) => ({ file, sha256: value.hash })), ownedChildrenStopped: children.size === 0 });
  process.stdout.write(`Catalog roots evidence: ${fixture}\n`);
}
}
