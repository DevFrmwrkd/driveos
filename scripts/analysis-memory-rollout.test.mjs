import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { prepareAnalysisMemoryBackend } from "./prepare-analysis-memory-backend.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const profileDirectory = path.join(repository, "rollouts/catalog-analysis-memory");
const profile = JSON.parse(fs.readFileSync(path.join(profileDirectory, "manifest.json"), "utf8"));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const expectedChanges = ["convex/analysisWorkspace.ts", "convex/catalogAnalysis.ts", "convex/cleanup.ts",
  "convex/duplicates.ts", "convex/recommendations.ts", "convex/scans.ts", "convex/schema.ts"];
let area, prepared, release, sequence = 0;
const target = name => path.join(area, name);

before(() => {
  area = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-analysis-rollout-"));
  prepared = target("prepared");
  release = prepareAnalysisMemoryBackend({ repository, outputDirectory: prepared });
});
after(() => {
  if (!area) return;
  const resolved = fs.realpathSync(area);
  assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith("driveos-analysis-rollout-"));
  fs.rmSync(resolved, { recursive: true, force: true });
});
function inventory(root) {
  const names = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      assert.equal(entry.isSymbolicLink(), false, `No runtime link may be packaged: ${filename}`);
      assert.ok(![".git", ".convex", "node_modules", ".env"].includes(entry.name) && !entry.name.startsWith(".env."));
      if (entry.isDirectory()) visit(filename);
      else names.push(path.relative(root, filename).split(path.sep).join("/"));
    }
  }
  visit(root);
  return names.sort();
}

// Copy only preparation code and public profile bytes. Tamper these disposable
// copies, never the checked-out profile or a hosted deployment.
async function isolatedProfile(change) {
  const fixture = target(`profile-${++sequence}`);
  const files = ["scripts/prepare-analysis-memory-backend.mjs", "scripts/prepare-index-only-backend.mjs",
    "rollouts/catalog-index-only/manifest.json", "rollouts/catalog-index-only/index-only.patch",
    "rollouts/catalog-analysis-memory/manifest.json", "rollouts/catalog-analysis-memory/analysis-memory.patch",
    "rollouts/catalog-analysis-memory/baseline-verification.json"];
  for (const file of files) {
    const destination = path.join(fixture, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(repository, file), destination);
  }
  const directory = path.join(fixture, "rollouts/catalog-analysis-memory");
  const manifestPath = path.join(directory, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  change?.({ directory, manifest });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const module = await import(pathToFileURL(path.join(fixture, files[0])).href);
  return { prepare: module.prepareAnalysisMemoryBackend, output: target(`output-${sequence}`) };
}

test("fresh analysis preparation reproduces every pinned source hash and preserves protected handlers", () => {
  assert.deepEqual(release.changedFiles, expectedChanges);
  assert.equal(release.deploymentReady, false);
  assert.equal(release.backendBaselineVerified, false);
  assert.equal(release.retainedFileIndexes, 5);
  assert.equal(release.baselineObservation.matchingModuleCount, 53);
  assert.equal(release.baselineObservation.requiresFreshVerification, true);
  const changed = [];
  for (const source of release.sources) {
    const actual = fs.readFileSync(path.join(prepared, source.path));
    assert.equal(hash(actual), source.sha256, source.path);
    if (source.sha256 !== source.baselineSha256) changed.push(source.path);
  }
  assert.deepEqual(changed.sort(), expectedChanges);
  for (const filename of ["convex/files.ts", "convex/http.ts", "convex/drives.ts", "convex/access.ts",
    "convex/auth.ts", "convex/agentAuth.ts", "convex/jobLease.ts", "convex/tenants.ts",
    "apps/agent/package.json", "packages/shared/src/index.ts"]) {
    const source = release.sources.find(source => source.path === filename);
    assert.ok(source, filename);
    assert.equal(source.sha256, source.baselineSha256, `${filename} must preserve the production baseline`);
  }
  assert.deepEqual(inventory(prepared), [...release.sources.map(source => source.path),
    "analysis-memory-release.json", "index-only-release.json"].sort());
});

test("baseline evidence is public module metadata and stays distinct from deployment readiness", () => {
  const evidence = JSON.parse(fs.readFileSync(path.join(profileDirectory, "baseline-verification.json"), "utf8"));
  assert.equal(evidence.matchingModuleCount, 53);
  assert.equal(evidence.rootModules.length, 53);
  assert.equal(new Set(evidence.rootModules.map(module => module.path)).size, 53);
  assert.equal(hash(JSON.stringify(evidence.rootModules)), evidence.moduleSetSha256);
  for (const module of evidence.rootModules) assert.deepEqual(Object.keys(module).sort(), ["environment", "hash", "path"]);
  assert.doesNotMatch(JSON.stringify(evidence), /accessToken|adminKey|tenantId|analysisError|filesScanned|mountPath|authorization/i);
  assert.equal(profile.deploymentReady, false);
  assert.equal(release.deploymentReady, false);
});

test("existing, source-contained, ancestor and redirected outputs are rejected without overwrite", () => {
  const marker = path.join(prepared, "preserve.txt");
  fs.writeFileSync(marker, "existing local output");
  for (const outputDirectory of [prepared, path.join(repository, "analysis-test-output"), path.dirname(repository)])
    assert.throws(() => prepareAnalysisMemoryBackend({ repository, outputDirectory }), /exists|outside/);
  assert.equal(fs.readFileSync(marker, "utf8"), "existing local output");
  const alias = target("source-alias");
  fs.symlinkSync(repository, alias, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => prepareAnalysisMemoryBackend({ repository, outputDirectory: path.join(alias, "never-create") }), /resolves inside/);
  assert.equal(fs.existsSync(path.join(repository, "never-create")), false);
});

test("missing output and unsupported deployment CLI flags cannot run preparation", () => {
  for (const outputDirectory of [undefined, "", 5])
    assert.throws(() => prepareAnalysisMemoryBackend({ repository, outputDirectory }), /fresh output/);
  const output = target("unsupported-cli");
  const result = spawnSync(process.execPath, [path.join(repository, "scripts/prepare-analysis-memory-backend.mjs"), "--output", output, "--deploy"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage:/);
  assert.equal(fs.existsSync(output), false);
});

test("a modified patch is rejected before any output is created", async () => {
  const f = await isolatedProfile(({ directory }) => fs.appendFileSync(path.join(directory, "analysis-memory.patch"), "tampered\n"));
  assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /modified analysis-memory profile/);
  assert.equal(fs.existsSync(f.output), false);
});

test("unknown and traversing manifest paths cannot widen the seven-file review scope", async () => {
  for (const unexpected of ["convex/http.ts", "../outside.ts"]) {
    const f = await isolatedProfile(({ manifest }) => { manifest.changedFiles[0].path = unexpected; });
    assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /exactly the seven/);
    assert.equal(fs.existsSync(f.output), false);
  }
});

test("a correctly rehashed patch touching an unlisted file is still rejected", async () => {
  const f = await isolatedProfile(({ directory, manifest }) => {
    const filename = path.join(directory, "analysis-memory.patch");
    fs.appendFileSync(filename, "diff --git a/convex/unreviewed.ts b/convex/unreviewed.ts\nnew file mode 100644\n--- /dev/null\n+++ b/convex/unreviewed.ts\n@@ -0,0 +1 @@\n+export const unwanted = true;\n");
    manifest.patchSha256 = hash(fs.readFileSync(filename));
  });
  assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /touches unexpected files/);
  assert.equal(fs.existsSync(path.join(f.output, "convex/unreviewed.ts")), false);
  assert.equal(fs.existsSync(path.join(f.output, "analysis-memory-release.json")), false);
});

test("input and output source hash mismatches never produce a release manifest", async () => {
  for (const field of ["beforeSha256", "afterSha256"]) {
    const f = await isolatedProfile(({ manifest }) => { manifest.changedFiles.find(file => file.path === "convex/scans.ts")[field] = "0".repeat(64); });
    assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /input hash mismatch|source change/);
    assert.equal(fs.existsSync(path.join(f.output, "analysis-memory-release.json")), false);
  }
});

test("tampered or internally inconsistent baseline provenance is rejected", async () => {
  const f = await isolatedProfile(({ directory }) => fs.appendFileSync(path.join(directory, "baseline-verification.json"), " "));
  assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /modified analysis-memory profile/);
  const g = await isolatedProfile(({ directory, manifest }) => {
    const filename = path.join(directory, "baseline-verification.json");
    const evidence = JSON.parse(fs.readFileSync(filename, "utf8"));
    evidence.matchingModuleCount = 52;
    fs.writeFileSync(filename, JSON.stringify(evidence));
    manifest.baselineEvidenceSha256 = hash(fs.readFileSync(filename));
  });
  assert.throws(() => g.prepare({ repository, outputDirectory: g.output }), /Invalid pinned production baseline evidence/);
  assert.equal(fs.existsSync(g.output), false);
});

test("preparing beneath another checkout preserves that checkout and excludes its environment", () => {
  const parent = target("unrelated-checkout");
  fs.mkdirSync(parent);
  execFileSync("git", ["init", "--quiet", parent]);
  const marker = path.join(parent, ".env.local");
  fs.writeFileSync(marker, "PRIVATE_TEST_MARKER=not-for-packaging\n");
  fs.mkdirSync(path.join(parent, "convex"));
  const source = path.join(parent, "convex/scans.ts");
  fs.writeFileSync(source, "parent source must remain untouched\n");
  const output = path.join(parent, "artifacts/prepared");
  prepareAnalysisMemoryBackend({ repository, outputDirectory: output });
  assert.equal(fs.readFileSync(source, "utf8"), "parent source must remain untouched\n");
  assert.equal(fs.readFileSync(marker, "utf8"), "PRIVATE_TEST_MARKER=not-for-packaging\n");
  assert.equal(fs.existsSync(path.join(output, ".env.local")), false);
});

test("direct CLI produces the same release while importing the API has no CLI side effect", () => {
  const output = target("cli-output");
  const result = spawnSync(process.execPath, [path.join(repository, "scripts/prepare-analysis-memory-backend.mjs"), "--output", output], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const reported = JSON.parse(result.stdout);
  assert.equal(reported.deploymentReady, false);
  assert.deepEqual(reported.changedFiles, expectedChanges);
  const cliRelease = JSON.parse(fs.readFileSync(path.join(output, "analysis-memory-release.json"), "utf8"));
  const { outputDirectory, ...expected } = release;
  assert.deepEqual(cliRelease, expected);
  const entry = target("import-only.mjs"), neverOutput = target("import-must-not-create");
  fs.writeFileSync(entry, `import { prepareAnalysisMemoryBackend } from ${JSON.stringify(pathToFileURL(path.join(repository, "scripts/prepare-analysis-memory-backend.mjs")).href)};\nif(typeof prepareAnalysisMemoryBackend!=="function")throw new Error("missing API");\n`);
  const imported = spawnSync(process.execPath, [entry, "--output", neverOutput], { encoding: "utf8" });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(fs.existsSync(neverOutput), false);
});


test("the prepared production artifact passes analysis and cleanup handler regressions", { timeout: 180_000 }, () => {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) if (/^(CONVEX_|NEXT_PUBLIC_|DRIVEOS_|AUTH_|RESEND_|NODE_OPTIONS$)/i.test(key)) delete environment[key];
  delete environment.NODE_TEST_CONTEXT;
  environment.DRIVEOS_TEST_BACKEND_ROOT = prepared;
  const report = execFileSync(process.execPath, ["--test", "--test-reporter=tap",
    "scripts/analysis-workspace.test.mjs", "scripts/recommendation-bounds.test.mjs",
    "rollouts/catalog-analysis-memory/tests/catalog-analysis.test.mjs",
    "rollouts/catalog-analysis-memory/tests/keep-copy-safety.test.mjs"], {
    cwd: repository, env: environment, windowsHide: true, timeout: 170_000,
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
  });
  const totals = Object.fromEntries([...report.matchAll(/^# (tests|fail|skipped|cancelled) (\d+)\r?$/gm)].map(match => [match[1], Number(match[2])]));
  assert.ok(totals.tests >= 81, "The child runner must execute the complete handler suite");
  assert.equal(totals.fail, 0);
  assert.equal(totals.skipped, 0);
  assert.equal(totals.cancelled, 0);
});
