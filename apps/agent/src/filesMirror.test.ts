import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FilesMirror, type MirrorPost } from "./filesMirror.js";

const SENTINEL = "sentinel-turso-jwt-0123456789abcdef-DO-NOT-LEAK";

function fileRow(i: number) {
  return {
    id: `file-${i}`, driveId: "drive-1", machineId: "machine-1", projectId: null, source: "local", path: `/media/${i}.mov`,
    name: `${i}.mov`, extension: "mov", sizeBytes: 2_000_000 + i, createdAtFile: 1_700_000_000_000.5, modifiedAtFile: 1_700_000_000_123.25,
    lastSeenAt: 1_700_000_000_000, deletedAt: null, observationRevision: 1, quickHash: `q${i}`, fullHash: null, classification: "RAW",
    riskLevel: "red", storageTier: "hot", isGenerated: false, isRaw: true, isFinal: false, isProjectFile: false, metadata: null, syncedAt: 1000,
  };
}

interface TursoRequest { authorization?: string; body: any }
async function fakeTurso(t: test.TestContext, respond: (request: TursoRequest, index: number) => { status: number; body?: unknown; headers?: Record<string, string> } | null = () => null) {
  const requests: TursoRequest[] = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const entry = { authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") };
    requests.push(entry);
    const custom = respond(entry, requests.length - 1);
    if (custom) {
      response.writeHead(custom.status, { "Content-Type": "application/json", ...(custom.headers ?? {}) });
      response.end(custom.body === undefined ? "" : JSON.stringify(custom.body));
      return;
    }
    const results = entry.body.requests.map((item: any) => item.type === "close" ? { type: "ok", response: { type: "close" } }
      : { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: item.stmt.args.length / 25, rows_written: item.stmt.args.length / 25 } } });
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ baton: null, base_url: null, results }));
  });
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, requests };
}

function backend(credentials: () => { status: number; body: any }) {
  const calls: { endpoint: string; payload: unknown }[] = [];
  const post: MirrorPost = async (endpoint, payload) => {
    calls.push({ endpoint, payload });
    if (endpoint === "filesStoreCredentials") return credentials();
    return { status: 200, body: { success: true } };
  };
  return { post, calls, count: (endpoint: string) => calls.filter(call => call.endpoint === endpoint).length };
}
/** mirrorProtocol null: a backend that does not name one. */
const dual = (url: string, token = SENTINEL, expiresAt = Date.now() + 3_600_000, mirrorProtocol: unknown = 2) =>
  ({ status: 200, body: { success: true, mode: "dual", ...(mirrorProtocol === null ? {} : { mirrorProtocol }), database: { url, token, expiresAt, schemaVersion: 1 } } });
const quiet = () => { /* swallow the one-line stop notice */ };

test("the protocol header is active only while credentials are held", async t => {
  const turso = await fakeTurso(t);
  let reply: { status: number; body: any } = dual(turso.url);
  const api = backend(() => reply);
  const mirror = new FilesMirror({ post: api.post, allowLoopbackForTests: true, log: quiet });
  assert.equal(mirror.active, false);
  await mirror.prepare();
  assert.equal(mirror.active, true);
  await mirror.prepare();
  assert.equal(api.count("filesStoreCredentials"), 1, "valid credentials are reused");
  const convex = new FilesMirror({ post: backend(() => ({ status: 200, body: { success: true, mode: "convex", reason: "backend_convex" } })).post, log: quiet });
  await convex.prepare();
  assert.equal(convex.active, false);
  reply = dual(turso.url, SENTINEL, Date.now() + 60_000);
  const expiring = new FilesMirror({ post: backend(() => reply).post, allowLoopbackForTests: true, log: quiet });
  await expiring.prepare();
  assert.equal(expiring.active, true);
});

test("accepted rows are written in one multi-row statement with the database token", async t => {
  const turso = await fakeTurso(t);
  const mirror = new FilesMirror({ post: backend(() => dual(turso.url)).post, allowLoopbackForTests: true, log: quiet });
  await mirror.prepare();
  await mirror.write({ rows: [fileRow(1), fileRow(2), fileRow(3)] });
  assert.equal(turso.requests.length, 1);
  const [request] = turso.requests;
  assert.equal(request.authorization, `Bearer ${SENTINEL}`);
  assert.equal(request.body.requests.length, 2);
  assert.match(request.body.requests[0].stmt.sql, /^INSERT INTO files \(id,drive_id,/);
  assert.equal(request.body.requests[0].stmt.args.length, 75);
  // created_at_file, modified_at_file, last_seen_at: non-integer times go as text (Turso parses float arguments lossily).
  assert.deepEqual(request.body.requests[0].stmt.args.slice(9, 12),
    [{ type: "text", value: "1700000000000.5" }, { type: "text", value: "1700000000123.25" }, { type: "integer", value: "1700000000000" }]);
  assert.deepEqual(request.body.requests[1], { type: "close" });
  await mirror.write({ rows: [] });
  await mirror.write(undefined);
  assert.equal(turso.requests.length, 1);
});

test("a 401 from Turso refreshes credentials once, then reports instead of retrying forever", async t => {
  const turso = await fakeTurso(t, request => request.authorization === "Bearer old-token-0123456789" || request.authorization === "Bearer still-bad-token-0123" ? { status: 401 } : null);
  const tokens = ["old-token-0123456789", SENTINEL];
  const api = backend(() => dual(turso.url, tokens.shift() ?? SENTINEL));
  const mirror = new FilesMirror({ post: api.post, allowLoopbackForTests: true, log: quiet });
  await mirror.prepare();
  await mirror.write({ rows: [fileRow(1)] });
  assert.equal(api.count("filesStoreCredentials"), 2);
  assert.deepEqual(turso.requests.map(r => r.authorization), ["Bearer old-token-0123456789", `Bearer ${SENTINEL}`]);
  await mirror.finishPass();
  assert.equal(api.count("filesMirrorStatus"), 0);

  const stuck = backend(() => dual(turso.url, "still-bad-token-0123"));
  const failing = new FilesMirror({ post: stuck.post, allowLoopbackForTests: true, log: quiet });
  failing.beginPass();
  await failing.prepare();
  await failing.write({ rows: [fileRow(1)] });
  assert.equal(stuck.count("filesStoreCredentials"), 2, "only one refresh per write");
  await failing.finishPass();
  assert.deepEqual(stuck.calls.filter(c => c.endpoint === "filesMirrorStatus").map(c => c.payload), [{ unmirroredRows: 1, reason: "unauthorized" }]);
});

test("a failed write never throws, stops the pass and sends one status report", async t => {
  const turso = await fakeTurso(t, () => ({ status: 500, body: { error: `boom ${SENTINEL}` } }));
  const api = backend(() => dual(turso.url));
  const logs: string[] = [];
  const mirror = new FilesMirror({ post: api.post, allowLoopbackForTests: true, log: message => logs.push(message) });
  mirror.beginPass();
  await mirror.prepare();
  await mirror.write({ rows: [fileRow(1), fileRow(2)] });
  assert.equal(mirror.active, false, "the header stops for the rest of the pass");
  await mirror.write({ rows: [fileRow(3)] });
  assert.equal(turso.requests.length, 1, "no further Turso writes in this pass");
  await mirror.finishPass();
  await mirror.finishPass();
  assert.deepEqual(api.calls.filter(c => c.endpoint === "filesMirrorStatus").map(c => c.payload), [{ unmirroredRows: 3, reason: "http_error" }]);
  assert.equal(logs.length, 1);
  assert.equal(logs.join("\n").includes(SENTINEL), false);
  assert.equal(logs.join("\n").includes(turso.url), false);
  mirror.beginPass();
  assert.equal(mirror.active, true, "the next pass mirrors again");
});

test("a backend that does not name mirror protocol 2 gets no mirroring (it would refuse or not answer the header)", async t => {
  const turso = await fakeTurso(t);
  for (const mirrorProtocol of [null, 1, 3, "2"]) {
    let now = 1_000_000;
    const api = backend(() => dual(turso.url, SENTINEL, now + 3_600_000, mirrorProtocol));
    const mirror = new FilesMirror({ post: api.post, allowLoopbackForTests: true, now: () => now, log: quiet });
    await mirror.prepare();
    assert.equal(mirror.active, false, String(mirrorProtocol));
    await mirror.prepare();
    assert.equal(api.count("filesStoreCredentials"), 1, "asks again only after the retry window");
    now += 10 * 60_000 + 1;
    await mirror.prepare();
    assert.equal(api.count("filesStoreCredentials"), 2);
  }
  assert.equal(turso.requests.length, 0);
});

test("an older backend's 404 means no mirroring, and asks again only after the retry window", async () => {
  let now = 1_000_000;
  const api = backend(() => ({ status: 404, body: { error: "No matching routes found" } }));
  const mirror = new FilesMirror({ post: api.post, now: () => now, log: quiet });
  await mirror.prepare();
  await mirror.prepare();
  assert.equal(mirror.active, false);
  assert.equal(api.count("filesStoreCredentials"), 1);
  now += 10 * 60_000 + 1;
  await mirror.prepare();
  assert.equal(api.count("filesStoreCredentials"), 2);
  const throwing = new FilesMirror({ post: async () => { throw new Error("offline"); }, log: quiet });
  await throwing.prepare();
  assert.equal(throwing.active, false);
});

test("redirects are refused and database URLs must be https under turso.io", async t => {
  const target = await fakeTurso(t);
  const redirecting = await fakeTurso(t, () => ({ status: 307, headers: { Location: `${target.url}/v2/pipeline` } }));
  const api = backend(() => dual(redirecting.url));
  const mirror = new FilesMirror({ post: api.post, allowLoopbackForTests: true, log: quiet });
  mirror.beginPass();
  await mirror.prepare();
  await mirror.write({ rows: [fileRow(1)] });
  assert.equal(target.requests.length, 0, "the token is never forwarded to a redirect target");
  await mirror.finishPass();
  assert.deepEqual(api.calls.filter(c => c.endpoint === "filesMirrorStatus").map(c => c.payload), [{ unmirroredRows: 1, reason: "http_error" }]);

  for (const url of ["https://evil.example.com", "http://db-org.turso.io", "https://db-org.turso.io.evil.com", "https://user:pw@db-org.turso.io",
    "https://db-org.turso.io:8443", "https://db-org.turso.io/v2", target.url]) {
    const strict = new FilesMirror({ post: backend(() => dual(url)).post, log: quiet });
    await strict.prepare();
    assert.equal(strict.active, false, url);
  }
  const accepted = new FilesMirror({ post: backend(() => dual("https://driveos-dev-k17abc-frmwrkd.aws-eu-central-1.turso.io")).post, log: quiet });
  await accepted.prepare();
  assert.equal(accepted.active, true);
});

test("malformed mirror rows are refused and a convex reply after a 401 drops the rows silently", async t => {
  const turso = await fakeTurso(t, () => ({ status: 401 }));
  let reply: { status: number; body: any } = dual(turso.url);
  const api = backend(() => reply);
  const mirror = new FilesMirror({ post: api.post, allowLoopbackForTests: true, log: quiet });
  mirror.beginPass();
  await mirror.prepare();
  reply = { status: 200, body: { success: true, mode: "convex", reason: "backend_convex" } };
  await mirror.write({ rows: [fileRow(1)] });
  await mirror.finishPass();
  assert.equal(api.count("filesMirrorStatus"), 0);

  const badApi = backend(() => dual(turso.url));
  const strict = new FilesMirror({ post: badApi.post, allowLoopbackForTests: true, log: quiet });
  strict.beginPass();
  await strict.prepare();
  await strict.write({ rows: [{ ...fileRow(1), sizeBytes: "big" }] });
  await strict.finishPass();
  assert.deepEqual(badApi.calls.filter(c => c.endpoint === "filesMirrorStatus").map(c => c.payload), [{ unmirroredRows: 1, reason: "invalid_response" }]);
});

// The real CLI: a fake backend plus a fake Turso reached through a test-only
// --import preload that redirects *.turso.io requests to loopback.
test("real CLI scans mirror rows without ever writing or printing the database token", { timeout: 120_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-files-mirror-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const media = path.join(root, "media");
  fs.mkdirSync(media, { recursive: true });
  for (let i = 0; i < 3; i++) {
    const file = path.join(media, `clip-${i}.mov`);
    fs.writeFileSync(file, crypto.randomBytes(1024 * 1024 + i));
    const stable = new Date(Date.now() - 120_000); fs.utimesSync(file, stable, stable);
  }
  const machineToken = "synthetic-files-mirror-machine-token";
  let tursoMode: "ok" | "fail" = "ok";
  const turso = await fakeTurso(t, () => tursoMode === "fail" ? { status: 500, body: { error: "synthetic" } } : null);
  let credentialsMode: "dual" | "missing" | "protocol1" = "dual";
  const uploads: { header?: string }[] = [];
  const statusReports: unknown[] = [];
  let fileSeq = 0;
  const sockets = new Set<net.Socket>();
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const json = (status: number, body: unknown) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(body)); };
    if (request.headers.authorization !== `Bearer ${machineToken}`) return json(401, { error: "bad token" });
    switch (request.url) {
      case "/api/registerMachine": return json(200, { success: true, machineId: "machine-1" });
      case "/api/registerDrive": return json(200, { success: true, driveId: "drive-1", isNew: true, hasCatalog: false });
      case "/api/startScan": return json(200, { success: true, sessionId: `scan-${Date.now()}` });
      case "/api/filesStoreCredentials":
        return credentialsMode === "missing" ? json(404, { error: "No matching routes found" })
          : json(200, { success: true, mode: "dual", ...(credentialsMode === "dual" ? { mirrorProtocol: 2 } : {}),
            database: { url: "https://driveos-dev-tenant-frmwrkd.aws-eu-central-1.turso.io", token: SENTINEL, expiresAt: Date.now() + 3_600_000, schemaVersion: 1 } });
      case "/api/filesMirrorStatus": statusReports.push(payload); return json(200, { success: true });
      case "/api/uploadBatch": {
        const header = request.headers["x-driveos-files-mirror-protocol"] as string | undefined;
        uploads.push({ header });
        const receipts = payload.files.map((file: any) => ({ path: file.path, fileId: `file-${++fileSeq}`, catalogVersion: 1, driveId: "drive-1", machineId: "machine-1",
          sizeBytes: file.sizeBytes, modifiedAtFile: file.modifiedAtFile, ...(file.quickHash ? { quickHash: file.quickHash } : {}), ...(file.fullHash ? { fullHash: file.fullHash } : {}) }));
        const mirror = header === "2" ? { mirror: { rows: payload.files.map((file: any, i: number) => ({ ...fileRow(fileSeq - payload.files.length + i + 1), path: file.path,
          name: file.name, sizeBytes: file.sizeBytes, modifiedAtFile: file.modifiedAtFile, createdAtFile: file.createdAtFile, quickHash: file.quickHash ?? null })) } } : {};
        return json(200, { success: true, uploaded: payload.files.length, newFiles: payload.files.length, changedFiles: 0, ignoredSmallFiles: 0, receipts, ...mirror });
      }
      default: return json(200, { success: true });
    }
  });
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const baseUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const preload = path.join(root, "turso-loopback-preload.mjs");
  fs.writeFileSync(preload, `const original = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname.endsWith(".turso.io")) return original(${JSON.stringify(turso.url)} + url.pathname, init);
  return original(input, init);
};
`);
  const entry = fileURLToPath(new URL("./index.js", import.meta.url));
  async function agent(home: string, args: string[]) {
    const child = spawn(process.execPath, ["--import", new URL(`file:///${preload.replace(/\\/g, "/").replace(/^\//, "")}`).href, entry, ...args], {
      cwd: root, windowsHide: true, env: { ...process.env, DRIVEOS_AGENT_HOME: home, DRIVEOS_CONVEX_URL: baseUrl }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; });
    const timer = setTimeout(() => child.kill(), 60_000);
    const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    clearTimeout(timer);
    return { code, output };
  }
  const homeFiles = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
    .flatMap(item => item.isDirectory() ? homeFiles(path.join(dir, item.name)) : [path.join(dir, item.name)]);
  async function scan(name: string) {
    const home = path.join(root, `home-${name}`);
    const init = await agent(home, ["init", "--machine", `mirror-${name}`, "--owner", "files-mirror@driveos.test", "--convex", baseUrl,
      "--auth-token", machineToken, "--roots", media, "--central-quarantine", "--quarantine", path.join(root, `quarantine-${name}`)]);
    assert.equal(init.code, 0, init.output);
    const result = await agent(home, ["scan", "--path", media]);
    for (const file of homeFiles(home)) assert.equal(fs.readFileSync(file).includes(SENTINEL), false, `token leaked into ${path.basename(file)}`);
    assert.equal(result.output.includes(SENTINEL), false, "token leaked into CLI output");
    return { ...result, home };
  }

  const ok = await scan("ok");
  assert.equal(ok.code, 0, ok.output);
  assert.ok(uploads.length >= 1 && uploads.every(upload => upload.header === "2"), "uploads carry the protocol header while credentials are held");
  const written = turso.requests.filter(r => r.body.requests?.[0]?.stmt);
  assert.ok(written.length >= 1);
  assert.ok(written.every(r => r.authorization === `Bearer ${SENTINEL}`));
  assert.equal(written.reduce((n, r) => n + r.body.requests[0].stmt.args.length / 25, 0), 3, "all three accepted rows reach Turso");
  assert.deepEqual(statusReports, []);

  tursoMode = "fail"; uploads.length = 0;
  const failed = await scan("fail");
  assert.equal(failed.code, 0, `a Turso failure must not fail the scan:\n${failed.output}`);
  assert.deepEqual(statusReports, [{ unmirroredRows: 3, reason: "http_error" }]);

  credentialsMode = "missing"; tursoMode = "ok"; uploads.length = 0; statusReports.length = 0;
  const before = turso.requests.length;
  const legacy = await scan("legacy");
  assert.equal(legacy.code, 0, legacy.output);
  assert.ok(uploads.length >= 1 && uploads.every(upload => upload.header === undefined), "no header without credentials");
  assert.equal(turso.requests.length, before);
  const offline = path.join(legacy.home, "driveos-agent-offline-log.txt");
  assert.equal(fs.existsSync(offline) && fs.readFileSync(offline, "utf8").includes("filesStoreCredentials"), false, "an older backend's 404 is not an offline sync failure");

  // A backend from before protocol 2 hands out credentials but would reject header "2".
  credentialsMode = "protocol1"; uploads.length = 0;
  const older = await scan("protocol1");
  assert.equal(older.code, 0, older.output);
  assert.ok(uploads.length >= 1 && uploads.every(upload => upload.header === undefined), "no header for a backend that does not name protocol 2");
  assert.equal(turso.requests.length, before);
  assert.deepEqual(statusReports, []);
});
