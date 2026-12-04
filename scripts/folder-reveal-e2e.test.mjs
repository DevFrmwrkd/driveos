import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const repository = fileURLToPath(new URL("../", import.meta.url));
const nativeRequire = createRequire(import.meta.url);
function load(relative) {
  const filename = path.join(repository, relative), module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  new Function("require", "module", "exports", code)(nativeRequire, module, module.exports);
  return module.exports;
}
const web = load("apps/web/src/lib/file-location.ts");
const desktop = load("apps/desktop/src/folderReveal.ts");

// Real web link encoder -> desktop protocol queue -> real CLI -> authenticated
// loopback HTTP -> real local filesystem. Native confirmation and file-manager
// launch are injected; no installed app, user drive, or OS association is used.
test("web folder handoff verifies live CLI identity and preserves synthetic files", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-reveal-e2e-"));
  const home = path.join(directory, "profile"), root = path.join(directory, "Sample media");
  fs.mkdirSync(home); fs.mkdirSync(root);
  const filePath = path.join(root, "Review & keep #1.mov");
  const bytes = "Synthetic duplicate remains unchanged after folder reveal.";
  fs.writeFileSync(filePath, bytes);
  const calls = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      calls.push({ path: request.url, auth: request.headers.authorization, body });
      response.writeHead(request.url === "/api/agentIdentity" ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify({ success: true, machineId: "qa-machine", tenantId: "qa-workspace", name: "Folder QA" }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const backendUrl = `http://127.0.0.1:${server.address().port}`;
  const configuration = JSON.stringify({ machineName: "Folder QA", ownerId: "qa", convexUrl: backendUrl,
    authToken: "synthetic-folder-token", scanRoots: [root], quarantineRoot: path.join(home, "quarantine"),
    minFileSizeBytes: 1048576, fullHash: false });
  fs.writeFileSync(path.join(home, "driveos-config.json"), configuration);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.equal(fs.readFileSync(filePath, "utf8"), bytes);
    assert.equal(fs.readFileSync(path.join(home, "driveos-config.json"), "utf8"), configuration);
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("driveos-reveal-e2e-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  async function verifiedStatus() {
    const child = spawn(process.execPath, [path.join(repository, "apps/agent/dist/index.js"), "status", "--json", "--verify-identity"], {
      cwd: directory, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, DRIVEOS_AGENT_HOME: home },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 15_000);
    const code = await new Promise((resolve, reject) => { child.once("close", resolve); child.once("error", reject); })
      .finally(() => clearTimeout(timer));
    assert.equal(code, 0, stderr);
    assert.doesNotMatch(stdout + stderr, /synthetic-folder-token/);
    return JSON.parse(stdout);
  }
  const location = { path: filePath, machineId: "qa-machine", tenantId: "qa-workspace", source: "local", drive: "qa-drive" };
  const context = web.fileLocationContext(location, [{ _id: "qa-machine", tenantId: "qa-workspace", name: "Folder QA", platform: process.platform }],
    { "qa-drive": { tenantId: "qa-workspace", machineId: "qa-machine", name: "Sample media", status: "online" } });
  assert.equal(context.local, true);
  const link = web.revealLocationUrl({ ...location, platform: context.platform, backendUrl });
  assert.ok(link);
  assert.equal(desktop.parseRevealLink(link).filePath, filePath);
  const shown = [], prompts = [], messages = [];
  let approved = true;
  const queue = desktop.createFolderRevealQueue({
    getStatus: verifiedStatus,
    confirm: async (selected, machine) => { prompts.push({ selected, machine }); return approved; },
    reveal: selected => shown.push(selected),
    notify: async message => messages.push(message),
  });
  queue.enqueue(link); queue.start(); await queue.drained();
  assert.deepEqual(shown, [fs.realpathSync(filePath)]);
  assert.deepEqual(prompts, [{ selected: fs.realpathSync(filePath), machine: "Folder QA" }]);
  assert.deepEqual(messages, []);
  assert.equal(calls.length, 2, "identity is rechecked after approval");

  approved = false;
  queue.enqueue(link); await queue.drained();
  assert.equal(prompts.length, 2);
  assert.equal(shown.length, 1, "cancel never invokes the native reveal");

  const otherComputer = web.revealLocationUrl({ ...location, machineId: "another-machine", platform: context.platform, backendUrl });
  queue.enqueue(otherComputer); await queue.drained();
  assert.equal(prompts.length, 2, "another computer is rejected before confirmation");
  assert.equal(shown.length, 1);
  assert.match(messages[0], /different computer or workspace/);
  assert.ok(calls.every(call => call.path === "/api/agentIdentity" && call.body === "{}" && call.auth === "Bearer synthetic-folder-token"));
  assert.equal(calls.length, 4, "no registration, job, scan, analysis or file mutation endpoint is called");
});
