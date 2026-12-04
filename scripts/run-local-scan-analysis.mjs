// Run the real agent/HTTP/analysis/approval flow on a fresh anonymous backend.
// Build shared + agent first, then: node scripts/run-local-scan-analysis.mjs
// No hosted deployment selection, production functions, or user media are used.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { exportJWK, exportPKCS8, generateKeyPair } from "jose";
import { installIndexOnlyLifecycle } from "./lib/index-only-lifecycle.mjs";
import { selectAgentExecution } from "./lib/agent-test-runtime.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLOUD_PORT = 3260, SITE_PORT = 3261, TIMEOUT_MS = 15 * 60_000;
const backendUrl = `http://127.0.0.1:${CLOUD_PORT}`, siteUrl = `http://127.0.0.1:${SITE_PORT}`;
const extraction = ["convex", "packages/shared", "package.json", "package-lock.json",
  "apps/agent/package.json", "apps/desktop/package.json", "apps/web/package.json"];
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
export function localBackendStartupFailure(output) {
  // The CLI colors the severity, error code and module path independently.
  // Match the diagnostic text, rather than requiring adjacent ANSI spans.
  return /\berror TS\d+:|\bCannot find module ['"]|\bCould not resolve ["']/.test(stripVTControlCharacters(output));
}

export function cleanLocalEnvironment(source) {
  const environment = { ...source };
  for (const key of Object.keys(environment)) {
    if (/^(?:CONVEX_|NEXT_PUBLIC_|DRIVEOS_|AUTH_|RESEND_|JWT_PRIVATE_KEY$|JWKS$|SITE_URL$|NODE_OPTIONS$|ELECTRON_RUN_AS_NODE$)/i.test(key))
      delete environment[key];
  }
  return { ...environment, CONVEX_AGENT_MODE: "anonymous", CONVEX_DISABLE_TELEMETRY: "1" };
}

export function prepareWorkingBackend(sourceRepository, outputDirectory, options = {}) {
  const source = fs.realpathSync(sourceRepository), output = path.resolve(outputDirectory);
  assert.ok(!inside(source, output) && !inside(output, source), "The disposable app must be outside the checkout");
  assert.equal(fs.existsSync(output), false, "A fresh app directory is required");
  const parent = fs.realpathSync(path.dirname(output));
  assert.ok(!inside(source, parent), "The disposable app parent must be outside the checkout");
  assert.equal(path.parse(parent).root.toLowerCase(), path.parse(source).root.toLowerCase(), "Keep the disposable app on the source volume");
  const copied = [];
  const excluded = name => ["node_modules", "dist", ".convex", ".git"].includes(name) || /^\.env(?:\.|$)/i.test(name);
  function copy(relative) {
    const input = path.join(source, relative), target = path.join(output, relative), metadata = fs.lstatSync(input);
    assert.equal(metadata.isSymbolicLink(), false, `Unexpected source link: ${relative}`);
    if (metadata.isDirectory()) {
      fs.mkdirSync(target, { recursive: true });
      for (const name of fs.readdirSync(input).sort()) if (!excluded(name)) copy(path.join(relative, name));
    } else {
      assert.ok(metadata.isFile(), `Unexpected source file type: ${relative}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(input, target, fs.constants.COPYFILE_EXCL);
      copied.push(relative.split(path.sep).join("/"));
    }
  }
  fs.mkdirSync(output);
  for (const relative of extraction) copy(relative);
  const template = fs.readFileSync(options.qaFixturePath || path.join(source, "scripts/fixtures/qaScanAnalysisReview.ts.template"));
  fs.writeFileSync(path.join(output, "convex/qaScanAnalysisReview.ts"), template, { flag: "wx" });
  const dependencies = fs.realpathSync(options.dependencyDirectory || path.join(source, "node_modules"));
  assert.ok(fs.statSync(dependencies).isDirectory(), "Use an installed local dependency directory");
  fs.symlinkSync(dependencies, path.join(output, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  return { output, copied };
}

export function verifyAnonymousConfiguration(config, localEnv) {
  assert.equal(config.deploymentName, "anonymous-agent", "Only an owned anonymous deployment may run");
  assert.equal(config.ports?.cloud, CLOUD_PORT);
  assert.equal(config.ports?.site, SITE_PORT);
  assert.ok(typeof config.adminKey === "string" && config.adminKey.length > 0);
  const values = Object.fromEntries(localEnv.split(/\r?\n/).filter(line => /^[A-Z_]+=/.test(line)).map(line => {
    const separator = line.indexOf("="); return [line.slice(0, separator), line.slice(separator + 1).trim()];
  }));
  assert.match(values.CONVEX_DEPLOYMENT || "", /^anonymous:/);
  assert.equal(values.CONVEX_URL, backendUrl);
  assert.equal(values.CONVEX_SITE_URL, siteUrl);
}

async function freePort(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  await new Promise(resolve => server.close(resolve));
}

export function resolveFunctionalScript(filename, scriptsDirectory = path.join(repository, "scripts")) {
  assert.ok(typeof filename === "string" && path.isAbsolute(filename), "The functional harness must be an absolute script path");
  const scripts = fs.realpathSync(scriptsDirectory), selected = fs.realpathSync(filename);
  assert.ok(inside(scripts, selected) && selected !== scripts, "The functional harness must stay inside this checkout's scripts directory");
  assert.ok(fs.statSync(selected).isFile() && path.extname(selected) === ".mjs", "The functional harness must be an existing .mjs file");
  return selected;
}

export async function runLocalScanAnalysis({ backendSource = repository, memoryOnly = false,
  agentEntry = path.join(repository, "apps/agent/dist/index.js"), agentRuntime = process.execPath,
  functionalScript = path.join(repository, "scripts/test-local-scan-analysis.mjs"),
  configureBackend, memoryChecks = true,
  convexCli = path.join(repository, "node_modules/convex/bin/main.js"),
  dependencyDirectory = path.join(repository, "node_modules") } = {}) {
  assert.ok(path.isAbsolute(backendSource), "The backend source must be an absolute local path");
  backendSource = fs.realpathSync(backendSource);
  assert.equal(typeof memoryOnly, "boolean");
  assert.equal(typeof memoryChecks, "boolean");
  assert.ok(configureBackend === undefined || typeof configureBackend === "function");
  assert.ok(!memoryOnly || memoryChecks, "A memory-only run must execute memory checks");
  const agent = memoryOnly ? null : selectAgentExecution({ entry: agentEntry, runtime: agentRuntime });
  const functionalEntry = memoryOnly ? null : resolveFunctionalScript(functionalScript);
  const area = fs.mkdtempSync(path.join(path.dirname(repository), "driveos-scan-analysis-e2e-"));
  const app = path.join(area, "app"), evidence = path.join(area, "evidence"), data = path.join(area, "data");
  fs.mkdirSync(evidence); fs.mkdirSync(data);
  const environment = cleanLocalEnvironment(process.env);
  assert.ok(path.isAbsolute(convexCli) && path.isAbsolute(dependencyDirectory), "Select only explicit local SDK/dependency paths");
  const cli = fs.realpathSync(convexCli);
  dependencyDirectory = fs.realpathSync(dependencyDirectory);
  const owned = [], secrets = ["DriveOS-local-QA-2026!"], logs = { backend: "", functional: "", memory: "" };
  let backend, config, watchdog, functionalDirectory;
  const sdkVersion = JSON.parse(fs.readFileSync(path.join(path.dirname(cli), "../package.json"), "utf8")).version;
  const summary = { status: "failed", app, evidence, backendSource, memoryOnly, agent, functionalScript: functionalEntry, backendUrl, siteUrl, timeoutMinutes: 15, sdkVersion };
  function collectSecrets() {
    try { const value = JSON.parse(fs.readFileSync(path.join(app, ".convex/local/default/config.json"), "utf8")); secrets.push(value.adminKey, value.instanceSecret); } catch {}
    if (functionalDirectory && inside(data, functionalDirectory)) {
      try { secrets.push(JSON.parse(fs.readFileSync(path.join(functionalDirectory, "agent-home/driveos-config.json"), "utf8")).authToken); } catch {}
    }
  }
  function redact(value) {
    collectSecrets();
    let text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    for (const secret of new Set(secrets)) if (typeof secret === "string" && secret.length) text = text.split(secret).join("<redacted>");
    return text;
  }
  function groupExists(pid) { try { process.kill(-pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; } }
  function signalGroup(pid, signal) { try { process.kill(-pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; } }
  async function stopChild(child) {
    if (!child.pid) return true;
    assert.ok(Number.isInteger(child.pid) && child.pid > 0, "Expected an owned child process");
    if (process.platform === "win32") {
      if (child.exitCode === null && child.signalCode === null)
        spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 20_000 });
    } else {
      signalGroup(child.pid, "SIGINT");
    }
    for (let step = 0; step < 100; step++) {
      if ((child.exitCode !== null || child.signalCode !== null) && (process.platform === "win32" || !groupExists(child.pid))) return true;
      await delay(100);
    }
    if (process.platform !== "win32" && groupExists(child.pid)) signalGroup(child.pid, "SIGKILL");
    for (let step = 0; step < 50; step++) {
      if ((child.exitCode !== null || child.signalCode !== null) && (process.platform === "win32" || !groupExists(child.pid))) return true;
      await delay(100);
    }
    return false;
  }
  const lifecycle = installIndexOnlyLifecycle({
    async stop() {
      let stopped = true;
      for (const child of [...owned].reverse()) stopped = (await stopChild(child)) && stopped;
      if (backend?.pid) {
        let released = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          try { await freePort(CLOUD_PORT); await freePort(SITE_PORT); released = true; break; }
          catch { await delay(100); }
        }
        stopped = released && stopped;
      }
      return stopped;
    },
    onInterrupt(signal) {
      summary.status = "failed"; summary.interruptedBy = signal;
      summary.error = summary.timedOut ? "The local scan-analysis run exceeded fifteen minutes" : `Interrupted by ${signal}`;
    },
    save(result) {
      summary.ownedProcessesStopped = result.stopped;
      if (!result.stopped || result.error) { summary.status = "failed"; summary.cleanupError = String(result.error?.message || "Owned process tree or local listeners did not stop"); }
      for (const [name, text] of Object.entries(logs)) fs.writeFileSync(path.join(evidence, `${name}.log`), redact(text), { mode: 0o600 });
      fs.writeFileSync(path.join(evidence, "summary.json"), redact(summary) + "\n", { mode: 0o600 });
      process.stdout.write(`Local scan-analysis results: ${path.join(evidence, "summary.json")}\n`);
    },
  });
  function child(args, kind, cwd, env = environment) {
    lifecycle.throwIfInterrupted();
    const processChild = spawn(process.execPath, args, { cwd, env, windowsHide: true,
      detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    owned.push(processChild);
    const capture = bytes => {
      logs[kind] = (logs[kind] + bytes).slice(-2_000_000);
      if (kind === "functional") {
        const match = logs.functional.match(/One-click scan\/analysis evidence: ([^\r\n]+)/);
        if (match) functionalDirectory = path.resolve(match[1]);
      }
    };
    processChild.stdout.on("data", capture); processChild.stderr.on("data", capture);
    processChild.once("error", error => { processChild.startError = error; logs[kind] += String(error); });
    return processChild;
  }
  async function waitFor(read, ready, label, timeout = 180_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      lifecycle.throwIfInterrupted();
      if (backend?.startError) throw backend.startError;
      if (backend && (backend.exitCode !== null || backend.signalCode !== null)) throw new Error(`Owned backend exited before ${label}`);
      if (label === "working-tree backend functions" && localBackendStartupFailure(logs.backend))
        throw new Error("Owned backend failed startup typechecking or module resolution; inspect local redacted diagnostics");
      try { const value = await lifecycle.run(read); if (ready(value)) return value; } catch { lifecycle.throwIfInterrupted(); }
      await lifecycle.run(() => delay(250));
    }
    throw new Error(`Timed out waiting for ${label}; inspect local redacted diagnostics`);
  }
  async function getJson(url) {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(5000)]) });
    assert.ok(response.ok); return response.json();
  }
  try {
    watchdog = setTimeout(() => { summary.timedOut = true; process.emit("SIGTERM"); }, TIMEOUT_MS);
    await lifecycle.run(() => freePort(CLOUD_PORT)); await lifecycle.run(() => freePort(SITE_PORT));
    assert.ok(fs.statSync(cli).isFile(), "Install locked dependencies first");
    summary.sources = prepareWorkingBackend(backendSource, app, { qaFixturePath: path.join(repository, "scripts/fixtures/qaScanAnalysisReview.ts.template"), dependencyDirectory }).copied;
    // Optional integration instrumentation is confined to the fresh owned copy;
    // it never changes the checkout or selects a hosted deployment.
    if (configureBackend) await configureBackend({ app, environment });
    backend = child([cli, "dev", "--tail-logs", "disable", "--typecheck", "enable", "--local-cloud-port", String(CLOUD_PORT), "--local-site-port", String(SITE_PORT)], "backend", app);
    config = await waitFor(() => {
      const value = JSON.parse(fs.readFileSync(path.join(app, ".convex/local/default/config.json"), "utf8"));
      verifyAnonymousConfiguration(value, fs.readFileSync(path.join(app, ".env.local"), "utf8")); return value;
    }, Boolean, "owned anonymous configuration");
    secrets.push(config.adminKey, config.instanceSecret);
    summary.localBackendVersion = config.backendVersion ?? null;
    await waitFor(async () => {
      const response = await fetch(`${backendUrl}/instance_name`, { redirect: "error", signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(5000)]) });
      return response.ok ? response.text() : "";
    }, value => value === config.deploymentName, "owned loopback backend identity");
    await waitFor(() => logs.backend, value => /Convex functions ready!/.test(value), "working-tree backend functions");
    await waitFor(() => getJson(`${siteUrl}/.well-known/openid-configuration`), value => value.issuer === siteUrl, "owned loopback HTTP site");
    const keys = await generateKeyPair("RS256", { extractable: true });
    const privateKey = (await exportPKCS8(keys.privateKey)).trimEnd().replace(/\n/g, " ");
    secrets.push(privateKey);
    const changes = [{ name: "JWT_PRIVATE_KEY", value: privateKey },
      { name: "JWKS", value: JSON.stringify({ keys: [{ use: "sig", ...await exportJWK(keys.publicKey) }] }) },
      { name: "SITE_URL", value: siteUrl }, { name: "DRIVEOS_AUTO_ANALYSIS", value: "false" }];
    // Same local administration API used by the installed Convex CLI. Its URL
    // is fixed above and verified against our fresh anonymous configuration.
    const configured = await fetch(`${backendUrl}/api/update_environment_variables`, { method: "POST", redirect: "error",
      signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(20_000)]),
      headers: { Authorization: `Convex ${config.adminKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ changes }) });
    assert.ok(configured.ok, `Local auth configuration failed with HTTP ${configured.status}`);
    await configured.body?.cancel();
    await waitFor(() => getJson(`${siteUrl}/.well-known/jwks.json`), value => Array.isArray(value.keys) && value.keys.length === 1, "ephemeral local auth keys");
    let functionalSummary = { results: [] };
    if (!memoryOnly) {
      const functional = child([functionalEntry], "functional", repository,
        { ...environment, DRIVEOS_TEST_URL: backendUrl, DRIVEOS_TEST_SITE_URL: siteUrl,
          DRIVEOS_TEST_ANALYSIS_FIXTURE: app, DRIVEOS_TEST_DIRECTORY: data,
          DRIVEOS_TEST_AGENT_ENTRY: agent.entry, DRIVEOS_TEST_AGENT_RUNTIME: agent.runtime });
      const outcome = await lifecycle.run(() => new Promise((resolve, reject) => {
        functional.once("error", reject); functional.once("close", (code, signal) => resolve({ code, signal }));
      }));
      assert.equal(outcome.code, 0, `Functional harness exited unsuccessfully (${outcome.code ?? outcome.signal}); inspect redacted local diagnostics`);
      assert.ok(functionalDirectory && inside(data, functionalDirectory), "Expected owned functional evidence inside this run's data directory");
      functionalSummary = JSON.parse(fs.readFileSync(path.join(functionalDirectory, "summary.json"), "utf8"));
      assert.ok(functionalSummary.results.length > 0 && functionalSummary.results.every(result => result.status === "passed"), "Every real functional check must pass");
    }
    if (memoryChecks) {
    const memory = child([path.join(repository, "scripts/test-local-analysis-memory.mjs")], "memory", repository,
      { ...environment, DRIVEOS_TEST_URL: backendUrl, DRIVEOS_TEST_ANALYSIS_FIXTURE: app, DRIVEOS_TEST_DIRECTORY: data });
    const memoryOutcome = await lifecycle.run(() => new Promise((resolve, reject) => {
      memory.once("error", reject); memory.once("close", (code, signal) => resolve({ code, signal }));
    }));
    assert.equal(memoryOutcome.code, 0, `Memory harness failed (${memoryOutcome.code ?? memoryOutcome.signal}); inspect redacted local diagnostics`);
    summary.memory = JSON.parse(fs.readFileSync(path.join(data, "memory-summary.json"), "utf8"));
    } else summary.memory = { status: "not_requested", reason: "Dedicated functional integration run; the existing memory gate is run separately." };
    summary.status = "passed"; summary.checksPassed = functionalSummary.results.length;
    summary.functionalEvidence = functionalDirectory;
    process.stdout.write(memoryOnly ? "PASS isolated bounded-memory analysis checks\n" : `PASS ${summary.checksPassed} real agent, HTTP, analysis and approval checks\n`);
  } catch (error) {
    process.exitCode ||= 1; summary.status = "failed"; summary.error = String(error?.stack || error);
    process.stderr.write(`FAIL ${redact(error?.message || String(error))}\n`);
  } finally {
    clearTimeout(watchdog);
    const stopped = await lifecycle.cleanup();
    if (!stopped.stopped || stopped.error) process.exitCode ||= 1;
    lifecycle.dispose();
  }
  return summary;
}

function invokedAsMain() {
  try { return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (invokedAsMain()) {
  const args = process.argv.slice(2);
  if (!args.length) await runLocalScanAnalysis();
  else if (args.length === 3 && args[0] === "--backend-source" && path.isAbsolute(args[1]) && args[2] === "--memory-only")
    await runLocalScanAnalysis({ backendSource: args[1], memoryOnly: true });
  else { process.stderr.write("Usage: node scripts/run-local-scan-analysis.mjs [--backend-source <absolute-local-path> --memory-only]\n"); process.exitCode = 1; }
}
