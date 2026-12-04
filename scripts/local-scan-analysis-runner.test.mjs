import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { cleanLocalEnvironment, prepareWorkingBackend, verifyAnonymousConfiguration, resolveFunctionalScript, localBackendStartupFailure } from "./run-local-scan-analysis.mjs";
import { selectAgentExecution, runTestAgent } from "./lib/agent-test-runtime.mjs";

test("the local runner removes hosted selection, inherited test targets and external email credentials", () => {
  const source = { PATH: "synthetic-path", CONVEX_DEPLOYMENT: "prod:synthetic", CONVEX_DEPLOY_KEY: "synthetic-key",
    NEXT_PUBLIC_CONVEX_URL: "https://synthetic.convex.cloud", DRIVEOS_TEST_URL: "https://synthetic.convex.cloud",
    DRIVEOS_AGENT_HOME: "/synthetic-user-data", DRIVEOS_AUTO_ANALYSIS: "true", AUTH_RESEND_KEY: "synthetic-mail-key",
    RESEND_API_KEY: "synthetic-mail-key", JWT_PRIVATE_KEY: "synthetic-key", JWKS: "synthetic-key", SITE_URL: "https://synthetic.invalid",
    NODE_OPTIONS: "--require synthetic-hook", ELECTRON_RUN_AS_NODE: "1",
    DRIVEOS_TEST_AGENT_ENTRY: "/synthetic-untrusted-bundle", DRIVEOS_TEST_AGENT_RUNTIME: "/synthetic-untrusted-runtime" };
  assert.deepEqual(cleanLocalEnvironment(source), { PATH: "synthetic-path", CONVEX_AGENT_MODE: "anonymous", CONVEX_DISABLE_TELEMETRY: "1" });
  assert.equal(source.CONVEX_DEPLOYMENT, "prod:synthetic", "Preparing child environment must not mutate the parent environment");
});

test("selected packaged CLI execution uses its explicit runtime and private environment", t => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-selected-agent-test-"));
  t.after(() => {
    const resolved = fs.realpathSync(area);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith("driveos-selected-agent-test-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const entry = path.join(area, "selected-agent.cjs");
  fs.writeFileSync(entry, "console.log(JSON.stringify({runtime:process.execPath,args:process.argv.slice(2),electronNode:process.env.ELECTRON_RUN_AS_NODE,profile:process.env.DRIVEOS_AGENT_HOME}));\n");
  const selection = selectAgentExecution({ entry, runtime: process.execPath });
  const environment = { ...cleanLocalEnvironment(process.env), DRIVEOS_AGENT_HOME: area };
  assert.equal(environment.ELECTRON_RUN_AS_NODE, undefined, "The backend/functional harness environment remains plain Node");
  const result = runTestAgent(selection, ["status", "--json", "literal $(value)"], { encoding: "utf8", windowsHide: true, env: environment });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.deepEqual(JSON.parse(result.stdout), { runtime: fs.realpathSync(process.execPath), args: ["status", "--json", "literal $(value)"],
    electronNode: "1", profile: area });
  assert.equal(environment.ELECTRON_RUN_AS_NODE, undefined, "Agent-only environment must not mutate the backend environment");
  for (const invalid of [{ entry: "relative-entry", runtime: process.execPath }, { entry, runtime: "relative-runtime" },
    { entry: path.join(area, "missing"), runtime: process.execPath }, { entry: area, runtime: process.execPath }, { entry, runtime: area }])
    assert.throws(() => selectAgentExecution(invalid));
});

test("anonymous verification rejects hosted configuration, incorrect ports and a different HTTP site", () => {
  const config = { deploymentName: "anonymous-agent", ports: { cloud: 3260, site: 3261 }, adminKey: "synthetic-local-key" };
  const env = "CONVEX_DEPLOYMENT=anonymous:anonymous-agent\nCONVEX_URL=http://127.0.0.1:3260\nCONVEX_SITE_URL=http://127.0.0.1:3261\n";
  verifyAnonymousConfiguration(config, env);
  for (const invalid of [{ ...config, deploymentName: "prod:synthetic" }, { ...config, ports: { cloud: 3210, site: 3261 } },
    { ...config, ports: { cloud: 3260, site: 3211 } }, { ...config, adminKey: "" }])
    assert.throws(() => verifyAnonymousConfiguration(invalid, env));
  assert.throws(() => verifyAnonymousConfiguration(config, env.replace("anonymous:anonymous-agent", "prod:synthetic")));
  assert.throws(() => verifyAnonymousConfiguration(config, env.replace("http://127.0.0.1:3260", "https://synthetic.convex.cloud")));
  assert.throws(() => verifyAnonymousConfiguration(config, env.replace("http://127.0.0.1:3261", "http://127.0.0.1:9999")));
});

test("the functional harness selection rejects paths and links outside its script directory", t => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-functional-script-test-"));
  const scripts = path.join(area, "scripts"); fs.mkdirSync(scripts);
  const selected = path.join(scripts, "tracker.mjs"), outside = path.join(area, "outside.mjs"), wrongType = path.join(scripts, "wrong.txt");
  fs.writeFileSync(selected, "// owned functional harness\n"); fs.writeFileSync(outside, "// external harness\n"); fs.writeFileSync(wrongType, "// wrong file type\n");
  t.after(() => {
    const resolved = fs.realpathSync(area);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith("driveos-functional-script-test-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  assert.equal(resolveFunctionalScript(selected, scripts), fs.realpathSync(selected));
  for (const invalid of ["tracker.mjs", outside, scripts, wrongType, path.join(scripts, "missing.mjs")])
    assert.throws(() => resolveFunctionalScript(invalid, scripts));
  // Directory junctions work without Windows developer-mode symlink privileges.
  const linked = path.join(scripts, "external");
  fs.symlinkSync(area, linked, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => resolveFunctionalScript(path.join(linked, "outside.mjs"), scripts), /inside/);
});

test("the disposable tracker interruption helper cancels only its unclaimed pending QA owner", async t => {
  const source = fs.readFileSync(new URL("./fixtures/qaScanAnalysisReview.ts.template", import.meta.url), "utf8");
  function fixture(overrides = {}) {
    const exports = {}, canceled = [];
    const state = { _id: "analysis-state", scheduled: true, analysisClaimed: false, analysisRunId: 4, analysisFunctionId: "scheduled-owner", ...overrides.state };
    const scheduled = { name: "scans:runManualAnalysis", state: { kind: "pending" }, ...overrides.scheduled };
    const environment = { CONVEX_CLOUD_URL: "http://127.0.0.1:3260", CONVEX_SITE_URL: "http://127.0.0.1:3261", ...overrides.environment };
    const schema = new Proxy({}, { get: () => () => ({}) });
    vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
      exports, process: { env: environment }, URL, require(name) {
        if (name === "convex/values") return { v: schema };
        if (name === "./_generated/server") return { internalMutation: value => value, internalQuery: value => value };
        if (name === "./_generated/api") return { internal: { scans: { runManualAnalysis: "scans:runManualAnalysis" } } };
        throw new Error("Unexpected QA helper dependency " + name);
      },
    });
    const ctx = { db: {
      normalizeId: (table, id) => table === "tenants" && id === "qa-tenant" ? id : null,
      get: async () => ({ name: overrides.tenantName ?? "DriveOS Scan Analysis QA" }),
      query: table => { assert.equal(table, "analysisState"); return { withIndex: () => ({ first: async () => state }) }; },
      system: { get: async id => { assert.equal(id, state.analysisFunctionId); return scheduled; } },
      patch() { throw new Error("Interrupting a pending owner must not forge analysis state"); },
    }, scheduler: { cancel: async id => canceled.push(id) } };
    return { invoke: analysisRunId => exports.cancelPendingRun.handler(ctx, { tenantId: "qa-tenant", analysisRunId }), canceled };
  }
  const owned = fixture(); assert.equal((await owned.invoke(4)).canceled, true); assert.deepEqual(owned.canceled, ["scheduled-owner"]);
  for (const [name, overrides, run] of [
    ["hosted cloud URL", { environment: { CONVEX_CLOUD_URL: "https://synthetic.convex.cloud" } }, 4],
    ["hosted site URL", { environment: { CONVEX_SITE_URL: "https://synthetic.convex.site" } }, 4],
    ["non-QA tenant", { tenantName: "Real workspace" }, 4],
    ["different run", {}, 5],
    ["claimed worker", { state: { analysisClaimed: true } }, 4],
    ["inactive state", { state: { scheduled: false } }, 4],
    ["running worker", { scheduled: { state: { kind: "inProgress" } } }, 4],
    ["unrelated function", { scheduled: { name: "scans:runPostScanAnalysis" } }, 4],
  ]) await t.test(name, async () => { const unsafe = fixture(overrides); await assert.rejects(unsafe.invoke(run)); assert.deepEqual(unsafe.canceled, []); });
});

test("owned backend startup detects terminal type/module failures without mistaking normal readiness for failure", () => {
  for (const output of ["convex/scans.ts:3:4 - error TS2339: missing function", "Cannot find module 'convex/values'", 'Could not resolve "./missing-module"']) assert.equal(localBackendStartupFailure(output), true);
  for (const output of ["Preparing Convex functions…", "Convex functions ready!", "Using cached local backend"]) assert.equal(localBackendStartupFailure(output), false);
});

test("startup diagnostics recognize independently colored TypeScript severity and code spans", () => {
  // Captured shape from the real CEOauQ startup failure: the reset and gray
  // code span split `error` from ` TS2339:`, so the raw-text regex missed it.
  const captured = "\x1b[96mconvex/qaPr80Cancellation.ts\x1b[0m:\x1b[93m9\x1b[0m:\x1b[93m332\x1b[0m - \x1b[91merror\x1b[0m\x1b[90m TS2339: \x1b[0mProperty 'state' does not exist on type '{ _id: Id<\"_scheduled_functions\">; } | { ...; }'.";
  for (const output of [captured,
    "\x1b[91merror\x1b[0m \x1b[90mTS2322:\x1b[0m Type 'string' is not assignable to type 'number'.",
    "\x1b[31mCannot find\x1b[0m module \x1b[33m'convex/values'\x1b[0m",
    'Could \x1b[31mnot\x1b[0m resolve \x1b[33m"./missing-module"\x1b[0m',
  ]) assert.equal(localBackendStartupFailure(output), true);
});

test("normal colored and linked startup output is not a terminal diagnostic", () => {
  for (const output of [
    "\x1b[2K\r\x1b[36mPreparing Convex functions…\x1b[0m",
    "\x1b[32m✔ 21:10:12 Convex functions ready! (3.87s)\x1b[0m",
    "\x1b]8;;https://docs.convex.dev\x07Using cached local backend\x1b]8;;\x07",
  ]) assert.equal(localBackendStartupFailure(output), false);
});

test("preparation copies current working sources and only disposable QA fixtures without linked environments", t => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-local-runner-test-"));
  const source = path.join(area, "source"), output = path.join(area, "app");
  function write(name, value) { const target = path.join(source, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, value); }
  t.after(() => {
    const resolved = fs.realpathSync(area);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith("driveos-local-runner-test-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  write("convex/current.ts", "export const workingTreeChange = true;\n");
  write("convex/newUntrackedModule.ts", "export const uncommittedModule = true;\n");
  write("convex/.env.local", "CONVEX_DEPLOYMENT=prod:synthetic\n");
  write("convex/.convex/config.json", "{\"hosted\":true}");
  write("packages/shared/src/index.ts", "export const currentShared = true;\n");
  write("packages/shared/dist/index.js", "compiled fixture should not be copied\n");
  for (const manifest of ["package.json", "package-lock.json", "apps/agent/package.json", "apps/desktop/package.json", "apps/web/package.json"])
    write(manifest, "{}\n");
  write("scripts/fixtures/qaScanAnalysisReview.ts.template", "// disposable QA helper fixture\n");
  fs.mkdirSync(path.join(source, "node_modules"));
  const prepared = prepareWorkingBackend(source, output);
  assert.equal(fs.readFileSync(path.join(output, "convex/current.ts"), "utf8"), "export const workingTreeChange = true;\n");
  assert.ok(prepared.copied.includes("convex/newUntrackedModule.ts"));
  assert.equal(fs.existsSync(path.join(output, "convex/.env.local")), false);
  assert.equal(fs.existsSync(path.join(output, "convex/.convex")), false);
  assert.equal(fs.existsSync(path.join(output, "packages/shared/dist")), false);
  assert.equal(fs.existsSync(path.join(output, "convex/qaScanAnalysisReview.ts")), true);
  assert.equal(fs.existsSync(path.join(source, "convex/qaScanAnalysisReview.ts")), false);
  assert.equal(fs.realpathSync(path.join(output, "node_modules")), fs.realpathSync(path.join(source, "node_modules")));
  // A pinned release candidate need not contain testing code. The runner can
  // insert its trusted QA template into the disposable app alone.
  const externalFixture = path.join(area, "external-local-qa.ts.template");
  fs.writeFileSync(externalFixture, "// external disposable QA helper\n");
  const externalOutput = path.join(area, "external-app");
  prepareWorkingBackend(source, externalOutput, { qaFixturePath: externalFixture });
  assert.equal(fs.readFileSync(path.join(externalOutput, "convex/qaScanAnalysisReview.ts"), "utf8"), "// external disposable QA helper\n");
  assert.equal(fs.existsSync(path.join(source, "convex/qaScanAnalysisReview.ts")), false);
  const sourceOnly = path.join(area, "source-only"), sourceOnlyApp = path.join(area, "source-only-app");
  fs.cpSync(source, sourceOnly, { recursive: true, filter: filename => path.basename(filename) !== "node_modules" });
  assert.equal(fs.existsSync(path.join(sourceOnly, "node_modules")), false);
  prepareWorkingBackend(sourceOnly, sourceOnlyApp, { qaFixturePath: externalFixture, dependencyDirectory: path.join(source, "node_modules") });
  assert.equal(fs.realpathSync(path.join(sourceOnlyApp, "node_modules")), fs.realpathSync(path.join(source, "node_modules")));
  assert.equal(fs.existsSync(path.join(sourceOnly, "node_modules")), false, "A prepared source artifact remains unchanged when test dependencies come from the checkout");
  assert.throws(() => prepareWorkingBackend(source, output), /fresh app directory/);
  assert.throws(() => prepareWorkingBackend(source, path.join(source, "inside-app")), /outside the checkout/);
});

test("QA cooldown time control refuses active, foreign or hosted states and preserves failure evidence", async () => {
  const source = fs.readFileSync(new URL("./fixtures/qaScanAnalysisReview.ts.template", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  async function run(overrides = {}) {
    const exports = {}, writes = [];
    const state = { _id: "qa-state", scheduled: false, analysisClaimed: false, analysisStatus: "failed", lastRunAt: 100,
      analysisError: "Actual stopped worker", catalogGeneration: 7, analyzedGeneration: 6, ...overrides.state };
    const before = structuredClone(state);
    vm.runInNewContext(code, { exports, URL, process: { env: { CONVEX_CLOUD_URL: "http://127.0.0.1:3260", CONVEX_SITE_URL: "http://127.0.0.1:3261", ...overrides.environment } },
      require(name) {
        if (name === "convex/values") return { v: new Proxy({}, { get: () => () => ({}) }) };
        if (name === "./_generated/server") return { internalMutation: value => value, internalQuery: value => value };
        if (name === "./_generated/api") return { internal: {} };
        throw new Error("Unexpected QA dependency " + name);
      } });
    const ctx = { db: { normalizeId: () => "qa-tenant", get: async () => ({ name: overrides.tenantName ?? "DriveOS Scan Analysis QA" }),
      query: () => ({ withIndex: () => ({ first: async () => state }) }),
      patch: async (id, patch) => { writes.push({ id, patch: JSON.parse(JSON.stringify(patch)) }); } } };
    const action = exports.expireFailedCooldown.handler(ctx, { tenantId: "qa-tenant" });
    if (Object.keys(overrides).length) { await assert.rejects(action); assert.deepEqual(writes, []); }
    else { assert.equal((await action).expired, true); assert.deepEqual(writes, [{ id: "qa-state", patch: { lastRunAt: 0 } }]); }
    assert.deepEqual(state, before);
  }
  await run();
  for (const overrides of [
    { environment: { CONVEX_CLOUD_URL: "https://synthetic.convex.cloud" } },
    { environment: { CONVEX_SITE_URL: "https://synthetic.convex.site" } },
    { tenantName: "Other workspace" }, { state: { scheduled: true } }, { state: { analysisClaimed: true } },
    { state: { analysisStatus: "completed" } }, { state: { analysisFunctionId: "active-owner" } }, { state: { lastRunAt: 0 } },
  ]) await run(overrides);
});
