// Real HTTP/database regression using fresh workspaces on a disposable backend.
// No helper functions, production access, physical file operations or clock edits.
// DRIVEOS_TEST_CATALOG_FIXTURE must identify the app owning the loopback ports.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { anyApi, makeFunctionReference } from "convex/server";

const backendUrl = process.env.DRIVEOS_TEST_URL || "http://127.0.0.1:3210";
const siteUrl = process.env.DRIVEOS_TEST_SITE_URL || "http://127.0.0.1:3211";
for (const value of [backendUrl, siteUrl]) {
  const url = new URL(value);
  assert.ok(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash,
  "Catalog identity checks require plain loopback endpoints without credentials or paths.");
}
assert.ok(process.env.DRIVEOS_TEST_CATALOG_FIXTURE, "An explicit disposable catalog fixture app is required.");
const app = fs.realpathSync(process.env.DRIVEOS_TEST_CATALOG_FIXTURE);
const env = fs.readFileSync(path.join(app, ".env.local"), "utf8");
const envValue = key => env.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith(`${key}=`))?.slice(key.length + 1).split(" #")[0].replace(/^['"]|['"]$/g, "");
assert.match(envValue("CONVEX_DEPLOYMENT") || "", /^anonymous:[a-zA-Z0-9_-]+$/, "Only an anonymous local app is allowed.");
assert.equal(envValue("CONVEX_URL"), backendUrl, "The fixture app must own this exact loopback backend URL.");
const config = JSON.parse(fs.readFileSync(path.join(app, ".convex/local/default/config.json"), "utf8"));
assert.equal(String(config.ports.cloud), new URL(backendUrl).port, "Fixture cloud port must match.");
assert.equal(String(config.ports.site), new URL(siteUrl).port, "Fixture site port must match.");
assert.ok(typeof config.adminKey === "string" && config.adminKey.length > 0, "Local admin credentials are required for bounded read-only evidence.");

const admin = new ConvexHttpClient(backendUrl, { logger: false });
admin.setAdminAuth(config.adminKey);
const artifactParent = process.env.DRIVEOS_TEST_DIRECTORY || path.join(app, "test-artifacts");
fs.mkdirSync(artifactParent, { recursive: true });
const fixture = fs.mkdtempSync(path.join(artifactParent, "catalog-identity-"));
const stamp = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
const password = `LocalCatalog-${crypto.randomBytes(20).toString("hex")}!`;
const results = [], accounts = [], machines = [], sessions = [], reservations = [];
const record = (name, details = {}) => {
  results.push({ name, status: "passed", ...details });
  process.stdout.write(`PASS ${name}\n`);
};
const save = (name, value) => fs.writeFileSync(path.join(fixture, name), JSON.stringify(value, null, 2), { mode: 0o600 });
const query = (account, module, name, args = {}) => account.client.query(anyApi[module][name], args);
const mutation = (account, module, name, args = {}) => account.client.mutation(anyApi[module][name], args);
async function api(machine, operation, body, expectedStatus = 200) {
  const response = await fetch(`${siteUrl}/api/${operation}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${machine.token}` }, body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, expectedStatus, `${operation}: ${JSON.stringify(result)}`);
  if (expectedStatus === 200) assert.equal(result.success, true, `${operation} must acknowledge success.`);
  return result;
}
async function tableRows(table) {
  const page = await admin.query(makeFunctionReference("_system/cli/tableData"), {
    table, order: "asc", paginationOpts: { cursor: null, numItems: 100 },
  });
  assert.equal(page.isDone, true, `Disposable ${table} fixture exceeded its 100-row read bound.`);
  return page.page;
}
const catalogRows = async () => (await tableRows("files")).filter(file => accounts.some(account => account.tenantId === file.tenantId));
const generation = account => admin.query(anyApi.scans.captureAnalysisGeneration, { tenantId: account.tenantId });
async function signup(label) {
  const email = `qa-catalog-${label}-${stamp}@driveos.test`;
  const client = new ConvexHttpClient(backendUrl, { logger: false });
  const auth = await client.action(anyApi.auth.signIn, { provider: "password", params: {
    flow: "signUp", email, password, name: `Catalog ${label} QA`, orgName: `Catalog ${label} ${stamp}`,
  } });
  assert.ok(auth.tokens?.token, "Fresh signup must return a session.");
  client.setAuth(auth.tokens.token);
  const account = { client, email, tenantId: (await client.query(anyApi.tenants.currentContext, {})).tenant.id };
  accounts.push(account);
  assert.deepEqual(await query(account, "files", "list", { limit: 100 }), []);
  return account;
}
async function issue(account, name) {
  const issued = await mutation(account, "agentAuth", "issueMachineToken", { machineName: `Catalog-${name}-${stamp}` });
  const machine = { ...issued, account };
  machines.push(machine);
  return machine;
}
async function start(machine, rootPath, driveId) {
  const scan = await api(machine, "startScan", { machineId: machine.machineId, driveId, rootPath, agentVersion: "catalog-identity-local-e2e" });
  const session = { machine, sessionId: scan.sessionId };
  sessions.push(session);
  return scan.sessionId;
}
const modifiedAtFile = Date.now() - 120_000;
const metadata = (filePath, extra = {}) => ({ path: filePath, name: path.win32.basename(filePath), extension: "dat", sizeBytes: 2 * 1024 * 1024 + 17,
  createdAtFile: modifiedAtFile, modifiedAtFile, quickHash: "catalog-identity-quick", fullHash: "a".repeat(64),
  classification: "CACHE", riskLevel: "green", isGenerated: true, isRaw: false, isFinal: false, isProjectFile: false, ...extra });
const fingerprint = receipt => ({ path: receipt.path, sizeBytes: receipt.sizeBytes, modifiedAtFile: receipt.modifiedAtFile,
  ...(receipt.quickHash !== undefined ? { quickHash: receipt.quickHash } : {}), ...(receipt.fullHash !== undefined ? { fullHash: receipt.fullHash } : {}) });
async function finishReservation(reservation) {
  const { machine, jobId, claimToken } = reservation;
  const claimed = await api(machine, "updateJobStatus", { jobId, status: "running", claimToken, keepCopyProtocol: 1 });
  if (claimed.claimed) {
    const stopped = await api(machine, "updateJobStatus", { jobId, status: "failed", claimToken, keepCopyProtocol: 1,
      result: { error: "Disposable metadata-only reservation test; no physical operation was attempted." } });
    assert.equal(stopped.claimed, true);
  } else assert.equal(claimed.reason, "already_finished");
}

try {
  const schemas = await admin.query(makeFunctionReference("_system/frontend/getSchemas"), {});
  const filesSchema = JSON.parse(schemas.active).tables.find(table => table.tableName === "files");
  assert.deepEqual(filesSchema.indexes.map(index => index.indexDescriptor).sort(), [
    "by_drive_active", "by_drive_catalog_owner", "by_drive_path", "by_project_active", "by_tenant_active",
  ]);
  const existingRows = await tableRows("files");
  record("live backend exposes exactly five custom files indexes with bounded local fixture reads", { preexistingFiles: existingRows.length });

  const primary = await signup("primary"), foreign = await signup("foreign");
  assert.notEqual(primary.tenantId, foreign.tenantId);
  const a = await issue(primary, "A"), b = await issue(primary, "B"), other = await issue(foreign, "foreign");
  save("browser-login.json", { email: primary.email, password, foreignEmail: foreign.email, backendUrl, siteUrl });
  record("two fresh workspaces own two primary machines and one foreign machine");

  const commonRoot = "C:\\CatalogIdentityFixture", commonPath = `${commonRoot}\\06_RENDERS_CACHE\\preview.dat`;
  const legacy = new Map();
  // Put the foreign row first to reproduce the historical foreign-first miss.
  for (const machine of [other, b, a]) {
    const scanSessionId = await start(machine, commonRoot);
    const body = { scanSessionId, machineId: machine.machineId, files: [metadata(commonPath), metadata(commonPath)] };
    const initial = await api(machine, "uploadBatch", body);
    assert.equal(initial.newFiles, 1); assert.equal(initial.changedFiles, 0);
    legacy.set(machine.machineId, body);
  }
  const baseline = await catalogRows(), generations = [await generation(primary), await generation(foreign)];
  assert.equal(baseline.length, 3);
  for (let replay = 0; replay < 4; replay++) {
    for (const machine of replay % 2 ? [b, other, a] : [a, b, other]) {
      const result = await api(machine, "uploadBatch", legacy.get(machine.machineId));
      assert.equal(result.newFiles, 0); assert.equal(result.changedFiles, 0);
    }
  }
  const emptyDrive = await api(a, "uploadBatch", { ...legacy.get(a.machineId), driveId: "" }, 500);
  assert.match(emptyDrive.error, /Unknown machine drive/);
  const afterEmpty = await api(a, "uploadBatch", legacy.get(a.machineId));
  assert.equal(afterEmpty.newFiles, 0); assert.equal(afterEmpty.changedFiles, 0);
  assert.deepEqual(await catalogRows(), baseline);
  assert.deepEqual([await generation(primary), await generation(foreign)], generations);
  for (const machine of [a, b, other]) {
    assert.equal(baseline.filter(file => file.machineId === machine.machineId && file.tenantId === machine.account.tenantId && file.path === commonPath).length, 1);
  }
  assert.equal((await query(primary, "files", "list", { limit: 100 })).length, 2);
  assert.equal((await query(foreign, "files", "list", { limit: 100 })).length, 1);
  record("interleaved legacy no-drive HTTP replays retain exactly one stable unchanged row per tenant and machine and reject empty drive IDs", { replayCalls: 13 });

  const foreignProject = await mutation(foreign, "projects", "create", { name: "Foreign Project", client: "Synthetic Client", ownerId: foreign.email, status: "active", tier: "hot" });
  const beforeProjectAttack = await catalogRows();
  const rejectedProject = await api(a, "uploadBatch", { ...legacy.get(a.machineId), tenantId: foreign.tenantId, machineId: other.machineId,
    files: [metadata(`${commonRoot}\\06_RENDERS_CACHE\\foreign-project.dat`, { projectId: foreignProject })] }, 500);
  assert.match(rejectedProject.error, /Unknown catalog project/);
  assert.deepEqual(await catalogRows(), beforeProjectAttack);
  assert.deepEqual(await query(primary, "files", "list", { projectId: foreignProject }), []);
  record("spoofed scope and foreign explicit project IDs cannot attach or expose catalog rows");

  const storedRoot = "C:\\CatalogIdentityFixture\\Studio";
  const registration = mountPath => ({ label: "Windows root identity QA", volumeId: `win32:${mountPath}`, machineId: a.machineId,
    ownerId: primary.email, capacityBytes: 10 ** 10, usedBytes: 10 ** 8, freeBytes: 10 ** 10 - 10 ** 8, mountPath, tier: "hot", catalogRootProtocol: 1 });
  const drive = await api(a, "registerDrive", registration(storedRoot));
  assert.equal(drive.mountPath, storedRoot);
  const scanSessionId = await start(a, drive.mountPath, drive.driveId);
  const observed = metadata(`${drive.mountPath}\\06_RENDERS_CACHE\\watched.dat`);
  const scoped = { machineId: a.machineId, driveId: drive.driveId, scanSessionId, catalogReceiptProtocol: 1 };
  const uploaded = await api(a, "uploadBatch", { ...scoped, files: [observed, observed] });
  assert.equal(uploaded.newFiles, 1); assert.equal(uploaded.changedFiles, 0);
  assert.deepEqual(uploaded.receipts[0], uploaded.receipts[1]);
  const originalReceipt = uploaded.receipts[0];
  const aliasBaseline = await catalogRows();
  const legacyAlias = await api(a, "registerDrive", { ...registration("c:/catalogidentityfixture/studio"), catalogRootProtocol: undefined }, 500);
  assert.match(legacyAlias.error, /Update the DriveOS agent|original root spelling/);
  assert.deepEqual(await catalogRows(), aliasBaseline);
  assert.equal((await query(primary, "drives", "list")).length, 1);
  const legacyExact = await api(a, "registerDrive", { ...registration(storedRoot), catalogRootProtocol: undefined });
  assert.equal(legacyExact.driveId, drive.driveId);
  record("older agents may replay their exact root but alias registration fails before catalog growth");
  for (const alias of ["c:/catalogidentityfixture/studio/", "C:\\CATALOGIDENTITYFIXTURE\\STUDIO", "c:/CatalogIdentityFixture/Studio/./"]) {
    const registered = await api(a, "registerDrive", registration(alias));
    assert.equal(registered.driveId, drive.driveId); assert.equal(registered.mountPath, storedRoot);
    const replaySession = await start(a, registered.mountPath, registered.driveId);
    // Real agents use the adopted root and readdir's actual child entry names.
    const replay = await api(a, "uploadBatch", { ...scoped, scanSessionId: replaySession,
      files: [metadata(`${registered.mountPath}\\06_RENDERS_CACHE\\watched.dat`)] });
    assert.equal(replay.newFiles, 0); assert.equal(replay.changedFiles, 0);
    assert.deepEqual(replay.receipts, [originalReceipt]);
  }
  assert.deepEqual(await catalogRows(), aliasBaseline);
  assert.equal((await query(primary, "drives", "list")).length, 1);
  const otherDrive = await api(b, "registerDrive", { ...registration(storedRoot), machineId: b.machineId });
  assert.notEqual(otherDrive.driveId, drive.driveId);
  record("Windows root aliases reuse the stored prefix, file ID and exact watch receipt across real HTTP rescans");

  const lookup = await api(a, "getCatalogReceipts", { ...scoped, catalogReceiptProtocol: undefined, files: [fingerprint(originalReceipt)] });
  assert.deepEqual(lookup.receipts, [originalReceipt]);
  const recreated = await api(a, "uploadBatch", { ...scoped, files: [{ ...observed, forceObservation: true }] });
  const currentReceipt = recreated.receipts[0];
  assert.equal(currentReceipt.fileId, originalReceipt.fileId);
  assert.equal(currentReceipt.catalogVersion, originalReceipt.catalogVersion + 1);
  const stale = await api(a, "reportMissingFiles", { ...scoped, catalogReceiptProtocol: undefined, files: [originalReceipt] });
  assert.equal(stale.receipts[0].status, "conflict");
  const foreignScope = await api(b, "getCatalogReceipts", { ...scoped, catalogReceiptProtocol: undefined, files: [fingerprint(currentReceipt)] }, 500);
  assert.match(foreignScope.error, /Unknown machine drive/);
  record("legacy watch bootstrap returns exact receipts and recreation fences stale deletion CAS across machines");

  const queued = await mutation(primary, "cleanup", "queueQuarantine", { fileIds: [currentReceipt.fileId] });
  assert.equal(queued.queued, 1);
  const reservation = { machine: a, jobId: queued.jobIds[0], claimToken: crypto.randomBytes(24).toString("hex") };
  reservations.push(reservation);
  const reservedBaseline = await catalogRows();
  assert.equal(reservedBaseline.find(file => file._id === currentReceipt.fileId).pendingCleanupJobId, reservation.jobId);
  const deferredLookup = await api(a, "getCatalogReceipts", { ...scoped, catalogReceiptProtocol: undefined, files: [fingerprint(currentReceipt)] });
  assert.equal(deferredLookup.rejected[0].status, "deferred");
  const deferredRemoval = await api(a, "reportMissingFiles", { ...scoped, catalogReceiptProtocol: undefined, files: [currentReceipt] });
  assert.equal(deferredRemoval.receipts[0].status, "deferred");
  await api(a, "uploadBatch", { ...scoped, files: [observed] });
  assert.deepEqual(await catalogRows(), reservedBaseline);
  await finishReservation(reservation);
  assert.equal((await catalogRows()).find(file => file._id === currentReceipt.fileId).pendingCleanupJobId, undefined);
  record("pending cleanup reservations defer watch deletion and unchanged uploads preserve their marker");

  const deleted = await api(a, "reportMissingFiles", { ...scoped, catalogReceiptProtocol: undefined, files: [currentReceipt] });
  assert.equal(deleted.receipts[0].status, "deleted");
  const deletedBaseline = await catalogRows(), deletedGeneration = await generation(primary);
  assert.equal((await api(a, "reportMissingFiles", { ...scoped, catalogReceiptProtocol: undefined, files: [currentReceipt] })).receipts[0].status, "already_deleted");
  assert.deepEqual(await catalogRows(), deletedBaseline);
  assert.equal(await generation(primary), deletedGeneration);
  assert.ok(!(await query(primary, "files", "list", { driveId: drive.driveId, limit: 100 })).length);
  const reappeared = await api(a, "uploadBatch", { ...scoped, files: [observed] });
  assert.equal(reappeared.receipts[0].fileId, currentReceipt.fileId);
  assert.ok(reappeared.receipts[0].catalogVersion > currentReceipt.catalogVersion);
  assert.equal((await api(a, "reportMissingFiles", { ...scoped, catalogReceiptProtocol: undefined, files: [currentReceipt] })).receipts[0].status, "conflict");
  record("watch tombstones are idempotent and a reappearing file retains its ID with a fresh CAS fence");
} catch (error) {
  process.exitCode = 1;
  results.push({ name: "catalog identity local E2E", status: "failed", error: String(error?.stack || error) });
  process.stderr.write(`FAIL ${error?.stack || error}\n`);
} finally {
  const cleanup = [];
  for (const reservation of reservations) {
    try { await finishReservation(reservation); } catch (error) { cleanup.push({ operation: "finish metadata-only reservation", error: String(error) }); }
  }
  for (const { machine, sessionId } of sessions) {
    try { await api(machine, "completeScan", { sessionId, status: "completed", errorsCount: 0 }); }
    catch (error) { cleanup.push({ operation: "close fixture scan", error: String(error) }); }
  }
  for (const machine of machines) {
    try {
      await mutation(machine.account, "agentAuth", "revokeMachineToken", { machineId: machine.machineId });
      await api(machine, "registerMachine", { name: machine.machineName, ownerId: machine.account.email, platform: "win32", agentVersion: "catalog-identity-local-e2e" }, 401);
    } catch (error) { cleanup.push({ operation: "revoke fixture agent token", error: String(error) }); }
  }
  if (cleanup.length) process.exitCode = 1;
  save("summary.json", { fixture, backendUrl, siteUrl, results, cleanup,
    accounts: accounts.map(({ email, tenantId }) => ({ email, tenantId })),
    machines: machines.map(({ machineId, machineName }) => ({ machineId, machineName })),
    catalogWriteEvidence: "Unchanged file documents, revisions, upload change counts and tenant catalog generations; HTTP rate-limit bookkeeping still writes.",
    physicalOperationsAttempted: false, tokensRevoked: cleanup.every(item => item.operation !== "revoke fixture agent token") });
  process.stdout.write(`Catalog identity evidence: ${fixture}\n`);
}
