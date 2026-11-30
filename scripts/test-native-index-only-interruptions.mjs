// Native POSIX interruption checks against the real anonymous Convex harness.
// No hosted deployment, production metadata, or managed file operations.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installIndexOnlyLifecycle } from "./lib/index-only-lifecycle.mjs";

assert.ok(process.platform === "linux" || process.platform === "darwin", "This check requires native Linux or macOS signal delivery.");
assert.equal(process.argv.length, 2, "Usage: node scripts/test-native-index-only-interruptions.mjs");
const repository = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const evidence = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-native-index-interruption-"));
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `evidence=${evidence}\n`);
const readiness = "PASS baseline seven-index backend accepts a token-authenticated unchanged upload and returns stable CAS receipts";
const privateValues = new Set();
const results = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let current, unrelated, deadline;
let summary = { status: "failed", platform: process.platform, node: process.version, evidence, results };
function redact(text) {
  for (const value of privateValues) text = text.split(value).join("<redacted>");
  return text;
}
function writeJson(filename, value) {
  fs.writeFileSync(path.join(evidence, filename), `${redact(JSON.stringify(value, null, 2))}\n`, { mode: 0o600 });
}
const groupExists = pid => {
  try { process.kill(-pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
const signalGroup = (pid, signal) => {
  try { process.kill(-pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
};
async function freePort(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  await new Promise(resolve => server.close(resolve));
}
async function waitUntil(read, label, timeout = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    lifecycle.throwIfInterrupted();
    if (current?.observerError) throw current.observerError;
    if (await lifecycle.run(read)) return;
    await lifecycle.run(() => delay(25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
async function waitForExit(state, timeout) {
  if (state.exited) return true;
  let timer;
  try { return await Promise.race([state.exit.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), timeout); })]); }
  finally { clearTimeout(timer); }
}
async function stopCurrent() {
  const state = current;
  if (!state) return true;
  if (!state.exited) {
    state.child.kill("SIGINT");
    if (!await waitForExit(state, 20_000)) {
      // Both groups were created by this driver/harness. Never look up a PID
      // through a listening port, a process name, or the user's other apps.
      if (state.owned) signalGroup(state.owned.backendPid, "SIGKILL");
      signalGroup(state.child.pid, "SIGKILL");
      if (!await waitForExit(state, 5000)) return false;
    }
  }
  if (state.owned && groupExists(state.owned.backendPid)) {
    signalGroup(state.owned.backendPid, "SIGKILL");
    for (let tries = 0; tries < 100 && groupExists(state.owned.backendPid); tries++) await delay(25);
    if (groupExists(state.owned.backendPid)) return false;
  }
  return true;
}
const lifecycle = installIndexOnlyLifecycle({
  stop: stopCurrent,
  onInterrupt(signal) { summary.status = "failed"; summary.interruptedBy = signal; },
  async save(cleanup) {
    clearTimeout(deadline);
    if (unrelated?.listening) await new Promise(resolve => unrelated.close(resolve));
    summary.driverOwnedProcessesStopped = cleanup.stopped;
    if (!cleanup.stopped || cleanup.error) { summary.status = "failed"; summary.cleanupError = cleanup.error?.message || "Driver-owned process groups did not stop"; }
    writeJson("runner-summary.json", summary);
    process.stdout.write(`Native index interruption results: ${path.join(evidence, "runner-summary.json")}\n`);
  },
});
// Bound the whole command, including both backend downloads/startups. Shutdown
// has a further 25-second bound and still saves failure evidence on timeout.
deadline = setTimeout(() => {
  summary.error = "Native interruption checks exceeded the nine-minute deadline";
  process.kill(process.pid, "SIGTERM");
}, 9 * 60_000);
deadline.unref();
function validateOwned(message) {
  assert.ok(Number.isInteger(message.backendPid) && message.backendPid > 0 && message.backendPid !== current.child.pid, "Expected an exact harness-owned backend PID");
  assert.equal(typeof message.app, "string"); assert.equal(typeof message.evidence, "string");
  const app = fs.realpathSync(message.app), childEvidence = fs.realpathSync(message.evidence), area = path.dirname(app);
  assert.equal(path.dirname(area), path.dirname(repository), "Expected the harness's private sibling app");
  assert.ok(path.basename(area).startsWith("driveos-index-only-e2e-"));
  assert.equal(app, path.join(area, "app"));
  assert.equal(childEvidence, path.join(area, "evidence"));
  return { backendPid: message.backendPid, app, evidence: childEvidence };
}
function collectCredentials(owned) {
  const config = JSON.parse(fs.readFileSync(path.join(owned.app, ".convex/local/default/config.json"), "utf8"));
  assert.equal(config.deploymentName, "anonymous-agent");
  assert.equal(config.ports?.cloud, 3230); assert.equal(config.ports?.site, 3231);
  const values = [config.adminKey, config.instanceSecret];
  for (const value of values) if (typeof value === "string" && value.length) privateValues.add(value);
  assert.ok(values.every(value => typeof value === "string" && value.length > 16), "Expected two local credentials for the redaction check");
  return values;
}
async function readUnrelated(port) {
  return new Promise((resolve, reject) => {
    let text = "";
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.setTimeout(3000, () => socket.destroy(new Error("Unrelated listener response timed out")));
    socket.on("data", bytes => { text += bytes; }); socket.once("error", reject); socket.once("end", () => resolve(text));
  });
}
async function runCase(signal, expectedCode, unrelatedPort) {
  await lifecycle.run(() => freePort(3230)); await lifecycle.run(() => freePort(3231));
  lifecycle.throwIfInterrupted();
  const child = spawn(process.execPath, [path.join(repository, "scripts/test-local-index-only.mjs")], {
    cwd: repository, env: process.env, detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const state = current = { child, output: "", ready: false, sent: false, owned: null, exited: false };
  state.exit = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, exitSignal) => { state.exited = true; state.exitResult = { code, signal: exitSignal }; resolve(state.exitResult); });
  });
  state.exit.catch(error => { state.observerError = error; });
  const sendWhenReady = () => {
    if (state.sent || !state.ready || !state.owned || state.observerError) return;
    try {
      state.credentials = collectCredentials(state.owned);
      assert.equal(child.kill(signal), true, `Could not deliver native ${signal} to the actual harness`);
      state.sent = true;
    } catch (error) { state.observerError = error; }
  };
  const capture = bytes => { state.output = (state.output + bytes.toString()).slice(-64_000); state.ready ||= state.output.includes(readiness); sendWhenReady(); };
  child.stdout.on("data", capture); child.stderr.on("data", capture);
  child.on("message", message => {
    if (message?.kind !== "index-only-owned") return;
    try { assert.equal(state.owned, null, "Harness reported more than one backend"); state.owned = validateOwned(message); sendWhenReady(); }
    catch (error) { state.observerError = error; }
  });
  try {
    await waitUntil(() => {
      if (state.sent) return true;
      assert.equal(state.exited, false, "Harness exited before the native signal was sent");
      return false;
    }, `${signal} baseline authenticated upload`, 240_000);
    assert.ok(await lifecycle.run(() => waitForExit(state, 30_000)), `Harness did not exit after native ${signal}`);
    assert.deepEqual(state.exitResult, { code: expectedCode, signal: null });
    const summaryPath = path.join(state.owned.evidence, "summary.json");
    const diagnosticPath = path.join(state.owned.evidence, "backend-diagnostics.log");
    const summaryText = fs.readFileSync(summaryPath, "utf8"), diagnostics = fs.readFileSync(diagnosticPath, "utf8");
    const proof = JSON.parse(summaryText);
    assert.equal(proof.status, "failed"); assert.equal(proof.interruptedBy, signal); assert.equal(proof.ownedBackendStopped, true);
    assert.ok(proof.results.some(result => result.status === "passed" && result.name === readiness.slice(5)), "Interruption did not follow the real token-authenticated upload");
    assert.equal(groupExists(state.owned.backendPid), false, "Owned backend process group survived interruption");
    await freePort(3230); await freePort(3231);
    assert.equal(await readUnrelated(unrelatedPort), "unrelated native interruption listener\n");
    for (const secret of state.credentials) assert.ok(![summaryText, diagnostics, state.output].some(text => text.includes(secret)), "A local backend credential appeared in public evidence");
    const destination = path.join(evidence, signal); fs.mkdirSync(destination);
    fs.writeFileSync(path.join(destination, "summary.json"), summaryText, { mode: 0o600 });
    fs.writeFileSync(path.join(destination, "backend-diagnostics.log"), diagnostics, { mode: 0o600 });
    fs.writeFileSync(path.join(destination, "harness.log"), redact(state.output), { mode: 0o600 });
    const result = { signal, status: "passed", exitCode: expectedCode, realTokenAuthenticatedUpload: true,
      ownedBackendStopped: true, portsReleased: [3230, 3231], unrelatedListenerPreserved: true, localCredentialsAbsentFromEvidence: state.credentials.length };
    results.push(result); writeJson("runner-summary.json", summary);
    process.stdout.write(`PASS actual Convex harness ${signal}: exit ${expectedCode}, saved failed evidence, owned process group stopped, both ports released\n`);
  } catch (error) {
    if (state.owned) { try { collectCredentials(state.owned); } catch {} }
    fs.writeFileSync(path.join(evidence, `${signal}-failure.log`), redact(state.output), { mode: 0o600 });
    throw error;
  } finally {
    assert.ok(await stopCurrent(), "Driver could not clean up its exact owned process groups");
    current = null;
  }
}
try {
  unrelated = net.createServer(socket => socket.end("unrelated native interruption listener\n"));
  await new Promise((resolve, reject) => { unrelated.once("error", reject); unrelated.listen(0, "127.0.0.1", resolve); });
  const unrelatedPort = unrelated.address().port;
  await runCase("SIGINT", 130, unrelatedPort);
  await runCase("SIGTERM", 143, unrelatedPort);
  summary = { ...summary, status: "passed", checksPassed: results.length, hostedCalls: 0, physicalFileOperations: 0 };
} catch (error) {
  process.exitCode = 1; summary.status = "failed"; summary.error = String(error?.stack || error);
  process.stderr.write(`FAIL native interruption checks: ${redact(String(error?.message || error))}\n`);
} finally {
  const cleanup = await lifecycle.cleanup();
  if (!cleanup.stopped || cleanup.error) process.exitCode ||= 1;
  lifecycle.dispose();
}
