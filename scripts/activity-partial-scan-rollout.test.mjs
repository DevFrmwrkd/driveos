import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { before, after, test } from "node:test";
import { prepareActivityPartialScanBackend } from "./prepare-activity-partial-scan-backend.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const directory = path.join(repository, "rollouts/activity-partial-scan");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const readJson = filename => JSON.parse(fs.readFileSync(filename, "utf8"));
let area, prepared, release, sequence = 0;
before(() => {
  area = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-partial-scan-profile-"));
  prepared = path.join(area, "prepared");
  release = prepareActivityPartialScanBackend({ repository, outputDirectory: prepared });
});
after(() => {
  if (!area) return;
  const resolved = fs.realpathSync(area);
  assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith("driveos-partial-scan-profile-"));
  fs.rmSync(resolved, { recursive: true, force: true });
});
function copyPreparation(destination) {
  const files = [".gitattributes", ...["activity-partial-scan", "scan-tracker", "analysis-memory", "index-only"].map(name => `scripts/prepare-${name}-backend.mjs`)];
  for (const name of ["activity-partial-scan", "scan-tracker", "catalog-analysis-memory", "catalog-index-only"])
    for (const filename of fs.readdirSync(path.join(repository, "rollouts", name)).filter(filename => /\.(json|patch)$/.test(filename)))
      files.push(`rollouts/${name}/${filename}`);
  for (const filename of files) {
    const target = path.join(destination, filename); fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(repository, filename), target);
  }
}
async function isolated(change) {
  const fixture = path.join(area, `profile-${++sequence}`); copyPreparation(fixture);
  const profile = path.join(fixture, "rollouts/activity-partial-scan"), manifestFile = path.join(profile, "manifest.json");
  const manifest = readJson(manifestFile);
  change?.({ directory: profile, manifest }); fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const module = await import(pathToFileURL(path.join(fixture, "scripts/prepare-activity-partial-scan-backend.mjs")).href);
  return { prepare: module.prepareActivityPartialScanBackend, output: path.join(area, `output-${sequence}`) };
}

test("preparation changes only convex/activityFailure.ts on the scan-tracker profile", () => {
  assert.deepEqual(release.changedFiles, ["convex/activityFailure.ts"]);
  assert.equal(release.deploymentReady, false); assert.equal(release.backendBaselineVerified, false);
  assert.equal(release.requiresFreshBaselineVerification, true); assert.equal(release.baseProfile, "scan-tracker");
  assert.equal(release.retainedFileIndexes, 5);
  const predecessor = readJson(path.join(prepared, "scan-tracker-release.json"));
  const base = new Map(predecessor.sources.map(source => [source.path, source.sha256]));
  assert.deepEqual(release.sources.map(source => source.path), [...base.keys()].sort());
  assert.deepEqual(release.sources.filter(source => source.sha256 !== base.get(source.path)).map(source => source.path), ["convex/activityFailure.ts"]);
  for (const source of release.sources) assert.equal(hash(fs.readFileSync(path.join(prepared, source.path))), source.sha256);
  // Production's withheld handlers stay exactly as deployed.
  for (const filename of ["convex/audit.ts", "convex/cleanup.ts", "convex/schema.ts", "convex/scans.ts", "convex/files.ts", "convex/http.ts"])
    assert.equal(release.sources.find(source => source.path === filename).sha256, base.get(filename), filename);
  assert.equal(fs.existsSync(path.join(prepared, "convex/activityMessage.ts")), false, "This overlay does not include analysis-timeout's files.");
  assert.throws(() => prepareActivityPartialScanBackend({ repository, outputDirectory: prepared }), /exist/);
});

test("overlay patch hash is pinned, one-file, LF-only and adds no schema or index lines", () => {
  const manifest = readJson(path.join(directory, "manifest.json"));
  const bytes = fs.readFileSync(path.join(directory, "activity-partial-scan.patch")), patch = bytes.toString("utf8");
  assert.equal(hash(bytes), manifest.patchSha256); assert.equal(bytes.includes(13), false);
  assert.deepEqual([...patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)].map(match => [match[1], match[2]]), [["convex/activityFailure.ts", "convex/activityFailure.ts"]]);
  assert.equal(manifest.changedFiles.length, 1);
  assert.equal(patch.split("\n").some(line => /^[+-]/.test(line) && /\.index\(|defineTable|defineSchema|convex\/schema/.test(line)), false);
  const tracker = readJson(path.join(repository, "rollouts/scan-tracker/manifest.json"));
  assert.equal(manifest.baseProfilePatchSha256, tracker.patchSha256);
  assert.equal(manifest.changedFiles[0].beforeSha256, tracker.changedFiles.find(file => file.path === "convex/activityFailure.ts").afterSha256);
  // The overlay must be exactly this checkout's backend source (LF-normalized).
  const source = fs.readFileSync(path.join(repository, "convex/activityFailure.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.equal(hash(source), manifest.changedFiles[0].afterSha256, "Regenerate the patch and hashes after editing convex/activityFailure.ts.");
});

test("analysis-timeout does not touch convex/activityFailure.ts, so the two overlays compose in either order", () => {
  const timeout = readJson(path.join(repository, "rollouts/analysis-timeout/manifest.json"));
  assert.equal(timeout.baseProfile, "scan-tracker");
  assert.equal(timeout.changedFiles.some(file => file.path === "convex/activityFailure.ts"), false);
  assert.doesNotMatch(fs.readFileSync(path.join(repository, "rollouts/analysis-timeout/analysis-timeout.patch"), "utf8"), /^diff --git a\/convex\/activityFailure\.ts /m);
});

test("a modified patch, manifest scope or hash fails before producing a release manifest", async () => {
  {
    const f = await isolated(({ directory: profile }) => fs.appendFileSync(path.join(profile, "activity-partial-scan.patch"), " "));
    assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /modified activity-partial-scan profile/);
    assert.equal(fs.existsSync(f.output), false);
  }
  for (const change of [
    ({ manifest }) => { manifest.changedFiles[0].path = "convex/audit.ts"; },
    ({ manifest }) => { manifest.changedFiles.push({ ...manifest.changedFiles[0], path: "convex/schema.ts" }); },
  ]) {
    const f = await isolated(change);
    assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /exactly convex\/activityFailure\.ts/);
    assert.equal(fs.existsSync(f.output), false);
  }
  for (const change of [({ manifest }) => { manifest.deploymentReady = true; }, ({ manifest }) => { manifest.baseProfile = "analysis-timeout"; }]) {
    const f = await isolated(change);
    assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /modified activity-partial-scan profile/);
    assert.equal(fs.existsSync(f.output), false);
  }
  {
    const f = await isolated(({ directory: profile, manifest }) => {
      const patch = path.join(profile, "activity-partial-scan.patch");
      fs.appendFileSync(patch, "diff --git a/convex/unreviewed.ts b/convex/unreviewed.ts\nnew file mode 100644\n--- /dev/null\n+++ b/convex/unreviewed.ts\n@@ -0,0 +1 @@\n+export const unreviewed = true;\n");
      manifest.patchSha256 = hash(fs.readFileSync(patch));
    });
    assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /unexpected files or modes/);
    assert.equal(fs.existsSync(f.output), false);
  }
  for (const key of ["beforeSha256", "afterSha256"]) {
    const f = await isolated(({ manifest }) => { manifest.changedFiles[0][key] = "0".repeat(64); });
    assert.throws(() => f.prepare({ repository, outputDirectory: f.output }), /input hash mismatch|prepared source change/);
    assert.equal(fs.existsSync(path.join(f.output, "activity-partial-scan-release.json")), false);
  }
});

test("CLI rejects deployment flags and checkout-contained output without changing the checkout", () => {
  const output = path.join(area, "unsupported-cli");
  const child = spawnSync(process.execPath, [path.join(repository, "scripts/prepare-activity-partial-scan-backend.mjs"), "--output", output, "--deploy"], { encoding: "utf8", windowsHide: true });
  assert.equal(child.status, 1); assert.match(child.stderr, /Usage:/); assert.equal(fs.existsSync(output), false);
  assert.throws(() => prepareActivityPartialScanBackend({ repository, outputDirectory: path.join(repository, "never-prepare-here") }), /outside/);
  assert.equal(fs.existsSync(path.join(repository, "never-prepare-here")), false);
});

test("the prepared scan-tracker source passes every partial scan backend regression", { timeout: 60_000 }, () => {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) if (/^(CONVEX_|NEXT_PUBLIC_|DRIVEOS_|AUTH_|RESEND_|NODE_OPTIONS$)/i.test(key)) delete environment[key];
  delete environment.NODE_TEST_CONTEXT;
  environment.DRIVEOS_TEST_BACKEND_ROOT = prepared;
  // The scan-tracker profile has no activityMessage.ts, so only this group applies.
  const output = execFileSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern=partial scan", "scripts/activity-failure-backend.test.mjs"], {
    cwd: repository, env: environment, windowsHide: true, timeout: 50_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 2 * 1024 ** 2,
  });
  const totals = Object.fromEntries([...output.matchAll(/^# (tests|pass|fail|skipped|cancelled) (\d+)\r?$/gm)].map(match => [match[1], Number(match[2])]));
  assert.equal(totals.pass, 8, "All eight partial scan cases must execute against the composed handlers");
  assert.equal(totals.fail, 0); assert.equal(totals.cancelled, 0);
});
