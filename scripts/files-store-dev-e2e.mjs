#!/usr/bin/env node
// Dev-only driver for the PR A Turso run on nautical-giraffe-891 (RUNBOOK.md).
//
//   node scripts/files-store-dev-e2e.mjs seed            sign up 3 synthetic workspaces and scan synthetic media with the built agent
//   node scripts/files-store-dev-e2e.mjs seed-direct     add soft-deleted, legacy, fractional, metadata, conflict and cloud rows
//   node scripts/files-store-dev-e2e.mjs rescan          edit fixture files and rescan workspace A (and B) with the built agent
//   node scripts/files-store-dev-e2e.mjs turso-count     rows in each workspace database (counts only)
//   node scripts/files-store-dev-e2e.mjs legacy-upload   one upload without the mirror header (an old agent)
//   node scripts/files-store-dev-e2e.mjs resolve-conflict
//   node scripts/files-store-dev-e2e.mjs isolation       A's token on A's and B's databases (statuses only)
//   node scripts/files-store-dev-e2e.mjs ttl             token lifetime (exp - iat) only
//   node scripts/files-store-dev-e2e.mjs revoke          revoke A's machine; old Turso token and machine token must get 401
//   node scripts/files-store-dev-e2e.mjs measure         rows written per 1,000 files on the measurement workspace
//   node scripts/files-store-dev-e2e.mjs measure-schema  PR B: rows written per step, 0001 (rowid) vs 0002 (WITHOUT ROWID) schema
//   node scripts/files-store-dev-e2e.mjs turso-e2e       PR B: switch B -> agent scan -> SQL analysis -> Duplicate Center ->
//                                                        quarantine + restore -> reverse -> dual (needs FILES_BACKEND=turso
//                                                        and FILES_STORE_TOKEN_KEY on dev, set by the owner)
//   node scripts/files-store-dev-e2e.mjs purge-pair      PR C: while B is dual, add a fresh duplicate pair to B's fixture,
//                                                        scan it and check Duplicate Center groups it (turso-purge-e2e does
//                                                        this first; on its own it checks the fixture without switching)
//   node scripts/files-store-dev-e2e.mjs turso-purge-e2e PR C: fresh pre-switch pair -> switch B -> scan + analysis ->
//                                                        quarantine a copy of that pair -> snapshots -> purge --dry-run,
//                                                        purge -> same snapshots, rescan -> A and M untouched -> reverse
//                                                        (item remapped) -> backfill + verify (also needs
//                                                        FILES_STORE_PURGE_MIN_DAYS=0 on dev; remove it after). Each run
//                                                        leaves one copy of its own pair quarantined, so runs repeat.
//
// Hard allowlist: the dev deployment's .convex.cloud/.convex.site URLs only.
// State (synthetic logins and machine tokens) lives in the OS temp directory,
// never in the repository. Output carries emails, ids, counts and statuses only.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import { resolveDeployment } from "./files-store-run.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV = "nautical-giraffe-891";
const stateDir = path.join(os.tmpdir(), "driveos-turso-dev-e2e");
const stateFile = path.join(stateDir, "state.json");
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

function devUrls() {
  const deployment = resolveDeployment();
  if (!deployment.allowed || deployment.kind !== "cloud") throw new Error(`Refusing deployment ${deployment.label}; this driver runs only on dev:${DEV}.`);
  const cloud = process.env.DRIVEOS_DEV_CLOUD_URL || `https://${DEV}.convex.cloud`;
  const site = cloud.replace(".convex.cloud", ".convex.site");
  for (const url of [cloud, site]) {
    const host = new URL(url).hostname;
    if (!(host.startsWith(`${DEV}.`) && (host.endsWith(".convex.cloud") || host.endsWith(".convex.site"))))
      throw new Error("Refusing a non-dev URL.");
  }
  return { cloud, site };
}

const loadState = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
const saveState = state => { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function convexRun(fn, args = {}) {
  const result = spawnSync(process.execPath, [path.join(root, "node_modules/convex/bin/main.js"), "run", fn, JSON.stringify(args)],
    { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`convex run ${fn} failed: ${(result.stderr || "").trim().split(/\r?\n/).slice(-2).join(" ")}`);
  return result.stdout.trim() ? JSON.parse(result.stdout) : null;
}

async function login(urls, workspace) {
  const client = new ConvexHttpClient(urls.cloud, { logger: false });
  const auth = await client.action(anyApi.auth.signIn, { provider: "password", params: { flow: "signIn", email: workspace.email, password: workspace.password } });
  client.setAuth(auth.tokens.token);
  return client;
}

function agent(workspace, args, urls) {
  const result = spawnSync(process.execPath, [path.join(root, "apps/agent/dist/index.js"), ...args], {
    cwd: stateDir, env: { ...process.env, DRIVEOS_AGENT_HOME: workspace.agentHome, DRIVEOS_CONVEX_URL: urls.site }, encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024,
  });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  if (JWT_PATTERN.test(output)) throw new Error("A JWT-shaped string appeared in agent output.");
  if (result.status !== 0) throw new Error(`agent ${args[0]} exited ${result.status}`);
  return output;
}

function assertNoTokenOnDisk(workspace) {
  const files = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(item => item.isDirectory() ? files(path.join(dir, item.name)) : [path.join(dir, item.name)]);
  for (const file of files(workspace.agentHome)) if (JWT_PATTERN.test(fs.readFileSync(file, "utf8"))) throw new Error(`JWT-shaped string found in ${path.basename(file)}`);
  return "no JWT-shaped strings in agent home files or output";
}

function writeMedia(dir, files) {
  for (const [relative, seed, size] of files) {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const content = crypto.createHash("sha256").update(String(seed)).digest();
    fs.writeFileSync(file, Buffer.concat(Array.from({ length: Math.ceil(size / 32) }, () => content)).subarray(0, size));
    const stable = new Date(Date.now() - 180_000); fs.utimesSync(file, stable, stable);
  }
}
const MB = 1024 * 1024;

async function apiPost(urls, token, endpoint, payload, headers = {}) {
  const response = await fetch(`${urls.site}/api/${endpoint}`, { method: "POST", redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload) });
  let body = null;
  try { body = await response.json(); } catch { /* not JSON */ }
  return { status: response.status, body };
}
async function tursoSelect(url, token, sql = "SELECT 1 AS ok") {
  const response = await fetch(`${url}/v2/pipeline`, { method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requests: [{ type: "execute", stmt: { sql, args: [] } }, { type: "close" }] }) });
  let body = null;
  try { body = await response.json(); } catch { /* not JSON */ }
  return { status: response.status, body };
}
async function credentialsFor(urls, workspace) {
  const result = await apiPost(urls, workspace.machineToken, "filesStoreCredentials", {});
  return { status: result.status, mode: result.body?.mode, reason: result.body?.reason, database: result.body?.database };
}

const commands = {
  async seed(urls) {
    const fixture = fs.mkdtempSync(path.join(stateDir, "fixture-"));
    const stamp = Date.now();
    const plans = {
      A: [["clips/a-001.mov", "a1", MB + 11], ["clips/a-002.mov", "a2", MB + 12], ["dupes/a-dup-1.mov", "adup", MB + 13], ["dupes/copy/a-dup-1.mov", "adup", MB + 13],
        ["renders/a-render.mov", "ar", 2 * MB], ["renders/a-render-copy.mov", "ar", 2 * MB], ["audio/a-wav.wav", "aw", MB + 99]],
      B: [["b-001.mov", "b1", MB + 21], ["b-002.mov", "b2", MB + 22], ["dupes/b-dup.mov", "bdup", MB + 23], ["dupes/again/b-dup.mov", "bdup", MB + 23]],
      M: [["m-001.mov", "m1", MB + 31], ["m-002.mov", "m2", MB + 32], ["m-003.mov", "m3", MB + 33]],
    };
    const state = { createdAt: stamp, fixture, workspaces: {} };
    for (const [label, files] of Object.entries(plans)) {
      const email = `turso-pra-${label.toLowerCase()}-${stamp}@driveos.test`;
      const password = `${crypto.randomBytes(18).toString("base64url")}!Aa1`;
      const client = new ConvexHttpClient(urls.cloud, { logger: false });
      const auth = await client.action(anyApi.auth.signIn, { provider: "password", params: { flow: "signUp", email, password, name: `Turso PR A ${label}`,
        orgName: `DriveOS Synthetic Turso ${label}` } });
      client.setAuth(auth.tokens.token);
      const context = await client.query(anyApi.tenants.currentContext, {});
      const machine = await client.mutation(anyApi.agentAuth.issueMachineToken, { machineName: `turso-pra-${label.toLowerCase()}-${stamp}` });
      const media = path.join(fixture, `driveos-synthetic-${label}`);
      writeMedia(media, files);
      const workspace = { label, email, password, tenantId: String(context.tenantId ?? context.tenant?._id ?? context.tenant?.id ?? ""), machineId: machine.machineId,
        machineName: machine.machineName, machineToken: machine.token, agentHome: path.join(fixture, `home-${label}`), media };
      agent(workspace, ["init", "--machine", machine.machineName, "--owner", email, "--convex", urls.site, "--auth-token", machine.token, "--roots", media,
        "--central-quarantine", "--quarantine", path.join(fixture, `quarantine-${label}`)], urls);
      const scan = agent(workspace, ["scan", "--path", media, "--full-hash"], urls);
      const drives = await client.query(anyApi.drives.list, {});
      workspace.driveId = String(drives.find(d => d.mountPath && path.resolve(d.mountPath) === path.resolve(media))?._id ?? drives[0]?._id ?? "");
      if (!workspace.tenantId) workspace.tenantId = String(drives[0]?.tenantId ?? "");
      state.workspaces[label] = workspace;
      const summary = (/\[Scan (?:Complete|Partial)\][^\n]*?(\d+) file\(s\) seen \((\d+) uploaded/.exec(scan) ?? []).slice(1);
      console.log(`${label}: ${email} tenant=${workspace.tenantId} machine=${workspace.machineId} drive=${workspace.driveId} seen=${summary[0] ?? "?"} uploaded=${summary[1] ?? "?"}`);
    }
    saveState(state);
    console.log(`State saved outside the repository (${path.basename(stateDir)}).`);
  },
  async "seed-direct"() {
    const { workspaces: { A } } = loadState();
    console.log(JSON.stringify(convexRun("filesStoreDevSeed:seed", { tenantId: A.tenantId, driveId: A.driveId })));
  },
  async "resolve-conflict"() {
    const { workspaces: { A } } = loadState();
    console.log(JSON.stringify(convexRun("filesStoreDevSeed:resolveConflict", { tenantId: A.tenantId, driveId: A.driveId })));
  },
  async rescan(urls) {
    const state = loadState();
    const A = state.workspaces.A;
    fs.appendFileSync(path.join(A.media, "clips/a-001.mov"), Buffer.from(`edit-${Date.now()}`));
    writeMedia(A.media, [[`clips/a-new-${Date.now()}.mov`, `new${Date.now()}`, MB + 77]]);
    const removed = path.join(A.media, "audio/a-wav.wav");
    if (fs.existsSync(removed)) fs.rmSync(removed);
    for (const label of ["A", "B"]) {
      const workspace = state.workspaces[label];
      const output = agent(workspace, ["scan", "--path", workspace.media, "--full-hash"], urls);
      const failed = /\[Files Mirror\] Turso write stopped \((\w+)\)/.exec(output)?.[1];
      console.log(`${label}: rescan done; mirror ${failed ? `stopped (${failed})` : "no failure reported"}; ${assertNoTokenOnDisk(workspace)}`);
    }
  },
  async "turso-count"(urls) {
    const { workspaces } = loadState();
    for (const workspace of Object.values(workspaces)) {
      const credentials = await credentialsFor(urls, workspace);
      if (credentials.mode !== "dual") { console.log(`${workspace.label}: mode=${credentials.mode} reason=${credentials.reason ?? "-"} status=${credentials.status}`); continue; }
      const result = await tursoSelect(credentials.database.url, credentials.database.token,
        "SELECT (SELECT COUNT(*) FROM files) AS files, (SELECT COUNT(*) FROM files WHERE deleted_at IS NULL) AS active, (SELECT COUNT(*) FROM cloud_files) AS cloud");
      const row = result.body?.results?.[0]?.response?.result?.rows?.[0];
      console.log(`${workspace.label}: http=${result.status} files=${row?.[0]?.value ?? "?"} active=${row?.[1]?.value ?? "?"} cloud=${row?.[2]?.value ?? "?"}`);
    }
  },
  async "legacy-upload"(urls) {
    const { workspaces: { A } } = loadState();
    const file = { path: path.join(A.media, "driveos-synthetic-legacy-agent.mov").replace(/\\/g, "/"), name: "driveos-synthetic-legacy-agent.mov", extension: "mov",
      sizeBytes: 2 * MB, createdAtFile: Date.now() - 60_000, modifiedAtFile: Date.now() - 60_000, quickHash: `legacy-${Date.now()}`, classification: "RAW",
      riskLevel: "red", isGenerated: false, isRaw: true, isFinal: false, isProjectFile: false };
    const result = await apiPost(urls, A.machineToken, "uploadBatch", { scanSessionId: "legacy-simulation", machineId: A.machineId, driveId: A.driveId, files: [file] });
    console.log(`uploadBatch without header: http=${result.status} newFiles=${result.body?.newFiles ?? "?"} mirrorKey=${result.body && "mirror" in result.body}`);
    const status = convexRun("filesStore:status");
    const row = status.databases.find(db => db.tenantId === A.tenantId);
    console.log(`A registry: mirrorDirtySince=${row?.mirrorDirtySince ? "set" : "unset"} reason=${row?.mirrorDirtyReason ?? "-"} needsBackfill=${row?.needsBackfill}`);
  },
  async isolation(urls) {
    const { workspaces: { A, B } } = loadState();
    const a = await credentialsFor(urls, A), b = await credentialsFor(urls, B);
    if (a.mode !== "dual" || b.mode !== "dual") throw new Error(`Both workspaces need dual credentials (A=${a.mode}/${a.reason}, B=${b.mode}/${b.reason}).`);
    const own = await tursoSelect(a.database.url, a.database.token);
    const foreign = await tursoSelect(b.database.url, a.database.token);
    console.log(`A token on A database: HTTP ${own.status}`);
    console.log(`A token on B database: HTTP ${foreign.status}`);
  },
  async ttl(urls) {
    const { workspaces: { B } } = loadState();
    const credentials = await credentialsFor(urls, B);
    if (credentials.mode !== "dual") throw new Error(`B is on ${credentials.mode} (${credentials.reason}).`);
    const payload = JSON.parse(Buffer.from(credentials.database.token.split(".")[1], "base64url").toString("utf8"));
    console.log(`token exp - iat = ${payload.exp - payload.iat} seconds; expiresAt - now = ${Math.round((credentials.database.expiresAt - Date.now()) / 1000)} seconds`);
  },
  async revoke(urls) {
    const state = loadState();
    const A = state.workspaces.A;
    const before = await credentialsFor(urls, A);
    if (before.mode !== "dual") throw new Error(`A is on ${before.mode} (${before.reason}).`);
    console.log(`old token before revoke: HTTP ${(await tursoSelect(before.database.url, before.database.token)).status}`);
    const client = await login(urls, A);
    await client.mutation(anyApi.agentAuth.revokeMachineToken, { machineId: A.machineId });
    const started = Date.now();
    let status = 0;
    while (Date.now() - started < 120_000) {
      status = (await tursoSelect(before.database.url, before.database.token)).status;
      if (status === 401 || status === 403) break;
      await sleep(5000);
    }
    console.log(`old Turso token after revoke: HTTP ${status} after ${Math.round((Date.now() - started) / 1000)}s`);
    console.log(`credentials route with the revoked machine token: HTTP ${(await apiPost(urls, A.machineToken, "filesStoreCredentials", {})).status}`);
    // Re-issue so QA can keep using workspace A.
    const machine = await client.mutation(anyApi.agentAuth.issueMachineToken, { machineName: A.machineName });
    A.machineToken = machine.token; A.machineId = machine.machineId;
    agent(A, ["init", "--machine", machine.machineName, "--owner", A.email, "--convex", urls.site, "--auth-token", machine.token, "--roots", A.media,
      "--central-quarantine", "--quarantine", path.join(state.fixture, "quarantine-A")], urls);
    saveState(state);
    console.log("A re-issued a machine token for later QA steps.");
  },
  async measure() {
    const { workspaces: { M } } = loadState();
    const usage = () => convexRun("filesStoreJobs:measureWrites", { tenantId: M.tenantId, scenario: "usage" }).usage;
    const results = [];
    convexRun("filesStoreJobs:measureWrites", { tenantId: M.tenantId, scenario: "cleanup" });
    for (const scenario of ["insert", "reupsert", "update", "delete"]) {
      const result = convexRun("filesStoreJobs:measureWrites", { tenantId: M.tenantId, scenario, rows: 1000 });
      const started = Date.now();
      let after = usage(), settled = false, last = after.rowsWritten;
      while (Date.now() - started < 10 * 60_000) {
        await sleep(30_000);
        after = usage();
        if (after.rowsWritten > result.usageBefore.rowsWritten && after.rowsWritten === last) { settled = true; break; }
        last = after.rowsWritten;
      }
      results.push({ scenario, rows: result.rows, affected: result.affected, pipelineRowsWritten: result.pipelineRowsWritten,
        usageDelta: after.rowsWritten - result.usageBefore.rowsWritten, settled, seconds: Math.round((Date.now() - started) / 1000) });
      console.log(JSON.stringify(results[results.length - 1]));
    }
    convexRun("filesStoreJobs:measureWrites", { tenantId: M.tenantId, scenario: "cleanup" });
    const insert = results.find(r => r.scenario === "insert");
    const perThousand = insert.settled ? insert.usageDelta : insert.pipelineRowsWritten;
    console.log(`rows written per 1,000 inserted files: ${perThousand} (${insert.settled ? "Turso usage API" : "pipeline rows_written; usage did not settle"})`);
    console.log(`index writes ${perThousand >= 3000 ? "DO" : "do NOT"} count; 810,330 files -> about ${Math.round(810_330 * perThousand / 1000).toLocaleString("en-US")} rows written`);
  },
};

// ---- PR B ---------------------------------------------------------------------

const prB = {
  async "measure-schema"() {
    const { workspaces: { M } } = loadState();
    const result = convexRun("filesStoreJobs:measureWrites", { tenantId: M.tenantId, scenario: "schema-compare", rows: 1000 });
    const rows = ["insert", "resaveUnchanged", "hashChange", "softDelete"].map(step => ({ step,
      v1: result.measure_v1[step].rowsWritten, v1PerRow: result.measure_v1[step].perRow, v2: result.measure_v2[step].rowsWritten, v2PerRow: result.measure_v2[step].perRow }));
    console.table(rows);
    console.log(`indexes: v1=${result.measure_v1.indexes} v2=${result.measure_v2.indexes}; rows=${result.rows}`);
    const perFile = result.measure_v2.insert.perRow;
    console.log(`810,330 files at ${perFile} rows written per new file -> about ${Math.round(810_330 * perFile).toLocaleString("en-US")} (v1: ${Math.round(810_330 * result.measure_v1.insert.perRow).toLocaleString("en-US")})`);
  },
  async "turso-e2e"(urls) {
    const state = loadState();
    const B = state.workspaces.B;
    const step = (label, value) => console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
    const status = convexRun("filesStore:status");
    if (status.backend?.requested !== "turso" || status.tokenKey !== "ok") throw new Error("Dev needs FILES_BACKEND=turso and FILES_STORE_TOKEN_KEY (owner) before this run.");
    const identity = convexRun("filesStore:deploymentIdentity");
    step("backfill", convexRun("filesStore:startBackfill", { dryRun: false, tenants: [B.tenantId] }).runId);
    await sleep(60_000);
    const verify = convexRun("filesStore:startVerify", { tenants: [B.tenantId] }).runId;
    for (let i = 0; i < 30; i++) { await sleep(10_000); if (convexRun("filesStore:runStatus", { runId: verify })?.status !== "running") break; }
    step("verify", convexRun("filesStore:runStatus", { runId: verify })?.report?.verdict);
    const cutover = convexRun("filesStore:cutover", { tenantId: B.tenantId, confirm: `${identity.name}:${B.tenantId}`, by: "dev-e2e" });
    step("cutover", cutover.ok ? "ok" : cutover.failures);
    if (!cutover.ok) return;
    step("credentials (agent gets no token)", await credentialsFor(urls, B));
    writeMedia(B.media, [[`dupes/turso-${Date.now()}.mov`, "bdup", MB + 23]]);
    const scan = agent(B, ["scan", "--path", B.media, "--full-hash"], urls);
    step("agent scan", (/\[Scan (?:Complete|Partial)\][^\r\n]*/.exec(scan) ?? ["?"])[0]);
    const client = await login(urls, B);
    await client.mutation(anyApi.scans.requestAnalysis, {}).catch(error => step("requestAnalysis", String(error.message).slice(0, 120)));
    for (let i = 0; i < 30; i++) { await sleep(10_000); const a = await client.query(anyApi.scans.analysisStatus, {}); if (!["queued", "running"].includes(a.status)) { step("analysis", a.status); break; } }
    const groups = await client.query(anyApi.duplicates.list, {});
    step("Duplicate Center", groups.map(g => ({ type: g.type, copies: g.fileCount, locations: g.locations.length })));
    const group = groups.find(g => g.type === "exact" && g.locations.some(l => l.role === "quarantine"));
    if (group) {
      const target = group.locations.find(l => l.role === "quarantine");
      step("queue quarantine (action)", await client.action(anyApi.cleanupActions.queueQuarantine, { fileIds: [target.fileId], clusterId: group._id }));
      agent(B, ["run-jobs"], urls);
      // Restore the copy this run quarantined, never an older item left by
      // another run (turso-purge-e2e keeps one of its own on purpose).
      const items = await client.query(anyApi.cleanup.listQuarantine, {});
      const item = items.find(row => row.fileId === target.fileId);
      step("quarantined", { item: item ? String(item._id) : null, total: items.length });
      if (item) {
        await client.mutation(anyApi.cleanup.requestRestore, { quarantineId: item._id });
        agent(B, ["run-jobs"], urls);
        step("restored", !(await client.query(anyApi.cleanup.listQuarantine, {})).some(row => String(row._id) === String(item._id)));
      }
    }
    const reverse = convexRun("filesStore:startReverse", { tenantId: B.tenantId, confirm: `${identity.name}:${B.tenantId}`, dryRun: false });
    step("reverse", reverse.ok ? `run ${reverse.runId}, waiting for the grace period` : reverse.failures);
    if (!reverse.ok) return;
    for (let i = 0; i < 60; i++) { await sleep(10_000); if (convexRun("filesStore:runStatus", { runId: reverse.runId })?.status !== "running") break; }
    const done = convexRun("filesStore:runStatus", { runId: reverse.runId });
    step("reverse result", { status: done?.status, totals: done?.totals, report: done?.report });
    step("mode after reverse", convexRun("filesStore:status").databases.find(db => db.tenantId === B.tenantId)?.primary ?? "dual");
  },
};
Object.assign(commands, prB);

// ---- PR C ---------------------------------------------------------------------

const isTursoId = id => /^t[a-z2-7]{31}$/.test(String(id));
const scanCounts = output => {
  const match = /\[Scan (?:Complete|Partial)\][^\n]*?(\d+) file\(s\) seen \((\d+) uploaded/.exec(output) ?? [];
  return { seen: match[1] ?? "?", uploaded: match[2] ?? "?" };
};
async function waitRun(runId, minutes = 15) {
  for (let i = 0; i < minutes * 6; i++) {
    const run = convexRun("filesStore:runStatus", { runId });
    if (run?.status !== "running") return run;
    await sleep(10_000);
  }
  throw new Error(`Run ${runId} is still running after ${minutes} minutes.`);
}
const analysisDone = analysis => analysis?.status === "completed" && analysis.catalogCurrent === true;
// Waits for an analysis that covers the current catalog. An explicit scan
// queues one behind the tenant cooldown, so a refused manual request ("queued
// or running", "run recently") is expected; a stale state asks again each minute.
async function waitAnalysis(client, minutes = 15) {
  let analysis = null, askedAt = 0;
  for (let i = 0; i < minutes * 6; i++) {
    analysis = await client.query(anyApi.scans.analysisStatus, {});
    if (analysisDone(analysis) || analysis.status === "failed") return analysis;
    if (!["queued", "running"].includes(analysis.status) && Date.now() - askedAt >= 60_000) {
      askedAt = Date.now();
      await client.mutation(anyApi.scans.requestAnalysis, {}).catch(() => { /* the next status read reports it */ });
    }
    await sleep(10_000);
  }
  return analysis;
}
const analysisLabel = analysis => analysisDone(analysis) ? "completed" : { status: analysis?.status ?? null, error: analysis?.error ?? null };

// Every purge run leaves one copy of its pair quarantined (step 9 checks the
// reverse remaps it), so a fixed fixture pair runs out. Each run adds its own
// pair while B is still dual, so both copies get Convex ids (copies that
// existed before the switch), and stops here, before any switch, unless
// Duplicate Center groups them with a copy to quarantine.
async function preparePurgePair(urls, B, step) {
  if (convexRun("filesStore:status").databases.find(db => db.tenantId === B.tenantId)?.primary === "turso")
    throw new Error("B is on Turso. A pre-switch pair needs B in dual: reverse B (RUNBOOK section 14) and run again.");
  const tag = `purge-${Date.now()}`;
  writeMedia(B.media, [[`dupes/${tag}/b-dup.mov`, tag, MB + 23], [`dupes/${tag}/again/b-dup.mov`, tag, MB + 23]]);
  step("1 fresh pair scan (B dual)", scanCounts(agent(B, ["scan", "--path", B.media, "--full-hash"], urls)));
  const client = await login(urls, B);
  const analysis = await waitAnalysis(client);
  step("1 fresh pair analysis", analysisLabel(analysis));
  if (!analysisDone(analysis)) throw new Error("The fresh pair's analysis did not finish. B was not switched.");
  const inPair = location => String(location.path ?? "").replace(/\\/g, "/").includes(`/dupes/${tag}/`);
  const group = (await client.query(anyApi.duplicates.list, {}))
    .find(g => g.type === "exact" && g.locations.some(l => inPair(l) && l.role === "quarantine"));
  const fileIds = (group?.locations ?? []).filter(inPair).map(l => String(l.fileId));
  step("1 fresh pair group", group ? { copies: group.fileCount, pairCopies: fileIds.length, preSwitchIds: !fileIds.some(isTursoId) } : "none");
  if (!group || fileIds.some(isTursoId))
    throw new Error("Duplicate Center has no group with a pre-switch copy of the fresh pair to quarantine. B was not switched.");
  return new Set(fileIds);
}

const prC = {
  async "purge-pair"(urls) {
    const { workspaces: { B } } = loadState();
    await preparePurgePair(urls, B, (label, value) => console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`));
  },
  async "turso-purge-e2e"(urls) {
    const { workspaces: { A, B, M } } = loadState();
    const step = (label, value) => console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
    const status = convexRun("filesStore:status");
    if (status.backend?.requested !== "turso" || status.tokenKey !== "ok") throw new Error("Dev needs FILES_BACKEND=turso and FILES_STORE_TOKEN_KEY before this run.");
    const identity = convexRun("filesStore:deploymentIdentity");
    const confirm = `${identity.name}:${B.tenantId}`;
    const outboxEmpty = async () => {
      for (let i = 0; i < 36; i++) {
        const entry = convexRun("filesStore:status").outbox.find(row => row.tenantId === B.tenantId);
        if (!entry || entry.pending === 0) return true;
        await sleep(5000);
      }
      return false;
    };
    // Convex row counts of the other two workspaces (a backfill dry run reads Convex only).
    const otherCounts = async () => {
      const run = await waitRun(convexRun("filesStore:startBackfill", { dryRun: true, tenants: [A.tenantId, M.tenantId] }).runId);
      return Object.fromEntries(Object.entries(run?.report?.tenants ?? {}).map(([id, t]) => [id, { rows: t.rows, active: t.active, cloudFiles: t.cloudFiles }]));
    };

    // 1. A fresh pre-switch duplicate pair, then backfill, verify (PASS), switch B to Turso.
    let pairIds = null;
    if (status.databases.find(db => db.tenantId === B.tenantId)?.primary !== "turso") {
      pairIds = await preparePurgePair(urls, B, step);
      const backfill = await waitRun(convexRun("filesStore:startBackfill", { dryRun: false, tenants: [B.tenantId] }).runId);
      step("1 backfill", backfill?.status);
      const verify = await waitRun(convexRun("filesStore:startVerify", { tenants: [B.tenantId] }).runId);
      step("1 verify", verify?.report?.verdict);
      if (verify?.report?.verdict !== "PASS") return;
      const cutover = convexRun("filesStore:cutover", { tenantId: B.tenantId, confirm, by: "dev-e2e-purge" });
      step("1 cutover", cutover.ok ? "ok" : cutover.failures);
      if (!cutover.ok) return;
    } else step("1 cutover", "B is already on Turso");
    // The purge (check 7) needs a recorded token reset that started after the
    // switch. The switch schedules one; a workspace switched before resets
    // were recorded gets one by hand.
    const resetAfterSwitch = () => {
      const db = convexRun("filesStore:status").databases.find(row => row.tenantId === B.tenantId);
      return { ok: typeof db?.cutoverAt === "number" && (db?.lastRotationSuccess?.startedAt ?? -1) >= db.cutoverAt, last: db?.lastRotation ?? null };
    };
    let reset = resetAfterSwitch();
    for (let i = 0; i < 12 && !reset.ok; i++) { await sleep(5000); reset = resetAfterSwitch(); }
    if (!reset.ok) step("1 manual token reset", convexRun("filesStoreActions:rotateTenantCredentials", { tenantId: B.tenantId }).status);
    reset = resetAfterSwitch();
    step("1 token reset after the switch", reset.ok ? "yes" : { last: reset.last });
    if (!reset.ok) return;

    // 2. Agent scan, then analysis.
    step("2 agent scan", scanCounts(agent(B, ["scan", "--path", B.media, "--full-hash"], urls)));
    const client = await login(urls, B);
    // The switch queued an analysis on Turso; wait until one covers the catalog.
    const analysis = await waitAnalysis(client);
    step("2 analysis", analysisLabel(analysis));
    if (!analysisDone(analysis)) throw new Error("The analysis after the switch did not finish.");

    // 3. Quarantine one copy that existed before the switch (this run's pair), and keep it quarantined.
    const groups = await client.query(anyApi.duplicates.list, {});
    const preSwitch = l => l.role === "quarantine" && !isTursoId(l.fileId) && (!pairIds || pairIds.has(String(l.fileId)));
    const group = groups.find(g => g.type === "exact" && g.locations.some(preSwitch));
    if (!group) throw new Error(pairIds ? "No duplicate group holds a quarantine copy of this run's pre-switch pair."
      : "No duplicate group has a pre-switch copy to quarantine. B was already on Turso when this run started: reverse B (RUNBOOK section 14) and run again, so the run adds its own pre-switch pair.");
    const target = group.locations.find(preSwitch);
    const [targetRow] = convexRun("filesStore:fileRowsByIds", { ids: [target.fileId] });
    const pathBefore = targetRow?.row?.path; // kept in memory only
    step("3 queue quarantine", await client.action(anyApi.cleanupActions.queueQuarantine, { fileIds: [target.fileId], clusterId: group._id }));
    agent(B, ["run-jobs"], urls);
    const item = (await client.query(anyApi.cleanup.listQuarantine, {})).find(row => row.fileId === target.fileId);
    step("3 quarantined", { item: item ? String(item._id) : null, fileId: target.fileId, originalConvexId: !isTursoId(target.fileId) });
    if (!item) return;
    step("3 outbox drained", await outboxEmpty());

    // 4. Snapshots.
    const snapshot = async () => {
      const files = await client.action(anyApi.filesRead.list, { limit: 500 });
      const duplicates = await client.query(anyApi.duplicates.list, {});
      const recommendations = await client.query(anyApi.recommendations.list, {});
      return { files: files.length, groups: duplicates.map(g => `${g.type}:${g.fileCount}:${g.status}`).sort(), recommendations: recommendations.length };
    };
    const before = await snapshot();
    step("4 snapshot", before);
    const othersBefore = await otherCounts();
    step("4 A and M Convex rows", othersBefore);

    // 5. Purge: dry run (PASS expected), then the real run.
    const purge = async dryRun => {
      const label = `5 purge${dryRun ? " --dry-run" : ""}`;
      const started = convexRun("filesStorePurge:startPurge", { tenantId: B.tenantId, confirm, dryRun, by: "dev-e2e-purge" });
      if (!started.ok) { step(`${label} refused`, started.failures); return null; }
      const run = await waitRun(started.runId, 30);
      step(label, { runId: started.runId, status: run?.status, verdict: run?.report?.verdict ?? null, result: run?.report?.status ?? null, error: run?.error ?? null,
        totals: run?.totals, unexplainedIds: run?.report?.unexplainedIds, mismatchIds: run?.report?.mismatchIds });
      return run;
    };
    if ((await purge(true))?.report?.verdict !== "PASS") return;
    if ((await purge(false))?.report?.status !== "purged") return;

    // 6. No Convex rows left for B; the same snapshots.
    step("6 Convex rows left for B", convexRun("filesStore:tenantFileCounts", { tenantId: B.tenantId }));
    const after = await snapshot();
    step("6 snapshots unchanged", JSON.stringify(after) === JSON.stringify(before) ? "yes" : after);

    // 7. A rescan keeps the agent's upload stamps.
    const rescan = agent(B, ["scan", "--path", B.media, "--full-hash"], urls);
    step("7 rescan", { ...scanCounts(rescan), backendHasNoCatalog: rescan.includes("Backend has no catalog") });

    // 8. The other workspaces are untouched.
    const othersAfter = await otherCounts();
    step("8 A and M unchanged", JSON.stringify(othersAfter) === JSON.stringify(othersBefore) ? "yes" : othersAfter);

    // 9. Reverse: the quarantine item points at a live row with the same path.
    step("9 outbox drained", await outboxEmpty());
    const reverse = convexRun("filesStore:startReverse", { tenantId: B.tenantId, confirm, dryRun: false });
    step("9 reverse", reverse.ok ? `run ${reverse.runId}, waiting for the grace period` : reverse.failures);
    if (!reverse.ok) return;
    const reversed = await waitRun(reverse.runId, 20);
    step("9 reverse result", { status: reversed?.status, totals: reversed?.totals, report: reversed?.report, error: reversed?.error ?? null });
    const moved = (await client.query(anyApi.cleanup.listQuarantine, {})).find(row => String(row._id) === String(item._id));
    const [live] = moved ? convexRun("filesStore:fileRowsByIds", { ids: [moved.fileId] }) : [];
    step("9 quarantine item", { remapped: moved ? moved.fileId !== item.fileId : null, newFileId: moved?.fileId ?? null, live: Boolean(live), samePath: Boolean(pathBefore) && live?.row?.path === pathBefore });

    // 10. Backfill, verify, and the purge marker is gone.
    const backfill = await waitRun(convexRun("filesStore:startBackfill", { dryRun: false, tenants: [B.tenantId] }).runId, 20);
    const t = backfill?.totals?.tenants?.[B.tenantId] ?? {};
    step("10 backfill", { status: backfill?.status, read: t.read, healed: t.healed, conflicts: t.conflicts, swept: t.swept });
    const verify = await waitRun(convexRun("filesStore:startVerify", { tenants: [B.tenantId] }).runId, 20);
    step("10 verify", verify?.report?.verdict === "PASS" ? "PASS" : { verdict: verify?.report?.verdict, details: verify?.report?.tenants?.[B.tenantId] });
    step("10 purge marker", convexRun("filesStore:status").databases.find(db => db.tenantId === B.tenantId)?.convexPurge ?? "cleared");
  },
};
Object.assign(commands, prC);

const command = process.argv[2];
if (!commands[command]) { console.error(`Usage: node scripts/files-store-dev-e2e.mjs <${Object.keys(commands).join("|")}>`); process.exit(3); }
fs.mkdirSync(stateDir, { recursive: true });
Promise.resolve().then(() => commands[command](devUrls())).catch(error => { console.error(String(error?.message ?? error).slice(0, 400)); process.exitCode = 1; });
