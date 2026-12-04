import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { before, after, test } from "node:test";
import { prepareAnalysisTimeoutBackend } from "./prepare-analysis-timeout-backend.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const expected = ["convex/activityMessage.ts", "convex/analysisRunner.ts", "convex/analysisWorkspace.ts", "convex/audit.ts",
  "convex/catalogAnalysis.ts", "convex/jobUtils.ts", "convex/scans.ts", "convex/schema.ts"];
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
let area, prepared, release, sequence = 0;
before(() => {
  area = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-timeout-profile-"));
  prepared = path.join(area, "prepared");
  release = prepareAnalysisTimeoutBackend({ repository, outputDirectory: prepared });
});
after(() => {
  if (!area) return;
  const resolved = fs.realpathSync(area);
  assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith("driveos-timeout-profile-"));
  fs.rmSync(resolved, { recursive: true, force: true });
});
function copyPreparation(destination) {
  const files = [".gitattributes", ...["analysis-timeout", "scan-tracker", "analysis-memory", "index-only"].map(name => `scripts/prepare-${name}-backend.mjs`)];
  for (const name of ["analysis-timeout", "scan-tracker", "catalog-analysis-memory", "catalog-index-only"])
    for (const filename of fs.readdirSync(path.join(repository, "rollouts", name)).filter(filename => /\.(json|patch)$/.test(filename)))
      files.push(`rollouts/${name}/${filename}`);
  for (const filename of files) {
    const target = path.join(destination, filename); fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(repository, filename), target);
  }
}
async function isolated(change) {
  const fixture = path.join(area, `profile-${++sequence}`); copyPreparation(fixture);
  const directory = path.join(fixture, "rollouts/analysis-timeout"), manifestFile = path.join(directory, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  change?.({ directory, manifest }); fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const module = await import(pathToFileURL(path.join(fixture, "scripts/prepare-analysis-timeout-backend.mjs")).href);
  return { prepare: module.prepareAnalysisTimeoutBackend, output: path.join(area, `output-${sequence}`) };
}
function git(directory, args) {
  const env = { ...process.env }; for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  return execFileSync("git", args, { cwd: directory, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
}

test("preparation changes only eight reviewed files on the exact deployed profile and keeps held handlers", () => {
  assert.deepEqual(release.changedFiles, expected);
  assert.equal(release.deploymentReady, false); assert.equal(release.backendBaselineVerified, false);
  assert.equal(release.baselineObservation.rootModuleCount, 57); assert.equal(release.baselineObservation.requiresFreshVerification, true);
  assert.equal(release.retainedFileIndexes, 5);
  const predecessor = JSON.parse(fs.readFileSync(path.join(prepared, "scan-tracker-release.json")));
  const before = new Map(predecessor.sources.map(source => [source.path, source.sha256]));
  assert.deepEqual(release.sources.filter(source => source.sha256 !== before.get(source.path)).map(source => source.path), expected);
  for (const source of release.sources) assert.equal(hash(fs.readFileSync(path.join(prepared, source.path))), source.sha256);
  for (const filename of ["convex/files.ts", "convex/agentAuth.ts", "convex/cleanup.ts", "convex/http.ts", "convex/duplicates.ts", "convex/recommendations.ts", "convex/retention.ts", "convex/crons.ts"])
    assert.equal(release.sources.find(source => source.path === filename).sha256, before.get(filename), filename);
  const cleanup = fs.readFileSync(path.join(prepared, "convex/cleanup.ts"), "utf8");
  assert.doesNotMatch(cleanup, /from "\.\/duplicateResolution"|import \{ requestRestoreAnalysis \}/);
  const scans = fs.readFileSync(path.join(prepared, "convex/scans.ts"), "utf8");
  assert.match(scans, /analysisMode: scan \? "scan" : manual \? "manual" : "automatic"/);
  assert.doesNotMatch(scans, /requestRestoreAnalysis|restoreAnalysisRequestVersion/);
  const patch = fs.readFileSync(path.join(repository, "rollouts/analysis-timeout/analysis-timeout.patch"), "utf8");
  assert.equal(patch.split("\n").some(line => /^[+-].*\.index\(/.test(line)), false, "The overlay cannot add or remove indexes");
  assert.throws(() => prepareAnalysisTimeoutBackend({ repository, outputDirectory: prepared }), /exist/);
});

test("modified patch or baseline evidence fails before creating output", async () => {
  for (const filename of ["analysis-timeout.patch", "baseline-verification.json"]) {
    const f = await isolated(({ directory }) => fs.appendFileSync(path.join(directory, filename), " "));
    assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /modified analysis-timeout profile/);
    assert.equal(fs.existsSync(f.output), false);
  }
});

test("manifest paths, unsafe scope and rehashed unlisted patch content cannot widen the overlay", async () => {
  for (const unexpected of ["convex/files.ts", "../outside.ts"]) {
    const f = await isolated(({ manifest }) => { manifest.changedFiles[0].path = unexpected; });
    assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /exactly the eight/);
    assert.equal(fs.existsSync(f.output), false);
  }
  const f = await isolated(({ directory, manifest }) => {
    const patch = path.join(directory, "analysis-timeout.patch");
    fs.appendFileSync(patch, "diff --git a/convex/unreviewed.ts b/convex/unreviewed.ts\nnew file mode 100644\n--- /dev/null\n+++ b/convex/unreviewed.ts\n@@ -0,0 +1 @@\n+export const unreviewed = true;\n");
    manifest.patchSha256 = hash(fs.readFileSync(patch));
  });
  assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /unexpected files or modes/);
  assert.equal(fs.existsSync(f.output), false);
});

test("input/output hashes and incorrect historical evidence cannot produce a release manifest", async () => {
  for (const key of ["beforeSha256", "afterSha256"]) {
    const f = await isolated(({ manifest }) => { manifest.changedFiles.find(file => file.path === "convex/audit.ts")[key] = "0".repeat(64); });
    assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /input hash mismatch|prepared source change/);
    assert.equal(fs.existsSync(path.join(f.output, "analysis-timeout-release.json")), false);
  }
  const f = await isolated(({ directory, manifest }) => {
    const filename = path.join(directory, "baseline-verification.json"), evidence = JSON.parse(fs.readFileSync(filename));
    evidence.rootModuleCount = 56; fs.writeFileSync(filename, JSON.stringify(evidence)); manifest.baselineEvidenceSha256 = hash(fs.readFileSync(filename));
  });
  assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /57-module production baseline/);
  assert.equal(fs.existsSync(f.output), false);
});

test("CLI rejects deployment flags and source-contained output without changing the checkout", () => {
  const output = path.join(area, "unsupported-cli");
  const child = spawnSync(process.execPath, [path.join(repository, "scripts/prepare-analysis-timeout-backend.mjs"), "--output", output, "--deploy"], { encoding: "utf8", windowsHide: true });
  assert.equal(child.status, 1); assert.match(child.stderr, /Usage:/); assert.equal(fs.existsSync(output), false);
  assert.throws(() => prepareAnalysisTimeoutBackend({ repository, outputDirectory: path.join(repository, "never-prepare-here") }), /outside/);
  assert.equal(fs.existsSync(path.join(repository, "never-prepare-here")), false);
});

test("Windows-style autocrlf checkout retains canonical patch/evidence bytes and identical prepared sources", async () => {
  const fixture = path.join(area, "git-checkout-source"), checkout = path.join(area, "windows-checkout"); copyPreparation(fixture);
  fs.writeFileSync(path.join(fixture, "checkout-control.txt"), "unprotected LF text\n");
  git(fixture, ["init", "--quiet"]); git(fixture, ["config", "core.autocrlf", "true"]); git(fixture, ["add", "--all"]);
  fs.mkdirSync(checkout);
  git(fixture, ["checkout-index", "--all", `--prefix=${checkout.split(path.sep).join("/")}/`]);
  assert.ok(fs.readFileSync(path.join(checkout, "checkout-control.txt")).includes(13), "Control text must actually receive Windows line endings");
  for (const filename of ["analysis-timeout.patch", "baseline-verification.json"]) {
    const actual = fs.readFileSync(path.join(checkout, "rollouts/analysis-timeout", filename));
    assert.equal(actual.includes(13), false); assert.equal(hash(actual), hash(fs.readFileSync(path.join(repository, "rollouts/analysis-timeout", filename))));
  }
  const module = await import(pathToFileURL(path.join(checkout, "scripts/prepare-analysis-timeout-backend.mjs")).href);
  const result = module.prepareAnalysisTimeoutBackend({ repository, outputDirectory: path.join(area, "from-windows-checkout") });
  assert.deepEqual(result.sources, release.sources); assert.equal(result.patchSha256, release.patchSha256);
});

test("the prepared production source executes every new durable-owner regression", { timeout: 60_000 }, () => {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) if (/^(CONVEX_|NEXT_PUBLIC_|DRIVEOS_|AUTH_|RESEND_|NODE_OPTIONS$)/i.test(key)) delete environment[key];
  delete environment.NODE_TEST_CONTEXT;
  environment.DRIVEOS_TEST_BACKEND_ROOT = prepared;
  const selected = "durable pages|completed starter|legacy completion|canceled durable|two-hour deadline|expired page|early expiry|failed nested page|durable checkpoint finishers|durable stale-generation handoff|external legacy completion";
  const output = execFileSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=${selected}`, "scripts/catalog-analysis.test.mjs"], {
    cwd: repository, env: environment, windowsHide: true, timeout: 50_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 2 * 1024 ** 2,
  });
  const totals = Object.fromEntries([...output.matchAll(/^# (tests|pass|fail|skipped|cancelled) (\d+)\r?$/gm)].map(match => [match[1], Number(match[2])]));
  assert.equal(totals.pass, 15, "All fifteen coordinator and pending-mutation cases must execute against composed handlers");
  assert.equal(totals.fail, 0); assert.equal(totals.cancelled, 0);
});

test("the prepared source retains production analysis and cleanup behavior with the adapted profile harness", { timeout: 120_000 }, () => {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) if (/^(CONVEX_|NEXT_PUBLIC_|DRIVEOS_|AUTH_|RESEND_|NODE_OPTIONS$)/i.test(key)) delete environment[key];
  delete environment.NODE_TEST_CONTEXT;
  environment.DRIVEOS_TEST_BACKEND_ROOT = prepared;
  const output = execFileSync(process.execPath, ["--test", "--test-reporter=tap", "scripts/analysis-workspace.test.mjs", "scripts/recommendation-bounds.test.mjs",
    "rollouts/analysis-timeout/tests/catalog-analysis.test.mjs", "rollouts/catalog-analysis-memory/tests/keep-copy-safety.test.mjs"], {
    cwd: repository, env: environment, windowsHide: true, timeout: 110_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4 * 1024 ** 2,
  });
  const totals = Object.fromEntries([...output.matchAll(/^# (tests|pass|fail|skipped|cancelled) (\d+)\r?$/gm)].map(match => [match[1], Number(match[2])]));
  assert.ok(totals.tests >= 84, "The complete composed production handler suites must execute");
  assert.equal(totals.pass, totals.tests); assert.equal(totals.fail, 0); assert.equal(totals.skipped, 0); assert.equal(totals.cancelled, 0);
});
