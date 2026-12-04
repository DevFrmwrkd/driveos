import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

type Reply = { status?: number; text?: string; body?: unknown; location?: string } | "disconnect";
function selectedAgentEntry() {
  const supplied = process.env.DRIVEOS_TEST_AGENT_ENTRY;
  const entry = supplied === undefined ? fileURLToPath(new URL("./index.js", import.meta.url)) : supplied;
  assert.ok(path.isAbsolute(entry), "The selected CLI or packaged agent entry must be absolute.");
  assert.ok(fs.statSync(entry).isFile(), "The selected CLI or packaged agent entry must be a file.");
  const resolved = fs.realpathSync(entry);
  assert.notEqual(resolved, fs.realpathSync(fileURLToPath(import.meta.url)), "The agent entry must not recursively execute its regression test.");
  return resolved;
}
async function fixture(t: test.TestContext, reply: Reply) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-identity-test-"));
  const home = path.join(directory, "agent-home"), root = path.join(directory, "Media");
  fs.mkdirSync(home); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "keep.txt"), "Synthetic media remains untouched.");
  const requests: { path?: string; auth?: string; payload: unknown }[] = [];
  const service = http.createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      requests.push({ path: request.url, auth: request.headers.authorization, payload: JSON.parse(body) });
      if (reply === "disconnect") { request.socket.destroy(); return; }
      response.writeHead(reply.status ?? 200, { "Content-Type": "application/json", ...(reply.location ? { Location: reply.location } : {}) });
      response.end(reply.text ?? JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
  const convexUrl = `http://127.0.0.1:${(service.address() as net.AddressInfo).port}`;
  const configPath = path.join(home, "driveos-config.json");
  const config = { machineName: "Identity-QA", ownerId: "synthetic", convexUrl,
    authToken: "synthetic-identity-token", quarantineRoot: path.join(home, "quarantine"),
    scanRoots: [root], minFileSizeBytes: 1048576, fullHash: false,
    // Deliberately stale fields must never be accepted as verified identity.
    machineId: "stale-machine", tenantId: "stale-workspace" };
  const before = JSON.stringify(config);
  fs.writeFileSync(configPath, before);
  t.after(async () => {
    service.closeAllConnections();
    await new Promise<void>(resolve => service.close(() => resolve()));
    assert.equal(fs.readFileSync(configPath, "utf8"), before);
    assert.equal(fs.readFileSync(path.join(root, "keep.txt"), "utf8"), "Synthetic media remains untouched.");
    const target = path.resolve(directory);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    assert.ok(path.basename(target).startsWith("driveos-identity-test-"));
    fs.rmSync(target, { recursive: true, force: true });
  });
  async function run(verify = true) {
    const child = spawn(process.execPath, [selectedAgentEntry(), "status", "--json", ...(verify ? ["--verify-identity"] : [])], {
      cwd: directory, windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", DRIVEOS_AGENT_HOME: home }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 15_000);
    const code = await new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); })
      .finally(() => clearTimeout(timer));
    assert.doesNotMatch(stdout + stderr, /synthetic-identity-token/);
    return { code, stdout, stderr };
  }
  return { run, requests, configPath, convexUrl, root };
}

test("identity regressions honor explicit packaged entries and reject invalid overrides without fallback", async t => {
  const f = await fixture(t, { body: { success: true, machineId: "machine-live", tenantId: "tenant-live", name: "Identity-QA" } });
  const previous = process.env.DRIVEOS_TEST_AGENT_ENTRY;
  try {
    for (const invalid of ["", "relative-agent.cjs", path.join(f.root, "missing-agent.cjs"), f.root, fileURLToPath(import.meta.url)]) {
      process.env.DRIVEOS_TEST_AGENT_ENTRY = invalid;
      await assert.rejects(f.run(), /absolute|ENOENT|must be a file|recursively/);
    }
    // Simulate an older packaged bundle that does not implement the new flag.
    // This must fail as that bundle, rather than silently running checkout code.
    const oldEntry = path.join(f.root, "older-packaged-agent.cjs");
    fs.writeFileSync(oldEntry, `if (process.env.ELECTRON_RUN_AS_NODE !== "1") process.exitCode = 9;
else { process.stderr.write("Older packaged agent: unknown option --verify-identity\\n"); process.exitCode = 23; }\n`);
    process.env.DRIVEOS_TEST_AGENT_ENTRY = oldEntry;
    const result = await f.run();
    assert.equal(result.code, 23, result.stdout + result.stderr);
    assert.match(result.stderr, /Older packaged agent: unknown option --verify-identity/);
    assert.equal(result.stdout, "");
    assert.deepEqual(f.requests, [], "neither invalid nor older overrides may run the checkout CLI");
  } finally {
    if (previous === undefined) delete process.env.DRIVEOS_TEST_AGENT_ENTRY;
    else process.env.DRIVEOS_TEST_AGENT_ENTRY = previous;
  }
});

test("ordinary status stays local and does not expose cached identity fields", async t => {
  const f = await fixture(t, "disconnect"), result = await f.run(false);
  assert.equal(result.code, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.machineName, "Identity-QA");
  assert.equal(status.convexUrl, f.convexUrl);
  assert.deepEqual(status.scanRoots, [f.root]);
  assert.equal(status.machineId, undefined); assert.equal(status.tenantId, undefined);
  assert.deepEqual(f.requests, []);
});

test("verified status reads live token-scoped identity without registration or config changes", async t => {
  const f = await fixture(t, { body: { success: true, machineId: "machine-live", tenantId: "tenant-live", name: "Identity-QA" } });
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim().split("\n").length, 1);
  const status = JSON.parse(result.stdout);
  assert.equal(status.machineId, "machine-live"); assert.equal(status.tenantId, "tenant-live");
  assert.equal(status.convexUrl, f.convexUrl);
  assert.deepEqual(f.requests, [{ path: "/api/agentIdentity", auth: "Bearer synthetic-identity-token", payload: {} }]);
});

for (const [label, reply] of [
  ["revoked token", { status: 401, body: { error: "synthetic-identity-token must not be echoed" } }],
  ["older backend", { status: 404 }],
  ["offline backend", "disconnect"],
  ["redirect", { status: 307, location: "/forbidden-target" }],
  ["malformed JSON", { text: "not JSON" }],
  ["missing identity", { body: { success: true, name: "Identity-QA" } }],
  ["name mismatch", { body: { success: true, machineId: "machine-live", tenantId: "tenant-live", name: "Other computer" } }],
  ["malformed IDs", { body: { success: true, machineId: "machine\nforeign", tenantId: "tenant-live", name: "Identity-QA" } }],
  ["oversized response", { text: "x".repeat(4097) }],
] satisfies [string, Reply][]) {
  test(`verified status fails closed for ${label} and never uses cached IDs`, async t => {
    const f = await fixture(t, reply), result = await f.run();
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.equal(result.stdout.trim(), "");
    assert.match(result.stderr, /Could not verify this computer and workspace/);
    assert.doesNotMatch(result.stdout + result.stderr, /stale-machine|stale-workspace/);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].path, "/api/agentIdentity");
  });
}
