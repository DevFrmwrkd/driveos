// Private child-process fixture for the index-only harness lifecycle tests.
// Every listener uses an OS-assigned loopback port; no Convex backend is started.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installIndexOnlyLifecycle } from "../lib/index-only-lifecycle.mjs";

const filename = fileURLToPath(import.meta.url);
const [mode, evidenceDirectory] = process.argv.slice(2);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const send = message => { if (process.connected) process.send(message); };

if (mode === "listener" || mode === "delayed-listener") {
  if (mode === "delayed-listener") await delay(30_000);
  const server = net.createServer(socket => socket.end("owned lifecycle fixture\n"));
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  send({ stage: "listening", port: server.address().port });
} else {
  assert.ok(["ready", "starting", "before-start", "duplicate", "normal", "interrupt-during-cleanup",
    "pending-start", "stop-throws", "stop-false", "save-throws"].includes(mode), "Unknown lifecycle fixture mode");
  assert.ok(evidenceDirectory && fs.statSync(evidenceDirectory).isDirectory());
  const state = { mode, stopCalls: 0, saveCalls: 0, interrupts: [], ownedPid: null, ownedPort: null, ownedStopped: false };
  let owned;
  const lifecycle = installIndexOnlyLifecycle({
    onInterrupt(signal) { state.interrupts.push(signal); },
    async stop() {
      state.stopCalls++;
      send({ stage: "stopping" });
      // Give the test time to deliver another signal while cleanup is pending.
      if (mode === "duplicate" || mode === "interrupt-during-cleanup") await delay(150);
      if (mode === "pending-start") await delay(20);
      if (!owned) { state.ownedStopped = true; return; }
      const exited = owned.exitCode !== null || owned.signalCode !== null
        ? Promise.resolve() : new Promise(resolve => owned.once("exit", resolve));
      if (owned.exitCode === null && owned.signalCode === null) {
        if (process.platform === "win32") {
          const result = spawnSync("taskkill.exe", ["/PID", String(owned.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
          assert.equal(result.status, 0, "Could not stop the exact owned fixture tree");
        } else process.kill(-owned.pid, "SIGTERM");
      }
      await exited;
      if (state.ownedPort !== null) {
        const check = net.createServer();
        await new Promise((resolve, reject) => { check.once("error", reject); check.listen(state.ownedPort, "127.0.0.1", resolve); });
        await new Promise(resolve => check.close(resolve));
      }
      state.ownedStopped = true;
      if (mode === "stop-throws") throw new Error("Synthetic owned-stop failure");
      if (mode === "stop-false") return false;
    },
    async save(result) {
      state.saveCalls++;
      state.cleanup = { stopped: result.stopped, error: result.error?.message ?? null, signal: result.signal };
      if (mode === "save-throws") state.saveError = "Synthetic evidence-save failure";
      fs.writeFileSync(path.join(evidenceDirectory, "summary.json"), `${JSON.stringify(state)}\n`, { mode: 0o600 });
      if (mode === "save-throws") throw new Error(state.saveError);
    },
  });
  function start() {
    owned = spawn(process.execPath, [filename, mode === "starting" ? "delayed-listener" : "listener"], {
      detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    state.ownedPid = owned.pid;
    send({ stage: "spawned", ownedPid: owned.pid });
    owned.once("error", error => { throw error; });
    owned.stderr.on("data", bytes => process.stderr.write(bytes));
    owned.on("message", message => {
      if (message.stage === "listening") {
        state.ownedPort = message.port;
        send({ stage: "ready", ownedPid: owned.pid, port: message.port });
      }
    });
    if (mode === "starting") send({ stage: "starting", ownedPid: owned.pid });
  }
  process.on("message", message => {
    if (message.action === "signal") {
      assert.ok(process.platform === "win32", "POSIX tests must deliver real OS signals");
      assert.ok(message.signal === "SIGINT" || message.signal === "SIGTERM");
      process.emit(message.signal);
    } else if (message.action === "cleanup") {
      // Call concurrently as the real harness's finally block can race a signal.
      const cleanupPromise = Promise.all([lifecycle.cleanup(), lifecycle.cleanup()]);
      if (["normal", "stop-throws", "stop-false", "save-throws"].includes(mode)) cleanupPromise.then(() => {
        lifecycle.dispose();
        process.send({ stage: "complete" }, () => process.disconnect());
      });
    }
  });
  if (mode === "before-start") send({ stage: "before-start" });
  else if (mode === "pending-start") {
    state.operationAborted = false;
    state.operationResumed = false;
    state.runRejected = false;
    void lifecycle.run(signal => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { state.operationResumed = true; start(); resolve(); }, 1000);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        state.operationAborted = true;
        reject(signal.reason);
      }, { once: true });
      send({ stage: "pending-start" });
    })).catch(error => { state.runRejected = error.name === "AbortError"; });
  }
  else start();
}
