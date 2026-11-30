import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

type Reply = { status?: number; body?: unknown; location?: string } | "disconnect";
async function fixture(t: test.TestContext, reply: (operation: string, payload: any, root: string) => Reply) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-forget-test-"));
  const root = path.join(folder, "Media"), home = path.join(folder, "agent-home");
  fs.mkdirSync(root); fs.mkdirSync(home);
  fs.writeFileSync(path.join(root, "keep.txt"), "Synthetic media must remain untouched.");
  const calls: { operation: string; payload: any }[] = [];
  const server = http.createServer((request, response) => {
    let input = "";
    request.on("data", data => { input += data; });
    request.on("end", () => {
      const operation = request.url!.slice("/api/".length), payload = JSON.parse(input);
      calls.push({ operation, payload });
      const answer = reply(operation, payload, root);
      if (answer === "disconnect") { request.socket.destroy(); return; }
      response.writeHead(answer.status ?? 200, { "Content-Type": "application/json", ...(answer.location ? { Location: answer.location } : {}) });
      response.end(JSON.stringify(answer.body ?? {}));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const configPath = path.join(home, "driveos-config.json");
  fs.writeFileSync(configPath, JSON.stringify({ machineName: "Forget-QA", ownerId: "synthetic", convexUrl: url,
    authToken: "synthetic-test-token", quarantineRoot: path.join(folder, "quarantine"), scanRoots: [root], minFileSizeBytes: 1048576, fullHash: false }));
  const before = fs.readFileSync(configPath, "utf8");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    // Only delete the exact fresh test directory allocated by mkdtemp above.
    assert.equal(path.dirname(folder), path.resolve(os.tmpdir()));
    assert.ok(path.basename(folder).startsWith("driveos-forget-test-"));
    fs.rmSync(folder, { recursive: true, force: true });
  });
  async function run() {
    const entry = fileURLToPath(new URL("./index.js", import.meta.url));
    const child = spawn(process.execPath, [entry, "forget-drive", "--path", root], {
      cwd: folder, windowsHide: true, env: { ...process.env, DRIVEOS_AGENT_HOME: home }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; });
    const timeout = setTimeout(() => child.kill(), 15_000);
    const code = await new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); })
      .finally(() => clearTimeout(timeout));
    assert.equal(fs.readFileSync(path.join(root, "keep.txt"), "utf8"), "Synthetic media must remain untouched.");
    return { code, output };
  }
  return { root, calls, before, config: () => JSON.parse(fs.readFileSync(configPath, "utf8")),
    unchanged: () => assert.equal(fs.readFileSync(configPath, "utf8"), before), run };
}

test("forget-drive supports exact-root removal against an older backend without guessing aliases", async t => {
  const f = await fixture(t, operation => operation === "resolveDrive" ? { status: 404 } : { body: { success: true, removed: true } });
  const result = await f.run();
  assert.equal(result.code, 0, result.output); assert.deepEqual(f.config().scanRoots, []);
  assert.deepEqual(f.calls, [
    { operation: "resolveDrive", payload: { volumeId: `${process.platform}:${f.root}`, machineId: "Forget-QA" } },
    { operation: "removeDrive", payload: { volumeId: `${process.platform}:${f.root}`, machineId: "Forget-QA" } },
  ]);
});

test("offline forget-drive untracks its exact local root without claiming the remote catalog cleared", async t => {
  const f = await fixture(t, () => "disconnect");
  const result = await f.run();
  assert.equal(result.code, 0, result.output); assert.deepEqual(f.config().scanRoots, []);
  assert.deepEqual(f.calls.map(call => call.operation), ["resolveDrive", "removeDrive"]);
  assert.match(result.output, /backend was unavailable/); assert.doesNotMatch(result.output, /No catalog existed/);
});

test("forget-drive preserves configuration on authentication, ownership and redirect failures", async t => {
  for (const answer of [
    { status: 401, body: { error: "Unauthorized" } },
    { status: 500, body: { error: "Ownership conflict" } },
    { body: { success: true, drive: null, reason: "legacy_catalog_ownership_conflict" } },
    { status: 302, location: "http://127.0.0.1:1/forbidden" },
  ]) {
    await t.test(JSON.stringify(answer), async sub => {
      const f = await fixture(sub, () => answer);
      const result = await f.run();
      assert.equal(result.code, 1, result.output); f.unchanged();
      assert.deepEqual(f.calls.map(call => call.operation), ["resolveDrive"]);
    });
  }
});

test("resolved forget-drive binds removal to the selected ID before saving local roots", async t => {
  const f = await fixture(t, (operation, _payload, root) => ({ body: operation === "resolveDrive"
    ? { success: true, drive: { driveId: "selected-drive", volumeId: `${process.platform}:${root}`, mountPath: root } }
    : { success: true, removed: true } }));
  const result = await f.run();
  assert.equal(result.code, 0, result.output); assert.deepEqual(f.config().scanRoots, []);
  assert.equal(f.calls[1].payload.expectedDriveId, "selected-drive");
});

test("forget-drive does not untrack when the resolved catalog changes before removal", async t => {
  const f = await fixture(t, (operation, _payload, root) => ({ body: operation === "resolveDrive"
    ? { success: true, drive: { driveId: "old-drive", volumeId: `${process.platform}:${root}`, mountPath: root } }
    : { success: true, removed: false, reason: "drive_identity_changed" } }));
  const result = await f.run();
  assert.equal(result.code, 1, result.output); f.unchanged(); assert.equal(f.calls[1].payload.expectedDriveId, "old-drive");
});

test("forget-drive rejects invalid or unrelated resolved roots before removal or config writes", async t => {
  for (const returned of ["missing", "unrelated"]) await t.test(returned, async sub => {
    const f = await fixture(sub, (_operation, _payload, root) => ({ body: { success: true,
      drive: { driveId: "selected-drive", volumeId: `${process.platform}:${root}`, ...(returned === "missing" ? {} : { mountPath: `${root}-other` }) } } }));
    const result = await f.run();
    assert.equal(result.code, 1, result.output); f.unchanged(); assert.equal(f.calls.length, 1);
  });
});
