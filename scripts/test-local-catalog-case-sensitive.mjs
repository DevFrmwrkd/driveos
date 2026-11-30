// Mandatory native Windows -> compiled agent -> HTTP -> anonymous local Convex.
// Unlike the general roots harness, an unavailable case-sensitive flag is a
// failure here: this command is the pre-merge capability check, never a skip.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

assert.equal(process.platform, "win32", "The mandatory native case-sensitive check requires Windows.");
assert.equal(process.argv.length, 2, "Run this harness without arguments.");
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backendUrl = process.env.DRIVEOS_TEST_URL || "http://127.0.0.1:3210";
const siteUrl = process.env.DRIVEOS_TEST_SITE_URL || "http://127.0.0.1:3211";
for (const value of [backendUrl, siteUrl]) {
  const url = new URL(value);
  assert.ok(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash,
  "Native catalog checks require plain loopback endpoints without credentials or paths.");
}
assert.ok(process.env.DRIVEOS_TEST_CATALOG_FIXTURE, "An explicit disposable local fixture app is required.");
const app = fs.realpathSync(process.env.DRIVEOS_TEST_CATALOG_FIXTURE);
const env = fs.readFileSync(path.join(app, ".env.local"), "utf8");
const envValue = key => env.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith(`${key}=`))
  ?.slice(key.length + 1).split(" #")[0].replace(/^['"]|['"]$/g, "");
assert.match(envValue("CONVEX_DEPLOYMENT") || "", /^anonymous:[a-zA-Z0-9_-]+$/, "Only an anonymous local app is allowed.");
assert.equal(envValue("CONVEX_URL"), backendUrl, "Fixture app must own the exact loopback backend URL.");
const config = JSON.parse(fs.readFileSync(path.join(app, ".convex/local/default/config.json"), "utf8"));
assert.equal(String(config.ports.cloud), new URL(backendUrl).port, "Fixture cloud port must match.");
assert.equal(String(config.ports.site), new URL(siteUrl).port, "Fixture site port must match.");
const entry = process.env.DRIVEOS_TEST_AGENT_ENTRY || path.join(repository, "apps/agent/dist/index.js");
assert.ok(path.isAbsolute(entry) && fs.statSync(entry).isFile(), "Build the real agent before running this harness.");
assert.match(fs.readFileSync(entry, "utf8"), /resolveDrive/, "Use the updated compiled agent with safe alias removal.");
const artifactParent = path.resolve(process.env.DRIVEOS_TEST_DIRECTORY || path.join(app, "test-artifacts"));
fs.mkdirSync(artifactParent, { recursive: true });
const fixture = fs.mkdtempSync(path.join(artifactParent, "catalog-case-sensitive-"));
const media = path.join(fixture, "CaseSensitiveCase"), home = path.join(fixture, "agent-home");
const contained = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const privateJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
const save = (name, value) => privateJson(path.join(fixture, name), value);
const results = [], children = new Set(), physical = new Map();
const stamp = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
const email = `qa-native-case-${stamp}@driveos.test`;
const password = `NativeCase-${crypto.randomBytes(20).toString("hex")}!`;
const client = new ConvexHttpClient(backendUrl, { logger: false });
const query = (module, name, args = {}) => client.query(anyApi[module][name], args);
const mutation = (module, name, args = {}) => client.mutation(anyApi[module][name], args);
const rows = () => query("files", "list", { limit: 20 });
const drives = () => query("drives", "list");
const record = (name, evidence = {}) => {
  results.push({ name, status: "passed", ...evidence });
  process.stdout.write(`PASS ${name}\n`);
};
const checksum = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
let machine, tenantId, filesystem, flagEnabled = false, distinctInodes = false, failure;
function redact(value) {
  let result = String(value);
  for (const secret of [password, machine?.token].filter(Boolean)) result = result.replaceAll(secret, "[redacted]");
  return result;
}

function writeOwned(file, fill) {
  assert.ok(contained(media, file), "Only generated fixture files may be written.");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 17, fill));
  const stable = new Date(Date.now() - 120_000);
  fs.utimesSync(file, stable, stable);
  physical.set(file, checksum(file));
}
function assertPhysical() {
  for (const [file, expected] of physical) assert.equal(checksum(file), expected, `Source bytes changed: ${file}`);
}
async function agent(args, label, expectedError) {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: repository, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DRIVEOS_AGENT_HOME: home, DRIVEOS_CONVEX_URL: siteUrl,
      NEXT_PUBLIC_CONVEX_URL: backendUrl, NEXT_PUBLIC_CONVEX_SITE_URL: siteUrl },
  });
  children.add(child);
  const log = path.join(fixture, `${label}.log`);
  let output = "", timedOut = false;
  const append = data => { output += data; fs.appendFileSync(log, data); };
  child.stdout.on("data", append); child.stderr.on("data", append);
  const timeout = setTimeout(() => { timedOut = true; child.kill(); }, 90_000);
  const code = await new Promise((resolve, reject) => {
    child.once("close", resolve); child.once("error", reject);
  }).finally(() => { clearTimeout(timeout); children.delete(child); });
  assert.equal(timedOut, false, `${label} timed out; inspect ${log}`);
  if (expectedError) {
    assert.equal(code, 1, `${label} must fail safely; inspect ${log}`);
    assert.match(output, expectedError, `${label} failed for an unrelated reason; inspect ${log}`);
  } else assert.equal(code, 0, `${label} failed; inspect ${log}`);
  return output;
}
async function api(operation, body, expectedStatus = 200) {
  const response = await fetch(`${siteUrl}/api/${operation}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${machine.token}` }, body: JSON.stringify(body),
  });
  const value = await response.json();
  assert.equal(response.status, expectedStatus, `${operation}: ${JSON.stringify(value)}`);
  if (expectedStatus === 200) assert.equal(value.success, true);
  return value;
}
async function waitFor(read, ready, label) {
  const start = Date.now();
  while (Date.now() - start < 15_000) {
    const value = await read(); if (ready(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

try {
  // Windows runner D: can be ReFS. Verify the actual owned target is NTFS;
  // never enable a global feature or modify an existing user directory.
  const volumeRoot = path.parse(fixture).root;
  assert.match(volumeRoot, /^[a-z]:\\$/i, "The native fixture must use a local drive-letter volume.");
  // Use the volume designator (C:) accepted by the runner preflight rather
  // than the trailing-slash root from path.parse(). Keep this second,
  // actual-target NTFS check equivalent to that successful preflight.
  const volumeArgument = volumeRoot.slice(0, 2);
  const volume = spawnSync("fsutil.exe", ["fsinfo", "volumeinfo", volumeArgument],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  filesystem = volume.stdout?.match(/File System Name\s*:\s*(\S+)/i)?.[1];
  save("filesystem.json", { status: volume.status, filesystem, root: volumeRoot, volumeArgument, error: volume.error?.message,
    ...(volume.status !== 0 ? { diagnostic: volume.stdout, stderr: volume.stderr } : {}) });
  assert.equal(volume.status, 0, "Cannot verify the native test volume; use an administrator-owned NTFS fixture.");
  assert.equal(filesystem?.toUpperCase(), "NTFS", "Native case sensitivity requires an NTFS fixture (for example C: temp, not a ReFS workspace).");
  assert.ok(contained(fixture, media) && !fs.existsSync(media));
  fs.mkdirSync(media);
  const flag = spawnSync("fsutil.exe", ["file", "setCaseSensitiveInfo", media, "enable"],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  save("case-sensitive-capability.json", { status: flag.status, stdout: flag.stdout, stderr: flag.stderr, error: flag.error?.message, directory: media });
  assert.equal(flag.status, 0, "The mandatory native case-sensitive flag could not be enabled; this check must not be skipped.");
  flagEnabled = true;
  const trackedRoot = path.join(media, "Studio"), otherRoot = path.join(media, "STUDIO");
  const trackedFile = path.join(trackedRoot, "06_RENDERS_CACHE", "preview.dat");
  const otherFile = path.join(otherRoot, "06_RENDERS_CACHE", "preview.dat");
  writeOwned(trackedFile, 71); writeOwned(otherFile, 72);
  distinctInodes = fs.statSync(trackedRoot, { bigint: true }).ino !== fs.statSync(otherRoot, { bigint: true }).ino;
  assert.equal(distinctInodes, true, "Studio and STUDIO must be distinct physical directories.");
  assert.deepEqual(fs.readdirSync(media).sort(), ["STUDIO", "Studio"]);
  record("owned NTFS case-sensitive parent contains distinct Studio and STUDIO directories", { filesystem, distinctInodes });

  const auth = await client.action(anyApi.auth.signIn, { provider: "password", params: {
    flow: "signUp", email, password, name: "Native Case Sensitive QA", orgName: `Native Case ${stamp}`,
  } });
  assert.ok(auth.tokens?.token); client.setAuth(auth.tokens.token);
  tenantId = (await query("tenants", "currentContext")).tenant.id;
  assert.deepEqual(await rows(), []); assert.deepEqual(await drives(), []);
  machine = await mutation("agentAuth", "issueMachineToken", { machineName: `NativeCase-${stamp}` });
  await agent(["init", "--machine", machine.machineName, "--owner", email, "--convex", siteUrl,
    "--auth-token", machine.token, "--roots", trackedRoot, "--full-hash", "--central-quarantine", "--quarantine", path.join(fixture, "quarantine")], "init");
  await agent(["scan", "--path", trackedRoot, "--full-hash"], "initial-scan");
  const [drive] = await drives(), [file] = await rows();
  assert.equal((await drives()).length, 1); assert.equal((await rows()).length, 1);
  assert.equal(drive.mountPath, trackedRoot); assert.equal(file.path, trackedFile);
  assert.equal(file.driveId, drive._id); assert.equal(file.machineId, machine.machineId); assertPhysical();
  record("compiled agent scans only the selected physical root into its token-owned catalog");

  const configPath = path.join(home, "driveos-config.json");
  // Compare config bytes by digest so an assertion failure cannot print its
  // authentication token in a public workflow log or summary artifact.
  const before = { configHash: checksum(configPath), drives: await drives(), rows: await rows() };
  const refused = await api("removeDrive", { volumeId: `win32:${otherRoot}` });
  assert.equal(refused.removed, false); assert.equal(refused.reason, "catalog_root_verification_required");
  assert.deepEqual(await drives(), before.drives); assert.deepEqual(await rows(), before.rows);
  assert.equal(checksum(configPath), before.configHash); assertPhysical();
  record("unverified case-distinct HTTP removal cannot delete the tracked catalog");

  await agent(["forget-drive", "--path", otherRoot], "wrong-forget", /different physical directory/);
  assert.equal(checksum(configPath), before.configHash);
  assert.deepEqual(await drives(), before.drives); assert.deepEqual(await rows(), before.rows); assertPhysical();
  record("compiled wrong-folder forgetting preserves configuration, drive ID and every file record");

  const scansBefore = (await query("scans", "list")).map(scan => scan._id);
  await agent(["watch", "--path", path.dirname(otherFile), "--interval-minutes", "1", "--debounce-seconds", "1"],
    "wrong-nested-watch", /different physical directory/);
  assert.equal(checksum(configPath), before.configHash);
  assert.deepEqual(await rows(), before.rows);
  assert.deepEqual((await query("scans", "list")).map(scan => scan._id), scansBefore); assertPhysical();
  record("case-distinct nested watcher cannot redirect to its sibling or start a scan session");

  // Preserve a separate configured root rather than deleting every spelling
  // which Windows path comparison happens to consider equivalent.
  const ownConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(ownConfig.machineName, machine.machineName);
  ownConfig.scanRoots = [trackedRoot, otherRoot]; privateJson(configPath, ownConfig);
  await agent(["forget-drive", "--path", trackedRoot], "exact-forget");
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")).scanRoots, [otherRoot]);
  assert.deepEqual(await drives(), []);
  await waitFor(rows, files => files.length === 0, "owned removed-drive catalog purge"); assertPhysical();
  record("exact forgetting removes only its own catalog and preserves the unrelated configured root");

  await agent(["scan-now", "--full-hash"], "scan-remaining-root");
  const remainingDrives = await drives(), remainingRows = await rows();
  assert.equal(remainingDrives.length, 1); assert.equal(remainingRows.length, 1);
  assert.notEqual(remainingDrives[0]._id, drive._id);
  assert.equal(remainingDrives[0].mountPath, otherRoot); assert.equal(remainingRows[0].path, otherFile);
  assert.ok(!remainingRows.some(row => row._id === file._id || row.path === trackedFile)); assertPhysical();
  await agent(["forget-drive", "--path", otherRoot], "forget-remaining-root");
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")).scanRoots, []);
  assert.deepEqual(await drives(), []);
  await waitFor(rows, files => files.length === 0, "remaining owned catalog purge"); assertPhysical();
  record("remaining root scans under a fresh catalog identity without recreating the forgotten root");
} catch (error) {
  failure = redact(error?.stack || error); process.exitCode = 1;
  process.stderr.write(`FAIL ${failure}\n`);
} finally {
  const cleanup = [];
  for (const child of children) { try { child.kill(); } catch (error) { cleanup.push(String(error)); } }
  let tokenRevoked = !machine;
  if (machine) {
    try {
      await mutation("agentAuth", "revokeMachineToken", { machineId: machine.machineId });
      await api("registerMachine", { name: machine.machineName, ownerId: email, platform: "win32", agentVersion: "native-case-e2e" }, 401);
      tokenRevoked = true;
    } catch (error) { cleanup.push(`Revoke owned fixture token: ${error}`); }
  }
  const configPath = path.join(home, "driveos-config.json");
  if (fs.existsSync(configPath)) {
    try { const agentConfig = JSON.parse(fs.readFileSync(configPath, "utf8")); delete agentConfig.authToken; privateJson(configPath, agentConfig); }
    catch (error) { cleanup.push(`Redact owned fixture config: ${error}`); }
  }
  if (cleanup.length) process.exitCode = 1;
  save("summary.json", { fixture, app, backendUrl, siteUrl, mandatoryNative: true, filesystem, flagEnabled, distinctInodes,
    results, failure, cleanup: cleanup.map(redact), tenantId, machineId: machine?.machineId, tokenRevoked, ownedChildrenStopped: children.size === 0,
    physicalFiles: [...physical].map(([file, sha256]) => ({ file, sha256 })) });
  process.stdout.write(`Native case-sensitive evidence: ${fixture}\n`);
}
