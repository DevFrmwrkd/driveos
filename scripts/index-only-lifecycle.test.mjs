import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const fixture = fileURLToPath(new URL("./fixtures/index-only-lifecycle-child.mjs", import.meta.url));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; } };

async function withFixture(mode, check) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-index-only-lifecycle-"));
  // A test must never kill another listener merely because a port is occupied.
  const unrelated = net.createServer(socket => socket.end("unrelated listener\n"));
  await new Promise((resolve, reject) => { unrelated.once("error", reject); unrelated.listen(0, "127.0.0.1", resolve); });
  const unrelatedPort = unrelated.address().port;
  const child = spawn(process.execPath, [fixture, mode, directory], {
    detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const messages = [];
  let diagnostics = "", ownedPid;
  child.stdout.on("data", bytes => { diagnostics += bytes; });
  child.stderr.on("data", bytes => { diagnostics += bytes; });
  child.on("message", message => { messages.push(message); if (message.ownedPid) ownedPid = message.ownedPid; });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  let exitTimeout;
  const finished = Promise.race([exited, new Promise((_, reject) => {
    exitTimeout = setTimeout(() => reject(new Error(`Lifecycle fixture did not stop: ${diagnostics}`)), 10_000);
  })]);
  // A startup failure can occur before the test starts awaiting this promise.
  finished.catch(() => {});
  async function stage(name) {
    for (let tries = 0; tries < 500; tries++) {
      const message = messages.find(value => value.stage === name);
      if (message) return message;
      assert.ok(child.exitCode === null && child.signalCode === null, `Fixture exited before ${name}: ${diagnostics}`);
      await delay(20);
    }
    assert.fail(`Fixture did not reach ${name}: ${diagnostics}`);
  }
  const signal = name => process.platform === "win32"
    ? child.send({ action: "signal", signal: name }) : process.kill(child.pid, name);
  try {
    await check({ child, signal, stage, finished, evidence: () => JSON.parse(fs.readFileSync(path.join(directory, "summary.json"), "utf8")) });
    assert.equal(unrelated.listening, true);
    assert.equal(await readListener(unrelatedPort), "unrelated listener\n");
  } finally {
    clearTimeout(exitTimeout);
    // Failure cleanup also targets only the PIDs created by this test.
    if (ownedPid && alive(ownedPid)) {
      if (process.platform === "win32") spawnSync("taskkill.exe", ["/PID", String(ownedPid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
      else { try { process.kill(-ownedPid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } }
    }
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") child.kill("SIGKILL");
      else { try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } }
      await exited;
    }
    await new Promise(resolve => unrelated.close(resolve));
    const resolved = fs.realpathSync(directory);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith("driveos-index-only-lifecycle-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

function readListener(port) {
  return new Promise((resolve, reject) => {
    let text = "";
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.setTimeout(3000, () => socket.destroy(new Error("Loopback fixture response timed out")));
    socket.on("data", bytes => { text += bytes; });
    socket.once("error", reject);
    socket.once("end", () => resolve(text));
  });
}
async function requireReleased(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  await new Promise(resolve => server.close(resolve));
}
function assertEvidence(value, signal) {
  assert.equal(value.stopCalls, 1);
  assert.equal(value.saveCalls, 1);
  assert.equal(value.ownedStopped, true);
  assert.deepEqual(value.interrupts, signal ? [signal] : []);
  if (value.ownedPid !== null) assert.equal(alive(value.ownedPid), false, "Owned listener process survived cleanup");
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`index-only lifecycle saves evidence and releases its owned listener on ${signal}`, { timeout: 15_000 }, async () => {
    await withFixture("ready", async state => {
      const ready = await state.stage("ready");
      assert.equal(await readListener(ready.port), "owned lifecycle fixture\n");
      state.signal(signal);
      assert.deepEqual(await state.finished, { code, signal: null });
      assertEvidence(state.evidence(), signal);
      await requireReleased(ready.port);
    });
  });
}
test("index-only lifecycle stops a child interrupted before it begins listening", { timeout: 15_000 }, async () => {
  await withFixture("starting", async state => {
    const starting = await state.stage("starting");
    assert.ok(Number.isInteger(starting.ownedPid));
    state.signal("SIGTERM");
    assert.deepEqual(await state.finished, { code: 143, signal: null });
    const evidence = state.evidence();
    assertEvidence(evidence, "SIGTERM");
    assert.equal(evidence.ownedPort, null);
  });
});
test("index-only lifecycle safely interrupts before a backend is created", { timeout: 15_000 }, async () => {
  await withFixture("before-start", async state => {
    await state.stage("before-start");
    state.signal("SIGINT");
    assert.deepEqual(await state.finished, { code: 130, signal: null });
    const evidence = state.evidence();
    assertEvidence(evidence, "SIGINT");
    assert.equal(evidence.ownedPid, null);
  });
});
test("index-only lifecycle shares cleanup across repeated signals and finally callers", { timeout: 15_000 }, async () => {
  await withFixture("duplicate", async state => {
    const ready = await state.stage("ready");
    state.signal("SIGINT");
    await state.stage("stopping");
    state.signal("SIGTERM");
    state.child.send({ action: "cleanup" });
    assert.deepEqual(await state.finished, { code: 130, signal: null });
    assertEvidence(state.evidence(), "SIGINT");
    await requireReleased(ready.port);
  });
});
test("index-only lifecycle normal cleanup is idempotent and exits successfully", { timeout: 15_000 }, async () => {
  await withFixture("normal", async state => {
    const ready = await state.stage("ready");
    state.child.send({ action: "cleanup" });
    await state.stage("complete");
    assert.deepEqual(await state.finished, { code: 0, signal: null });
    assertEvidence(state.evidence());
    await requireReleased(ready.port);
  });
});
test("index-only lifecycle records an interruption arriving during normal cleanup", { timeout: 15_000 }, async () => {
  await withFixture("interrupt-during-cleanup", async state => {
    const ready = await state.stage("ready");
    state.child.send({ action: "cleanup" });
    await state.stage("stopping");
    state.signal("SIGTERM");
    assert.deepEqual(await state.finished, { code: 143, signal: null });
    assertEvidence(state.evidence(), "SIGTERM");
    await requireReleased(ready.port);
  });
});
test("index-only lifecycle aborts an in-flight startup operation before it can create a backend", { timeout: 15_000 }, async () => {
  await withFixture("pending-start", async state => {
    await state.stage("pending-start");
    state.signal("SIGINT");
    assert.deepEqual(await state.finished, { code: 130, signal: null });
    const evidence = state.evidence();
    assertEvidence(evidence, "SIGINT");
    assert.equal(evidence.operationAborted, true, "Pending operation did not receive the cancellation signal");
    assert.equal(evidence.runRejected, true, "The cancelled run must reject rather than report success");
    assert.equal(evidence.operationResumed, false, "Delayed startup resumed after cancellation");
    assert.equal(evidence.ownedPid, null, "A backend was created after interruption");
  });
});
for (const [mode, error] of [["stop-throws", "Synthetic owned-stop failure"], ["stop-false", null]]) {
  test(`index-only lifecycle saves failed cleanup evidence when ${mode}`, { timeout: 15_000 }, async () => {
    await withFixture(mode, async state => {
      const ready = await state.stage("ready");
      state.child.send({ action: "cleanup" });
      await state.stage("complete");
      assert.deepEqual(await state.finished, { code: 1, signal: null });
      const evidence = state.evidence();
      assertEvidence(evidence);
      assert.deepEqual(evidence.cleanup, { stopped: false, error, signal: null });
      await requireReleased(ready.port);
    });
  });
}
test("index-only lifecycle still stops its listener and fails when evidence saving throws", { timeout: 15_000 }, async () => {
  await withFixture("save-throws", async state => {
    const ready = await state.stage("ready");
    state.child.send({ action: "cleanup" });
    await state.stage("complete");
    assert.deepEqual(await state.finished, { code: 1, signal: null });
    const evidence = state.evidence();
    assertEvidence(evidence);
    assert.equal(evidence.saveError, "Synthetic evidence-save failure");
    assert.deepEqual(evidence.cleanup, { stopped: true, error: null, signal: null });
    await requireReleased(ready.port);
  });
});
