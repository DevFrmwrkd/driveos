import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createProcessLock } from "./scanLock.js";

type PortRange = readonly [number, number];

function linuxEphemeralRange(value: string): PortRange {
  const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(value);
  if (!match) throw new Error("Invalid Linux ephemeral-port range for the scan fixture.");
  const low = Number(match[1]), high = Number(match[2]);
  if (low < 1 || high > 65535 || low > high) throw new Error("Invalid Linux ephemeral-port range for the scan fixture.");
  return [low, high];
}

function fixturePortEligible(port: number, ephemeral: PortRange | undefined, httpPort: number, selected: ReadonlySet<number>): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535 && port !== httpPort && !selected.has(port)
    && (!ephemeral || port < ephemeral[0] || port > ephemeral[1]);
}

test("scan fixture port eligibility excludes the whole configured ephemeral range and existing fixture ports", () => {
  const range = linuxEphemeralRange("32768\t60999\n");
  const selected = new Set([62001]);
  for (const port of [32768, 56670, 60999, 62000, 62001, 0, 65536, NaN, 1.5]) {
    assert.equal(fixturePortEligible(port, range, 62000, selected), false, `Port ${port} must be excluded`);
  }
  for (const port of [32767, 61000, 65535]) assert.equal(fixturePortEligible(port, range, 62000, selected), true);
  assert.equal(fixturePortEligible(56670, undefined, 62000, selected), true, "Other Unix hosts have no assumed Linux range.");
});

test("scan fixture parses configured Linux ranges and rejects malformed or unusable range records", () => {
  assert.deepEqual(linuxEphemeralRange(" 10000 65000 "), [10000, 65000]);
  assert.equal(fixturePortEligible(62000, linuxEphemeralRange("10000 65000"), 65001, new Set()), false);
  for (const value of ["", "32768", "32768 60999 extra", "0 65535", "49152 70000", "65535 49152", "1.5 20000"]) {
    assert.throws(() => linuxEphemeralRange(value), /Invalid Linux ephemeral-port range/);
  }
});

test("real one-shot CLI commands exit naturally and reject unfinished redirect responses", { timeout: 120_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-scan-exit-"));
  const media = path.join(root, "media", "06_RENDERS_CACHE");
  const filename = path.join(media, "preview.dat");
  fs.mkdirSync(media, { recursive: true });
  // One shared 1 MiB file keeps all subprocess scenarios below 3 MiB on disk.
  fs.writeFileSync(filename, Buffer.alloc(1024 * 1024, 65));
  const stable = new Date(Date.now() - 120_000); fs.utimesSync(filename, stable, stable);
  const fullHash = crypto.createHash("sha256").update(fs.readFileSync(filename)).digest("hex");
  const token = "synthetic-loopback-scan-exit-token";
  const children = new Set<ChildProcess>();
  const catalogs = new Map<string, Map<string, any>>();
  const driveIds = new Map<string, string>();
  const completed: { sessionId: string; driveId: string; status: string }[] = [];
  const analysisRequests: { sessionId: string; completedCount: number }[] = [];
  const sessions = new Map<string, string>();
  const failures: string[] = [];
  let sessionSequence = 0;
  let redirectEndpoint: string | undefined;
  let connectReplyStatus: number | undefined;
  let failureEndpoint: string | undefined;
  let failureStatus = 500;
  let queuedScanJob: any;
  const scanJobs = new Map<string, any>();
  const jobReports: any[] = [];
  const jobUpdates: any[] = [];
  let rejectScanClaim = false;
  let heldUpload: { entered: () => void; released: Promise<void> } | undefined;
  let targets = 0;
  let uploads = 0;
  const entry = process.env.DRIVEOS_TEST_AGENT_ENTRY || fileURLToPath(new URL("./index.js", import.meta.url));
  assert.ok(path.isAbsolute(entry), "The selected CLI or packaged agent entry must be absolute.");
  assert.ok(fs.statSync(entry).isFile());

  const server = http.createServer(async (request, response) => {
    response.on("error", () => { /* The rejected redirect intentionally closes this response. */ });
    const json = (status: number, body: unknown) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(body)); };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const endpoint = request.url || "";
      if (request.headers.authorization !== `Bearer ${token}`) return json(401, { error: "Invalid synthetic fixture token" });
      if (endpoint.startsWith("/final/")) {
        targets++;
        // Default fetch follows this response and reports scan success while
        // the unfinished intermediate body keeps referenced sockets alive.
        return json(200, { success: true, machineId: "redirected-machine", receipts: [] });
      }
      if (endpoint === redirectEndpoint) {
        response.writeHead(307, { Location: `/final/${endpoint.slice(1)}`, "Content-Type": "application/json", "Content-Length": "100000000" });
        response.write(Buffer.alloc(65536, 65));
        return; // Intentionally never end the intermediate redirect body.
      }
      if (endpoint === failureEndpoint) {
        if (failureStatus === 429) response.setHeader("Retry-After", "1");
        return json(failureStatus, { error: `Synthetic HTTP ${failureStatus} failure` });
      }
      if (endpoint === "/api/registerMachine" && connectReplyStatus !== undefined) {
        response.writeHead(connectReplyStatus, { "Content-Type": "application/json", "Content-Length": "100000000" });
        response.write(Buffer.alloc(65536, 65));
        return; // Connect needs the status, not an unused never-ending body.
      }
      if (endpoint === "/api/registerMachine") return json(200, { success: true, machineId: `machine-${payload.name}` });
      if (endpoint === "/api/registerDrive") {
        const scope = `${payload.machineId}|${payload.volumeId}`;
        let driveId = driveIds.get(scope);
        if (!driveId) {
          const count = [...driveIds.keys()].filter(key => key.startsWith(`${payload.machineId}|`)).length;
          driveId = `drive-${payload.machineId}${count ? `-root-${count + 1}` : ""}`;
          driveIds.set(scope, driveId);
        }
        if (!catalogs.has(driveId)) catalogs.set(driveId, new Map());
        const hasCatalog = catalogs.get(driveId)!.size > 0;
        return json(200, { success: true, driveId, isNew: !hasCatalog, hasCatalog });
      }
      if (endpoint === "/api/startScan") {
        const sessionId = `scan-${++sessionSequence}`; sessions.set(sessionId, payload.driveId);
        return json(200, { success: true, sessionId });
      }
      if (endpoint === "/api/uploadBatch") {
        if (heldUpload) {
          const held = heldUpload; heldUpload = undefined;
          held.entered(); await held.released;
        }
        uploads++;
        const catalog = catalogs.get(payload.driveId)!;
        const receipts = payload.files.map((file: any) => {
          const previous = catalog.get(file.path);
          const stored = { ...previous, ...file, fileId: previous?.fileId || `file-${payload.driveId}-${catalog.size + 1}`, catalogVersion: (previous?.catalogVersion || 0) + 1,
            driveId: payload.driveId, machineId: payload.machineId };
          catalog.set(file.path, stored);
          return { path: stored.path, fileId: stored.fileId, catalogVersion: stored.catalogVersion,
            driveId: stored.driveId, machineId: stored.machineId, sizeBytes: stored.sizeBytes, modifiedAtFile: stored.modifiedAtFile,
            ...(stored.quickHash ? { quickHash: stored.quickHash } : {}), ...(stored.fullHash ? { fullHash: stored.fullHash } : {}) };
        });
        return json(200, { success: true, receipts });
      }
      if (endpoint === "/api/completeScan") {
        completed.push({ sessionId: payload.sessionId, driveId: sessions.get(payload.sessionId)!, status: payload.status });
        return json(200, { success: true });
      }
      if (endpoint === "/api/requestScanAnalysis") {
        assert.ok(completed.some(scan => scan.sessionId === payload.sessionId && scan.status === "completed"), "Analysis must follow an acknowledged successful scan.");
        analysisRequests.push({ sessionId: payload.sessionId, completedCount: completed.length });
        return json(200, { success: true, message: "Duplicate and cleanup analysis queued. File operations require approval." });
      }
      if (endpoint === "/api/pollPendingJobs") {
        if (queuedScanJob) scanJobs.set(queuedScanJob._id, queuedScanJob);
        return json(200, queuedScanJob && ["approved", "queued", "running"].includes(queuedScanJob.status) ? [queuedScanJob] : []);
      }
      if (endpoint === "/api/updateJobStatus") {
        jobUpdates.push(payload);
        const job = scanJobs.get(payload.jobId);
        if (!job || typeof payload.claimToken !== "string")
          return json(200, { claimed: false, reason: "Unknown synthetic job" });
        if (payload.status === "running") {
          if (rejectScanClaim) return json(200, { claimed: false, reason: "Another synthetic attempt won the claim" });
          if (["approved", "queued"].includes(job.status) || (job.status === "running" && job.leaseExpiresAt <= Date.now())) {
            job.status = "running"; job.claimToken = payload.claimToken;
          }
          else if (job.status !== "running" || job.claimToken !== payload.claimToken)
            return json(200, { claimed: false, reason: "Synthetic lease mismatch" });
          job.leaseExpiresAt = Date.now() + 120_000;
        } else {
          if (job.status !== "running" || job.claimToken !== payload.claimToken)
            return json(200, { claimed: false, reason: "Synthetic lease mismatch" });
          jobReports.push(payload); job.status = payload.status; job.result = payload.result;
        }
        return json(200, { claimed: true, leaseExpiresAt: Date.now() + 120_000 });
      }
      // A backend in its default convex mode: the agent mirrors nothing.
      if (endpoint === "/api/filesStoreCredentials") return json(200, { success: true, mode: "convex", reason: "backend_convex" });
      failures.push(`Unexpected fixture endpoint ${endpoint}`);
      return json(404, { error: "Unexpected fixture endpoint" });
    } catch (error) {
      failures.push(String(error));
      if (!response.headersSent) json(500, { error: "Synthetic fixture failed" });
      else response.destroy();
    }
  });
  server.keepAliveTimeout = 30_000;
  t.after(async () => {
    await Promise.all([...children].map(child => new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("close", () => resolve()); child.kill();
    })));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const httpPort = address.port;
  const baseUrl = `http://127.0.0.1:${httpPort}`;
  const ephemeral = process.platform === "linux"
    ? linuxEphemeralRange(fs.readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8")) : undefined;
  const selectedLockPorts = new Set<number>();
  async function fixtureHome(name: string): Promise<string> {
    // Windows keeps its existing named-pipe fixture path. Unix TCP mutexes must
    // not compete with this fixture's HTTP sockets or earlier home namespaces.
    if (process.platform === "win32") return path.join(root, `home-${name}`);
    const attempts = 128;
    let unavailable = "No eligible TCP mutex port was found.";
    for (let attempt = 0; attempt < attempts; attempt++) {
      const home = path.join(root, `home-${name}-${attempt}`);
      const lockPath = path.join(home, "driveos-scan.lock");
      const probe = createProcessLock(lockPath, { honorLegacyOwner: true });
      if (!(await probe.acquire())) { unavailable = probe.lastFailure ?? unavailable; continue; }
      try {
        // Read the actual transport selected by ProcessLock while it is held;
        // never copy its private path-to-port hash into this test fixture.
        const record = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        assert.equal(record.version, 2, "Unix scan fixture requires the real TCP mutex record.");
        assert.equal(record.host, "127.0.0.1");
        assert.ok(Number.isInteger(record.port) && record.port >= 1 && record.port <= 65535);
        if (!fixturePortEligible(record.port, ephemeral, httpPort, selectedLockPorts)) continue;
        selectedLockPorts.add(record.port);
        return home;
      } finally { await probe.release(); }
    }
    throw new Error(`Could not prepare an isolated scan fixture home after ${attempts} setup candidates. ${unavailable}`);
  }
  async function agent(home: string, args: string[]) {
    const child = spawn(process.execPath, [entry, ...args], { cwd: root, windowsHide: true,
      env: { ...process.env, DRIVEOS_AGENT_HOME: home, DRIVEOS_CONVEX_URL: baseUrl }, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    let output = "", timedOut = false;
    child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 10_000);
    try {
      const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal }));
      });
      assert.equal(timedOut, false, `CLI did not exit naturally:\n${output}`);
      assert.equal(outcome.signal, null, output);
      return { ...outcome, output };
    } finally { clearTimeout(timer); children.delete(child); }
  }
  async function initialize(name: string) {
    const home = await fixtureHome(name);
    const result = await agent(home, ["init", "--machine", name, "--owner", "scan-exit@driveos.test", "--convex", baseUrl,
      "--auth-token", token, "--roots", path.dirname(media), "--central-quarantine", "--quarantine", path.join(root, `quarantine-${name}`)]);
    assert.equal(result.code, 0, result.output);
    return home;
  }
  const assertUnlocked = (home: string) => assert.equal(fs.existsSync(path.join(home, "driveos-scan.lock")), false, "A finished one-shot scan must release its process lock.");
  const assertMetadata = (name: string) => {
    const catalog = catalogs.get(`drive-machine-${name}`)!;
    assert.equal(catalog.size, 1);
    assert.equal(catalog.get(filename).sizeBytes, 1024 * 1024);
    assert.equal(catalog.get(filename).fullHash, fullHash);
    assert.equal(catalog.get(filename).path, filename);
  };
  const statePath = (home: string) => path.join(home, "driveos-agent-state.json");
  const readState = (home: string) => JSON.parse(fs.readFileSync(statePath(home), "utf8"));
  const lastSuccess = "2001-02-03T04:05:06.000Z";
  const lastSuccessFiles = 37, lastSuccessBytes = 9_876_543_210;
  const seedLastSuccess = (home: string) => fs.writeFileSync(statePath(home), JSON.stringify({ paused: false,
    lastSyncCompletedAt: lastSuccess, lastSyncFiles: lastSuccessFiles, lastSyncBytes: lastSuccessBytes }));
  const assertLastSuccess = (home: string) => {
    const state = readState(home);
    assert.equal(state.lastSyncCompletedAt, lastSuccess, "Incomplete attempts preserve the last successful timestamp.");
    assert.equal(state.lastSyncFiles, lastSuccessFiles, "Counts must describe that same successful attempt.");
    assert.equal(state.lastSyncBytes, lastSuccessBytes, "Bytes must describe that same successful attempt.");
  };
  const commands = [
    { name: "scan", args: ["scan", "--path", path.dirname(media), "--full-hash"], cycle: false },
    { name: "scan-now", args: ["scan-now", "--full-hash"], cycle: true },
    { name: "sync-once", args: ["sync", "--once", "--full-hash"], cycle: true },
  ];
  const assertNotOverallComplete = (output: string) => assert.doesNotMatch(output, /\[Sync Cycle Complete\]/);
  const assertUnstamped = (home: string) => {
    const cache = JSON.parse(fs.readFileSync(path.join(home, "driveos-hash-cache.json"), "utf8"));
    assert.ok(Object.keys(cache).length > 0);
    for (const entry of Object.values(cache) as any[]) { assert.equal(entry.uploadedFp, undefined); assert.equal(entry.catalogReceipt, undefined); }
  };

  await t.test("normal full-hash, unchanged, forced and scheduled-once scans exit with metadata intact", async () => {
    const home = await initialize("normal");
    const first = await agent(home, ["scan", "--path", path.dirname(media), "--full-hash"]);
    assert.equal(first.code, 0, first.output); assert.match(first.output, /1 uploaded/); assertUnlocked(home); assertMetadata("normal");
    const count = uploads;
    const unchanged = await agent(home, ["scan", "--path", path.dirname(media)]);
    assert.equal(unchanged.code, 0, unchanged.output); assert.match(unchanged.output, /0 uploaded, 1 unchanged/); assert.equal(uploads, count); assertUnlocked(home);
    const forced = await agent(home, ["scan", "--path", path.dirname(media), "--force-full"]);
    assert.equal(forced.code, 0, forced.output); assert.equal(uploads, count + 1); assertUnlocked(home); assertMetadata("normal");
    for (const args of [["scan-now"], ["sync", "--once"]]) {
      const once = await agent(home, args);
      assert.equal(once.code, 0, once.output); assert.match(once.output, /Sync Cycle Complete/); assertUnlocked(home); assertMetadata("normal");
    }
  });

  await t.test("one explicit cycle queues analysis once after every root and progressive pass, while scheduled scans stay scan-only", async () => {
    const home = await initialize("scan-analysis"), configPath = path.join(home, "driveos-config.json");
    const secondRoot = path.join(root, "second-root"); fs.mkdirSync(secondRoot);
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    fs.writeFileSync(configPath, JSON.stringify({ ...config, scanRoots: [path.dirname(media), secondRoot] }));
    const beforeRequests = analysisRequests.length, beforeCompleted = completed.length;
    const result = await agent(home, ["scan-now"]);
    assert.equal(result.code, 0, result.output);
    assert.equal(completed.length, beforeCompleted + 4, "Both roots must finish both progressive passes.");
    assert.equal(analysisRequests.length, beforeRequests + 1);
    assert.equal(analysisRequests.at(-1)!.completedCount, beforeCompleted + 4);
    assert.equal(analysisRequests.at(-1)!.sessionId, completed.at(-1)!.sessionId);
    assert.match(result.output, /\[Analysis Queued\]/);
    assert.ok(result.output.indexOf("[Analysis Queued]") > result.output.indexOf("[Sync Cycle Complete]"));
    assertUnlocked(home);
    const scheduled = await agent(home, ["sync", "--once"]);
    assert.equal(scheduled.code, 0, scheduled.output);
    assert.equal(analysisRequests.length, beforeRequests + 1, "Background scheduling must not enable explicit analysis.");
    assert.doesNotMatch(scheduled.output, /\[Analysis Queued\]/);
  });

  for (const status of [500, 307, 429]) {
    await t.test(`analysis request HTTP ${status} is visible and unsuccessful after a completed scan`, async () => {
      const name = `analysis-request-${status}`, home = await initialize(name);
      if (status === 307) redirectEndpoint = "/api/requestScanAnalysis";
      else { failureEndpoint = "/api/requestScanAnalysis"; failureStatus = status; }
      let result;
      try { result = await agent(home, ["scan-now", "--full-hash"]); }
      finally { redirectEndpoint = undefined; failureEndpoint = undefined; }
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /\[Sync Cycle Complete\]/);
      assert.match(result.output, /\[Analysis Failed\]/);
      assert.doesNotMatch(result.output, /\[Analysis Queued\]/);
      assertMetadata(name); assertUnlocked(home);
      const retry = await agent(home, ["scan-now"]);
      assert.equal(retry.code, 0, retry.output); assert.match(retry.output, /\[Analysis Queued\]/);
    });
  }

  await t.test("missing explicit roots remain partial and never queue analysis on an incomplete cycle", async () => {
    const home = await initialize("missing-analysis-root"), configPath = path.join(home, "driveos-config.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    fs.writeFileSync(configPath, JSON.stringify({ ...config, scanRoots: [...config.scanRoots, path.join(root, "not-mounted")] }));
    const beforeRequests = analysisRequests.length;
    const result = await agent(home, ["scan-now"]);
    assert.equal(result.code, 1, result.output); assert.match(result.output, /\[Sync Cycle Partial\]/);
    assert.equal(analysisRequests.length, beforeRequests); assertUnlocked(home);
  });

  await t.test("completeScan redirect exits unsuccessfully without following or inventing scan completion, then releases its lock", async () => {
    const home = await initialize("complete-redirect");
    const targetCount = targets;
    redirectEndpoint = "/api/completeScan";
    let rejected;
    try { rejected = await agent(home, ["scan", "--path", path.dirname(media), "--full-hash"]); }
    finally { redirectEndpoint = undefined; }
    assert.equal(rejected.code, 1, rejected.output);
    assert.match(rejected.output, /redirect|HTTP.{0,10}307/i);
    assert.doesNotMatch(rejected.output, /\[Scan Complete\]/);
    assert.equal(targets, targetCount);
    assertUnlocked(home); assertMetadata("complete-redirect");
    const retry = await agent(home, ["scan", "--path", path.dirname(media)]);
    assert.equal(retry.code, 0, retry.output); assert.match(retry.output, /\[Scan Complete\]/); assertUnlocked(home);
  });

  await t.test("upload redirect cannot stamp an unacknowledged batch in the cache", async () => {
    const home = await initialize("upload-redirect"), targetCount = targets;
    redirectEndpoint = "/api/uploadBatch";
    let rejected;
    try { rejected = await agent(home, ["scan", "--path", path.dirname(media), "--full-hash"]); }
    finally { redirectEndpoint = undefined; }
    assert.equal(rejected.code, 1, rejected.output);
    assert.match(rejected.output, /redirect|HTTP.{0,10}307/i);
    assert.doesNotMatch(rejected.output, /\[Scan Complete\]/);
    assert.equal(targets, targetCount); assertUnlocked(home);
    assert.equal(catalogs.get("drive-machine-upload-redirect")!.size, 0);
    const cache = JSON.parse(fs.readFileSync(path.join(home, "driveos-hash-cache.json"), "utf8"));
    assert.ok(Object.values(cache).length > 0);
    for (const value of Object.values(cache) as any[]) { assert.equal(value.uploadedFp, undefined); assert.equal(value.catalogReceipt, undefined); }
    assert.ok(completed.some(scan => scan.driveId === "drive-machine-upload-redirect" && scan.status === "partial"));
    const retry = await agent(home, ["scan", "--path", path.dirname(media), "--full-hash"]);
    assert.equal(retry.code, 0, retry.output); assert.match(retry.output, /1 uploaded/); assertMetadata("upload-redirect"); assertUnlocked(home);
  });

  for (const status of [500, 307, 429]) {
    for (const command of commands) {
      await t.test(`${command.name} reports rejected HTTP ${status} uploads as partial and retries without losing metadata`, async () => {
        const name = `${command.name}-upload-${status}`, home = await initialize(name);
        seedLastSuccess(home);
        const targetCount = targets;
        if (status === 307) redirectEndpoint = "/api/uploadBatch";
        else { failureEndpoint = "/api/uploadBatch"; failureStatus = status; }
        let rejected;
        try { rejected = await agent(home, command.args); }
        finally { redirectEndpoint = undefined; failureEndpoint = undefined; }
        assert.equal(rejected.code, 1, rejected.output);
        assert.match(rejected.output, /\[Scan Partial\]/);
        assertNotOverallComplete(rejected.output);
        if (command.cycle) assert.match(rejected.output, /\[Sync Cycle Partial\]/);
        else assert.doesNotMatch(rejected.output, /\[Scan Complete\]/);
        assert.equal(targets, targetCount);
        assert.equal(catalogs.get(`drive-machine-${name}`)!.size, 0);
        assert.ok(completed.some(scan => scan.driveId === `drive-machine-${name}` && scan.status === "partial"));
        assertUnstamped(home); assertUnlocked(home);
        if (command.cycle) {
          const state = readState(home);
          assert.equal(state.lastSyncStatus, "partial");
          assertLastSuccess(home);
          if (status === 429) assert.equal(state.lastSyncErrors, 0, "A rate-limited scan is partial even without file errors.");
          else assert.ok(state.lastSyncErrors > 0);
        }
        const retry = await agent(home, command.args);
        assert.equal(retry.code, 0, retry.output);
        assert.doesNotMatch(retry.output, /\[(?:Scan|Sync Cycle) Partial\]/);
        assert.match(retry.output, command.cycle ? /\[Sync Cycle Complete\]/ : /\[Scan Complete\]/);
        assertMetadata(name); assertUnlocked(home);
        if (command.cycle) {
          const state = readState(home);
          assert.equal(state.lastSyncStatus, "completed");
          assert.equal(state.lastSyncErrors, 0);
          assert.notEqual(state.lastSyncCompletedAt, lastSuccess);
        }
      });
    }
  }

  for (const status of [500, 307, 429]) {
    await t.test(`a modern new file rejected with HTTP ${status} on an existing catalog is uploaded on normal retry`, async () => {
      const name = `existing-catalog-${status}`, home = await initialize(name);
      const baseline = await agent(home, ["scan", "--path", path.dirname(media), "--full-hash"]);
      assert.equal(baseline.code, 0, baseline.output); assertMetadata(name);
      const cachePath = path.join(home, "driveos-hash-cache.json");
      const originalKey = `${filename}-${fs.statSync(filename).size}`;
      const original = JSON.parse(fs.readFileSync(cachePath, "utf8"))[originalKey];
      assert.ok(original.uploadedFp); assert.ok(original.catalogReceipt);
      const added = path.join(media, "new-after-baseline.dat");
      fs.writeFileSync(added, Buffer.alloc(1024 * 1024, status % 255));
      fs.utimesSync(added, stable, stable);
      const addedHash = crypto.createHash("sha256").update(fs.readFileSync(added)).digest("hex");
      const addedKey = `${added}-${fs.statSync(added).size}`;
      try {
        if (status === 307) redirectEndpoint = "/api/uploadBatch";
        else { failureEndpoint = "/api/uploadBatch"; failureStatus = status; }
        let rejected;
        try { rejected = await agent(home, ["scan", "--path", path.dirname(media), "--full-hash"]); }
        finally { redirectEndpoint = undefined; failureEndpoint = undefined; }
        assert.equal(rejected.code, 1, rejected.output);
        assert.match(rejected.output, /\[Scan Partial\]/);
        const failedCache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        assert.equal(failedCache[addedKey].uploadedFp, undefined);
        assert.equal(failedCache[addedKey].catalogReceipt, undefined);
        assert.equal(failedCache[addedKey].observationInvalidated, true, "Modern pending metadata must not be mistaken for an agent-1.0 baseline.");
        assert.equal(failedCache[originalKey].uploadedFp, original.uploadedFp);
        assert.deepEqual(failedCache[originalKey].catalogReceipt, original.catalogReceipt);
        assert.equal(catalogs.get(`drive-machine-${name}`)!.size, 1);
        assertUnlocked(home);
        const retry = await agent(home, ["scan", "--path", path.dirname(media), "--full-hash"]);
        assert.equal(retry.code, 0, retry.output);
        assert.match(retry.output, /1 uploaded, 1 unchanged, 0 baselined/);
        const catalog = catalogs.get(`drive-machine-${name}`)!;
        assert.equal(catalog.size, 2);
        assert.equal(catalog.get(added).fullHash, addedHash);
        assert.equal(catalog.get(added).sizeBytes, 1024 * 1024);
        assert.equal(catalog.get(filename).fullHash, fullHash);
        const recovered = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        assert.ok(recovered[addedKey].uploadedFp);
        assert.ok(recovered[addedKey].catalogReceipt);
        assert.equal(recovered[originalKey].uploadedFp, original.uploadedFp);
        assert.deepEqual(recovered[originalKey].catalogReceipt, original.catalogReceipt);
        assertUnlocked(home);
      } finally {
        redirectEndpoint = undefined; failureEndpoint = undefined;
        fs.unlinkSync(added);
      }
    });
  }

  for (const command of commands) {
    await t.test(`${command.name} cannot report success when registration fails before a scan session opens`, async () => {
      const home = await initialize(`${command.name}-registration-failure`);
      seedLastSuccess(home);
      failureEndpoint = "/api/registerMachine"; failureStatus = 500;
      let rejected;
      try { rejected = await agent(home, command.args); }
      finally { failureEndpoint = undefined; }
      assert.equal(rejected.code, 1, rejected.output);
      assert.doesNotMatch(rejected.output, /\[(?:Scan|Sync Cycle) Complete\]/);
      assertUnlocked(home);
      if (command.cycle) {
        assert.match(rejected.output, /\[Sync Cycle Partial\]/);
        assert.equal(readState(home).lastSyncStatus, "partial");
        assert.ok(readState(home).lastSyncErrors > 0);
        assertLastSuccess(home);
      }
      const retry = await agent(home, command.args);
      assert.equal(retry.code, 0, retry.output); assertUnlocked(home);
    });
  }

  await t.test("a healthy later root cannot mask an earlier root's partial result", async () => {
    const name = "multiple-roots", home = await initialize(name), configPath = path.join(home, "driveos-config.json");
    const extra = path.join(root, "healthy-empty-root"); fs.mkdirSync(extra);
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")); config.scanRoots.push(extra);
    fs.writeFileSync(configPath, JSON.stringify(config)); seedLastSuccess(home);
    failureEndpoint = "/api/uploadBatch"; failureStatus = 500;
    let rejected;
    try { rejected = await agent(home, ["sync", "--once", "--full-hash"]); }
    finally { failureEndpoint = undefined; }
    assert.equal(rejected.code, 1, rejected.output);
    assert.match(rejected.output, /\[Scan Complete\]/, "The healthy root/pass really completed.");
    assert.match(rejected.output, /\[Sync Cycle Partial\]/); assertNotOverallComplete(rejected.output);
    assert.equal(completed.at(-1)?.status, "completed", "The final healthy root must not overwrite the aggregate partial result.");
    assert.equal(readState(home).lastSyncStatus, "partial");
    assertLastSuccess(home);
    assertUnstamped(home); assertUnlocked(home);
    const retry = await agent(home, ["sync", "--once", "--full-hash"]);
    assert.equal(retry.code, 0, retry.output); assert.match(retry.output, /\[Sync Cycle Complete\]/); assertUnlocked(home);
  });

  await t.test("paused, rootless and concurrently locked cycles remain harmless successful no-ops", async () => {
    const home = await initialize("no-ops"), configPath = path.join(home, "driveos-config.json");
    const config = fs.readFileSync(configPath, "utf8"); seedLastSuccess(home);
    await agent(home, ["pause"]);
    for (const args of [["scan-now"], ["sync", "--once"]]) {
      const result = await agent(home, args);
      assert.equal(result.code, 0, result.output); assert.doesNotMatch(result.output, /\[Sync Cycle (?:Complete|Partial)\]/);
    }
    await agent(home, ["resume"]);
    fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(config), scanRoots: [] }));
    for (const args of [["scan-now"], ["sync", "--once"]]) {
      const result = await agent(home, args);
      assert.equal(result.code, 0, result.output); assert.doesNotMatch(result.output, /\[Sync Cycle (?:Complete|Partial)\]/);
    }
    fs.writeFileSync(configPath, config);
    const lockPath = path.join(home, "driveos-scan.lock"), lock = createProcessLock(lockPath, { honorLegacyOwner: true });
    assert.equal(await lock.acquire(), true);
    try {
      for (const args of [["scan-now"], ["sync", "--once"]]) {
        const result = await agent(home, args);
        assert.equal(result.code, 0, result.output); assert.match(result.output, /already running/i);
        assert.doesNotMatch(result.output, /\[Sync Cycle (?:Complete|Partial)\]/);
        assert.equal(fs.existsSync(lockPath), true, "A skipped process must not release the active owner's lock.");
      }
    } finally { await lock.release(); }
    assertLastSuccess(home); assertUnlocked(home);
  });

  await t.test("a queued scan waits without a lease or failure while another real CLI owns the scanner, then retries successfully", async () => {
    const name = "busy-scan-job", home = await initialize(name);
    let entered!: () => void, release!: () => void;
    const uploadEntered = new Promise<void>(resolve => { entered = resolve; });
    const uploadReleased = new Promise<void>(resolve => { release = resolve; });
    heldUpload = { entered, released: uploadReleased };
    const beforeUpdates = jobUpdates.length, beforeReports = jobReports.length;
    const activeScan = agent(home, ["scan", "--path", path.dirname(media), "--full-hash"]);
    try {
      await Promise.race([uploadEntered, activeScan.then(result => { throw new Error(`Scan exited before holding the mutex: ${result.output}`); })]);
      const lockPath = path.join(home, "driveos-scan.lock");
      const owner = fs.readFileSync(lockPath, "utf8");
      assert.notEqual(JSON.parse(owner).pid, process.pid, "The scan lock belongs to the other CLI process.");
      for (const status of ["approved", "queued", "running"]) {
        queuedScanJob = { _id: `scan-job-waits-for-local-owner-${status}`, action: "scan", status, machineId: `machine-${name}`,
          ...(status === "running" ? { claimToken: "expired-synthetic-owner-token", leaseExpiresAt: Date.now() - 1 } : {}),
          result: { rootPath: path.dirname(media), analyzeAfterScan: true } };
        const unchanged = structuredClone(queuedScanJob);
        const deferred = await agent(home, ["run-jobs"]);
        assert.equal(deferred.code, 0, deferred.output);
        assert.match(deferred.output, /\[Scan Deferred\]/);
        assert.match(deferred.output, /remain queued for the next agent poll/);
        assert.doesNotMatch(deferred.output, /Queue is idle|\[Agent Execution Error\]/);
        assert.deepEqual(queuedScanJob, unchanged);
        assert.equal(jobUpdates.length, beforeUpdates, "Busy scans must defer before claiming or reporting the remote job.");
        assert.equal(jobReports.length, beforeReports);
        assert.equal(fs.readFileSync(lockPath, "utf8"), owner, "A deferred job cannot replace or release the current owner's mutex.");
        assert.deepEqual(fs.readdirSync(path.join(home, "jobs")).filter(file => file.endsWith(".lock")), []);
      }
      release();
      const ownerFinished = await activeScan;
      assert.equal(ownerFinished.code, 0, ownerFinished.output);
      assertUnlocked(home);
      const retry = await agent(home, ["run-jobs"]);
      assert.equal(retry.code, 0, retry.output);
      assert.equal(queuedScanJob.status, "completed");
      assert.equal(jobReports.length, beforeReports + 1);
      assert.equal(jobReports.at(-1).status, "completed");
      assert.deepEqual(jobUpdates.slice(beforeUpdates).map(update => update.status), ["running", "completed"]);
      assert.notEqual(queuedScanJob.claimToken, "expired-synthetic-owner-token");
      assertMetadata(name); assertUnlocked(home);
      assert.equal(crypto.createHash("sha256").update(fs.readFileSync(filename)).digest("hex"), fullHash);
    } finally {
      heldUpload = undefined; release();
      await activeScan;
      queuedScanJob = undefined;
    }
  });

  await t.test("independent job executors serialize different approved scan jobs on the same local mutex", async () => {
    const name = "two-scan-job-workers", home = await initialize(name);
    const configPath = path.join(home, "driveos-config.json");
    fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, "utf8")), fullHash: true }));
    const firstJob = { _id: "scan-job-worker-a", action: "scan", status: "approved", machineId: `machine-${name}`,
      result: { rootPath: path.dirname(media), analyzeAfterScan: true } };
    const secondJob = { ...firstJob, _id: "scan-job-worker-b" };
    let entered!: () => void, release!: () => void;
    const uploadEntered = new Promise<void>(resolve => { entered = resolve; });
    const uploadReleased = new Promise<void>(resolve => { release = resolve; });
    heldUpload = { entered, released: uploadReleased };
    queuedScanJob = firstJob;
    const beforeUpdates = jobUpdates.length;
    const firstWorker = agent(home, ["run-jobs"]);
    try {
      await Promise.race([uploadEntered, firstWorker.then(result => { throw new Error(`Worker exited before holding the mutex: ${result.output}`); })]);
      assert.equal(firstJob.status, "running");
      const owner = fs.readFileSync(path.join(home, "driveos-scan.lock"), "utf8");
      queuedScanJob = secondJob;
      const secondWorker = await agent(home, ["run-jobs"]);
      assert.equal(secondWorker.code, 0, secondWorker.output);
      assert.match(secondWorker.output, /\[Scan Deferred\]/);
      assert.equal(secondJob.status, "approved");
      assert.equal(jobUpdates.slice(beforeUpdates).some(update => update.jobId === secondJob._id), false);
      assert.equal(fs.readFileSync(path.join(home, "driveos-scan.lock"), "utf8"), owner);
      release();
      const firstFinished = await firstWorker;
      assert.equal(firstFinished.code, 0, firstFinished.output);
      assert.equal(firstJob.status, "completed");
      assert.equal(secondJob.status, "approved");
      const retried = await agent(home, ["run-jobs"]);
      assert.equal(retried.code, 0, retried.output);
      assert.equal(secondJob.status, "completed");
      assert.equal(jobUpdates.slice(beforeUpdates).filter(update => update.status === "failed").length, 0);
      for (const job of [firstJob, secondJob])
        assert.deepEqual(jobUpdates.slice(beforeUpdates).filter(update => update.jobId === job._id).map(update => update.status), ["running", "completed"]);
      const alreadyFinished = await agent(home, ["run-jobs"]);
      assert.equal(alreadyFinished.code, 0, alreadyFinished.output);
      assert.equal(jobUpdates.length, beforeUpdates + 4, "Finished jobs must not claim or execute again.");
      assertMetadata(name); assertUnlocked(home);
    } finally {
      heldUpload = undefined; release();
      await firstWorker;
      queuedScanJob = undefined;
    }
  });

  await t.test("rejected or unavailable scan-job claims release both mutexes without failing unclaimed work", async () => {
    const name = "scan-job-claim-retry", home = await initialize(name);
    queuedScanJob = { _id: "scan-job-claim-retry", action: "scan", status: "approved", machineId: `machine-${name}`,
      result: { rootPath: path.dirname(media), analyzeAfterScan: true } };
    const beforeReports = jobReports.length;
    try {
      rejectScanClaim = true;
      const rejected = await agent(home, ["run-jobs"]);
      assert.equal(rejected.code, 0, rejected.output);
      assert.match(rejected.output, /already claimed or completed/);
      assert.equal(queuedScanJob.status, "approved");
      assert.equal(jobReports.length, beforeReports);
      assertUnlocked(home);
      assert.deepEqual(fs.readdirSync(path.join(home, "jobs")).filter(file => file.endsWith(".lock")), []);
      rejectScanClaim = false;
      failureEndpoint = "/api/updateJobStatus"; failureStatus = 500;
      const unavailable = await agent(home, ["run-jobs"]);
      assert.equal(unavailable.code, 0, unavailable.output);
      assert.equal(queuedScanJob.status, "approved");
      assert.equal(jobReports.length, beforeReports);
      assertUnlocked(home);
      assert.deepEqual(fs.readdirSync(path.join(home, "jobs")).filter(file => file.endsWith(".lock")), []);
      failureEndpoint = undefined;
      const retry = await agent(home, ["run-jobs"]);
      assert.equal(retry.code, 0, retry.output);
      assert.equal(queuedScanJob.status, "completed");
      assert.equal(jobReports.length, beforeReports + 1);
      assertUnlocked(home);
    } finally {
      rejectScanClaim = false; failureEndpoint = undefined; queuedScanJob = undefined;
    }
  });

  await t.test("a resident scheduler stays alive after a partial first attempt without a sticky failure exit code", async () => {
    const home = await initialize("resident-partial"); seedLastSuccess(home);
    const observation = path.join(root, "observe-daemon-exit-code.cjs");
    // Observe the real process after its async cycle returns; do not alter its
    // timers, scheduler, exit code, or production behavior.
    fs.writeFileSync(observation, `const log=console.log;console.log=(...args)=>{log(...args);if(String(args[0]).startsWith('[Sync Cycle Partial]')){setTimeout(()=>log('[Observed Daemon Exit Code] '+(process.exitCode??0)),50).unref();}};`);
    failureEndpoint = "/api/uploadBatch"; failureStatus = 500;
    const child = spawn(process.execPath, ["--require", observation, entry, "sync", "--interval-minutes", "1"], {
      cwd: root, windowsHide: true, env: { ...process.env, DRIVEOS_AGENT_HOME: home, DRIVEOS_CONVEX_URL: baseUrl },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let output = "";
    child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal }));
    });
    try {
      const deadline = Date.now() + 5_000;
      while (!output.includes("[Observed Daemon Exit Code]") && Date.now() < deadline && child.exitCode === null && child.signalCode === null)
        await new Promise(resolve => setTimeout(resolve, 25));
      assert.match(output, /\[Sync Cycle Partial\]/);
      assert.match(output, /\[Scheduler Started\]/);
      assert.match(output, /\[Observed Daemon Exit Code\] 0/);
      assert.equal(child.exitCode, null, output); assert.equal(child.signalCode, null, output);
      assert.equal(readState(home).lastSyncStatus, "partial");
      assertLastSuccess(home);
      assertUnlocked(home);
    } finally {
      failureEndpoint = undefined;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const outcome = await closed;
      if (process.platform !== "win32") assert.equal(outcome.code, 0, output);
      children.delete(child);
    }
  });

  for (const status of [500, 429]) {
    await t.test(`a queued scan job reports HTTP ${status} upload failure as failed, including rate limits with zero file errors`, async () => {
      const name = `job-scan-${status}`, home = await initialize(name), configPath = path.join(home, "driveos-config.json");
      const config = JSON.parse(fs.readFileSync(configPath, "utf8")); config.fullHash = true;
      fs.writeFileSync(configPath, JSON.stringify(config));
      queuedScanJob = { _id: `scan-job-${status}`, action: "scan", status: "approved", machineId: `machine-${name}`,
        affectedFileIds: [], result: { rootPath: path.dirname(media) } };
      failureEndpoint = "/api/uploadBatch"; failureStatus = status;
      const beforeAnalysis = analysisRequests.length;
      try {
        const run = await agent(home, ["run-jobs"]);
        assert.equal(run.code, 0, run.output); // Queue execution succeeded; its individual scan job failed.
        assert.match(run.output, /\[Scan Partial\]/);
        assert.doesNotMatch(run.output, /\[Scan Complete\]/);
        assert.equal(queuedScanJob.status, "failed");
        const report = jobReports.at(-1);
        assert.equal(report.jobId, queuedScanJob._id);
        assert.equal(report.status, "failed");
        assert.equal(report.result.partial, true);
        if (status === 429) assert.equal(report.result.errorsCount, 0);
        else assert.ok(report.result.errorsCount > 0);
        // The job explains itself in Activity without copying backend error text.
        assert.equal(report.result.uploadStopped, true);
        assert.equal(report.result.uploadStopReason, status === 429 ? "rate_limited" : "upload_error");
        assert.equal(report.result.fileErrorsCount, 0);
        assert.match(report.result.error, status === 429
          ? /^Partial scan: the DriveOS backend rate limit stopped catalog uploads\. \d+ files? read, 0 uploaded\. Analysis was skipped\./
          : /^Partial scan: a catalog upload failed, so uploads stopped\. \d+ files? read, 0 uploaded\. Analysis was skipped\./);
        assert.doesNotMatch(report.result.error, /First error|Synthetic HTTP|token/i);
        assert.equal(Object.hasOwn(report.result, "firstFileError"), false);
        assert.equal(analysisRequests.length, beforeAnalysis, "A partial scan job must not request analysis.");
        assertUnstamped(home); assertUnlocked(home);
        assert.deepEqual(fs.readdirSync(path.join(home, "jobs")).filter(file => file.endsWith(".lock")), []);
        failureEndpoint = undefined;
        queuedScanJob = { ...queuedScanJob, _id: `scan-job-${status}-retry`, status: "approved", claimToken: undefined,
          result: { rootPath: path.dirname(media) } };
        const retry = await agent(home, ["run-jobs"]);
        assert.equal(retry.code, 0, retry.output);
        assert.equal(queuedScanJob.status, "completed");
        assert.equal(jobReports.at(-1).result.partial, false);
        assert.equal(Object.hasOwn(jobReports.at(-1).result, "error"), false, "A clean scan job reports no error.");
        assert.equal(jobReports.at(-1).result.uploadStopped, false);
        assert.equal(jobReports.at(-1).result.fileErrorsCount, 0);
        assertMetadata(name); assertUnlocked(home);
        assert.deepEqual(fs.readdirSync(path.join(home, "jobs")).filter(file => file.endsWith(".lock")), []);
      } finally { failureEndpoint = undefined; queuedScanJob = undefined; }
    });
  }

  const posixReadDenied = process.platform !== "win32" && process.getuid?.() !== 0;
  await t.test("a queued scan job names the first unreadable file in its partial scan error", {
    skip: posixReadDenied ? false : "Needs POSIX file permissions and a non-root user (root can read any file).",
  }, async () => {
    const name = "job-scan-unreadable", home = await initialize(name);
    const scanRoot = path.join(root, "unreadable-root");
    const readable = path.join(scanRoot, "readable.dat"), unreadable = path.join(scanRoot, "unreadable.dat");
    fs.mkdirSync(scanRoot);
    for (const file of [readable, unreadable]) { fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 66)); fs.utimesSync(file, stable, stable); }
    fs.chmodSync(unreadable, 0o000);
    const beforeAnalysis = analysisRequests.length;
    queuedScanJob = { _id: "scan-job-unreadable", action: "scan", status: "approved", machineId: `machine-${name}`,
      affectedFileIds: [], result: { rootPath: scanRoot } };
    try {
      const run = await agent(home, ["run-jobs"]);
      assert.equal(run.code, 0, run.output);
      assert.match(run.output, /\[Scan Error\]/);
      const report = jobReports.at(-1);
      assert.equal(report.jobId, "scan-job-unreadable"); assert.equal(report.status, "failed");
      assert.equal(report.result.partial, true);
      assert.equal(report.result.fileErrorsCount, 1); assert.equal(report.result.errorsCount, 1);
      assert.equal(report.result.uploadStopped, false);
      assert.equal(Object.hasOwn(report.result, "uploadStopReason"), false);
      assert.equal(Object.hasOwn(report.result, "firstFileError"), false);
      assert.match(report.result.error, /^Partial scan: 1 file could not be read\. 1 file read, 1 uploaded\. Analysis was skipped\./);
      const marker = " First error: ", first = report.result.error.slice(report.result.error.indexOf(marker) + marker.length);
      assert.ok(report.result.error.includes(marker), report.result.error);
      assert.match(first, /^EACCES/);
      assert.equal(first.split(unreadable).length - 1, 1, "The unreadable path appears exactly once.");
      assert.ok(first.length <= 300);
      assert.equal(analysisRequests.length, beforeAnalysis, "A partial scan job must not request analysis.");
    } finally {
      queuedScanJob = undefined;
      fs.chmodSync(unreadable, 0o644);
    }
  });

  await t.test("connect redirect exits without following or saving replacement credentials", async () => {
    const home = await initialize("connect-before"), targetCount = targets;
    const config = path.join(home, "driveos-config.json"), before = fs.readFileSync(config, "utf8");
    redirectEndpoint = "/api/registerMachine";
    let rejected;
    try { rejected = await agent(home, ["connect", "--token", token, "--machine", "connect-after", "--owner", "replacement@driveos.test", "--convex", baseUrl]); }
    finally { redirectEndpoint = undefined; }
    assert.equal(rejected.code, 1, rejected.output);
    assert.match(rejected.output, /redirect|HTTP.{0,10}307/i);
    assert.equal(targets, targetCount);
    assert.equal(fs.readFileSync(config, "utf8"), before);
    const connected = await agent(home, ["connect", "--token", token, "--machine", "connect-after", "--owner", "replacement@driveos.test", "--convex", baseUrl]);
    assert.equal(connected.code, 0, connected.output);
    assert.match(connected.output, /\[Connect\] Connected/);
    const saved = JSON.parse(fs.readFileSync(config, "utf8"));
    assert.equal(saved.machineName, "connect-after");
    assert.deepEqual(saved.scanRoots, JSON.parse(before).scanRoots);
    assert.equal(saved.quarantineRoot, JSON.parse(before).quarantineRoot);
  });

  await t.test("connect handles 401, 503 and success without waiting for unused unfinished bodies", async () => {
    const home = await initialize("connect-body"), config = path.join(home, "driveos-config.json");
    const before = fs.readFileSync(config, "utf8");
    for (const status of [401, 503, 200]) {
      connectReplyStatus = status;
      let outcome;
      try { outcome = await agent(home, ["connect", "--token", token, "--machine", `connect-status-${status}`, "--owner", "updated@driveos.test", "--convex", baseUrl]); }
      finally { connectReplyStatus = undefined; }
      if (status !== 200) {
        assert.equal(outcome.code, 1, outcome.output);
        assert.match(outcome.output, new RegExp(String(status)));
        assert.equal(fs.readFileSync(config, "utf8"), before);
      } else {
        assert.equal(outcome.code, 0, outcome.output);
        assert.match(outcome.output, /\[Connect\] Connected/);
        assert.equal(JSON.parse(fs.readFileSync(config, "utf8")).machineName, "connect-status-200");
      }
    }
  });
  assert.deepEqual(failures, []);
});
