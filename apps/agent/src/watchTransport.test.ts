import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import chokidar from "chokidar";
import { watchTransport } from "./watchTransport.js";

const identity = { realPath: "d:\\media", device: "1", inode: "2", birthtime: "3" };
test("namespace drive notifications retain the exact catalog prefix and reject outside paths", () => {
  const transport = watchTransport("\\\\?\\D:\\Media", "win32", () => identity);
  assert.equal(transport.watchRoot, "D:\\Media");
  assert.equal(transport.catalogPath("D:\\Media\\02_RAW\\take.mov"), "\\\\?\\D:\\Media\\02_RAW\\take.mov");
  assert.equal(transport.catalogPath("\\\\?\\D:\\Media\\take.mov"), "\\\\?\\D:\\Media\\take.mov");
  for (const outside of ["E:\\Media\\take.mov", "D:\\Media-other\\take.mov", "D:\\Media\\..\\outside.mov", "relative.mov"])
    assert.throws(() => transport.catalogPath(outside), /outside|absolute/);
});

test("namespace UNC roots use verified ordinary UNC transport without rewriting their catalog identity", () => {
  const transport = watchTransport("\\\\?\\UNC\\Server\\Share\\Media", "win32", () => identity);
  assert.equal(transport.watchRoot, "\\\\Server\\Share\\Media");
  assert.equal(transport.catalogPath("\\\\Server\\Share\\Media\\Final.mov"), "\\\\?\\UNC\\Server\\Share\\Media\\Final.mov");
  assert.throws(() => transport.catalogPath("\\\\Server\\Other\\Media\\Final.mov"), /outside/);
});

test("namespace transport requires matching physical identities and never guesses an opaque volume mount", () => {
  assert.throws(() => watchTransport("\\\\?\\D:\\Media", "win32", value =>
    value.startsWith("\\\\?\\") ? identity : { ...identity, inode: "4" }), /physical directory/);
  assert.throws(() => watchTransport("\\\\?\\D:\\Media", "win32", () => ({ ...identity, inode: "0" })), /physical directory/);
  const guid = "\\\\?\\Volume{12345678-1234-1234-1234-123456789012}\\Media";
  const mounted = watchTransport(guid, "win32", () => identity, () => "D:\\Mounted\\Media");
  assert.equal(mounted.watchRoot, "D:\\Mounted\\Media");
  assert.equal(mounted.catalogPath("D:\\Mounted\\Media\\take.mov"), `${guid}\\take.mov`);
  assert.throws(() => watchTransport(guid, "win32", () => identity, value => value), /cannot be watched safely/);
  assert.throws(() => watchTransport("\\\\.\\PhysicalDrive0", "win32", () => identity, () => "D:\\Media"), /device paths/);
});

test("ordinary watcher roots keep their existing lexical paths without namespace resolution", () => {
  const unexpected = () => { throw new Error("Unexpected namespace lookup"); };
  for (const [root, platform] of [["D:\\Media[1]", "win32"], ["/media/Link", "linux"]]) {
    const transport = watchTransport(root, platform as NodeJS.Platform, unexpected, unexpected);
    assert.equal(transport.watchRoot, root); assert.equal(transport.catalogPath(`${root}/take.mov`), `${root}/take.mov`);
  }
});

function temporary(t: test.TestContext) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-watch-transport-"));
  const resources: (() => unknown | Promise<unknown>)[] = [];
  t.after(async () => {
    for (const close of resources.reverse()) await close();
    assert.equal(path.dirname(folder), path.resolve(os.tmpdir()));
    assert.ok(path.basename(folder).startsWith("driveos-watch-transport-"));
    fs.rmSync(process.platform === "win32" ? path.toNamespacedPath(folder) : folder, { recursive: true, force: true });
  });
  return { folder, closeWith: (close: () => unknown | Promise<unknown>) => { resources.push(close); } };
}

test("real chokidar namespace transport handles a root longer than MAX_PATH", { skip: process.platform !== "win32" }, async t => {
  const owned = temporary(t), folder = owned.folder;
  const nativeRoot = path.join(folder, "Namespace[1]", ...Array.from({ length: 4 }, (_, index) => `${index}-${"x".repeat(70)}`));
  const catalogRoot = path.toNamespacedPath(nativeRoot);
  assert.ok(nativeRoot.length > 260); fs.mkdirSync(catalogRoot, { recursive: true });
  const transport = watchTransport(catalogRoot);
  const watcher = chokidar.watch(transport.watchRoot, { ignoreInitial: true, disableGlobbing: true });
  owned.closeWith(() => watcher.close());
  async function event(name: "ready" | "add" | "unlink") {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error(`Timed out waiting for ${name}`)); }, 10_000);
      const success = (value: string) => { cleanup(); resolve(value); };
      const failure = (error: Error) => { cleanup(); reject(error); };
      function cleanup() { clearTimeout(timer); watcher.off(name, success); watcher.off("error", failure); }
      watcher.once(name, success); watcher.once("error", failure);
    });
  }
  await event("ready");
  const filename = path.join(catalogRoot, "sample.dat");
  const add = event("add"); fs.writeFileSync(filename, "synthetic");
  assert.equal(transport.catalogPath(await add), filename);
  const unlink = event("unlink"); fs.unlinkSync(filename);
  assert.equal(transport.catalogPath(await unlink), filename);
});

for (const namespace of [false, true]) test(`compiled CLI scan protects media and watcher queues ${namespace ? "namespace" : "ordinary"} receipts`,
  { skip: namespace && process.platform !== "win32" }, async t => {
    const owned = temporary(t), folder = owned.folder, home = path.join(folder, "agent-home"); fs.mkdirSync(home);
    const nativeRoot = path.join(folder, "Media[1]"); fs.mkdirSync(path.join(nativeRoot, "02_RAW"), { recursive: true });
    const root = namespace ? path.toNamespacedPath(nativeRoot) : nativeRoot;
    const file = path.join(root, "02_RAW", "take.mov"); fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 65));
    fs.mkdirSync(path.join(root, "08_DELIVERY"));
    const final = path.join(root, "08_DELIVERY", "master.mov"); fs.writeFileSync(final, Buffer.alloc(1024 * 1024 + 1, 66));
    const operations: string[] = [];
    const uploaded: any[] = [];
    const server = http.createServer((request, response) => {
      let input = ""; request.on("data", value => { input += value; });
      request.on("end", () => {
        const operation = request.url!.slice("/api/".length); operations.push(operation);
        const payload = JSON.parse(input);
        if (operation === "registerDrive") assert.equal(payload.mountPath, root);
        if (operation === "uploadBatch") uploaded.push(...payload.files);
        const body = operation === "registerMachine" ? { machineId: "synthetic-machine" }
          : operation === "registerDrive" ? { driveId: "synthetic-drive", hasCatalog: true, isNew: false, mountPath: root }
          : operation === "startScan" ? { sessionId: "synthetic-session" }
          : operation === "uploadBatch" ? { receipts: payload.files.map((file: any, index: number) => ({ path: file.path,
            fileId: `synthetic-file-${index}`, catalogVersion: 1, driveId: "synthetic-drive", machineId: "synthetic-machine",
            sizeBytes: file.sizeBytes, modifiedAtFile: file.modifiedAtFile, quickHash: file.quickHash, fullHash: file.fullHash })) } : {};
        response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify({ success: true, ...body }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    owned.closeWith(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    fs.writeFileSync(path.join(home, "driveos-config.json"), JSON.stringify({ convexUrl: url, authToken: "synthetic-test-token",
      machineName: "Watcher-QA", ownerId: "synthetic", scanRoots: [root], minFileSizeBytes: 1048576, fullHash: false }));
    const scan = spawn(process.execPath, [fileURLToPath(new URL("./index.js", import.meta.url)), "scan", "--path", root], {
      cwd: folder, windowsHide: true, env: { ...process.env, DRIVEOS_AGENT_HOME: home }, stdio: ["ignore", "pipe", "pipe"],
    });
    let scanOutput = "", scanFinished = false;
    scan.stdout.on("data", value => { scanOutput += value; }); scan.stderr.on("data", value => { scanOutput += value; });
    const scanned = new Promise<number | null>(resolve => scan.once("close", code => { scanFinished = true; resolve(code); }));
    owned.closeWith(async () => { if (!scanFinished) scan.kill("SIGKILL"); await scanned; });
    const scanTimeout = setTimeout(() => scan.kill("SIGKILL"), 10_000);
    assert.equal(await scanned.finally(() => clearTimeout(scanTimeout)), 0, scanOutput);
    assert.equal(uploaded.length, 2);
    const rawMetadata = uploaded.find(item => item.path === file), finalMetadata = uploaded.find(item => item.path === final);
    assert.equal(rawMetadata.classification, "RAW"); assert.equal(rawMetadata.isRaw, true); assert.equal(rawMetadata.riskLevel, "red");
    assert.equal(finalMetadata.classification, "EXPORT_FINAL"); assert.equal(finalMetadata.isFinal, true); assert.equal(finalMetadata.riskLevel, "red");
    const watchStart = operations.length;
    const child = spawn(process.execPath, [fileURLToPath(new URL("./index.js", import.meta.url)), "watch", "--path", root], {
      cwd: folder, windowsHide: true, env: { ...process.env, DRIVEOS_AGENT_HOME: home }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "", finished = false;
    child.stdout.on("data", value => { output += value; }); child.stderr.on("data", value => { output += value; });
    const closed = new Promise<void>(resolve => child.once("close", () => { finished = true; resolve(); }));
    owned.closeWith(async () => { if (!finished) child.kill("SIGKILL"); await closed; });
    async function observed(text: string) {
      const deadline = Date.now() + 10_000;
      while (!output.includes(text)) {
        assert.ok(!finished, `Watcher exited early: ${output}`);
        assert.ok(Date.now() < deadline, `Watcher did not emit ${text}: ${output}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    await observed(`[Watcher Ready] Watching ${root}`);
    fs.unlinkSync(file);
    await observed(`[Watcher File Removed] Queued catalog reconciliation: ${file}`);
    assert.doesNotMatch(output, /Watcher Error|EISDIR/);
    // Watch sessions ask for Turso file-store credentials once after registering the machine.
    assert.deepEqual(operations.slice(watchStart), ["registerMachine", "filesStoreCredentials", "registerDrive"]);
    assert.equal(fs.readFileSync(final)[0], 66);
  });
