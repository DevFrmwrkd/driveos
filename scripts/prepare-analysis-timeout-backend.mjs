// Prepare only: preserve the exact deployed 1.2.6 backend and overlay this
// task's Activity wording and bounded analysis coordinator. No service calls.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { prepareScanTrackerBackend } from "./prepare-scan-tracker-backend.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const profileDirectory = path.join(repositoryRoot, "rollouts/analysis-timeout");
const changedPaths = ["convex/activityMessage.ts", "convex/analysisRunner.ts", "convex/analysisWorkspace.ts", "convex/audit.ts",
  "convex/catalogAnalysis.ts", "convex/jobUtils.ts", "convex/scans.ts", "convex/schema.ts"];
const newPaths = new Set(["convex/activityMessage.ts", "convex/analysisRunner.ts"]);
const basePatch = "31ce270305b4b157c256cc85f828dd5d8d1dcba5a7fb0b391bd108aa2a5c8b92";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = filename => hash(fs.readFileSync(filename));
const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function git(directory, args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  env.GIT_CEILING_DIRECTORIES = path.dirname(directory);
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: directory, env, windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 ** 2 });
}
function inventory(root) {
  const files = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(filename);
      else if (entry.isFile()) files.push(path.relative(root, filename).split(path.sep).join("/"));
      else throw new Error("Prepared artifacts cannot contain links or special files");
    }
  }
  visit(root); return files.sort();
}
export function prepareAnalysisTimeoutBackend({ outputDirectory, repository = repositoryRoot } = {}) {
  const profile = JSON.parse(fs.readFileSync(path.join(profileDirectory, "manifest.json"), "utf8"));
  const patchPath = path.join(profileDirectory, "analysis-timeout.patch"), patch = fs.readFileSync(patchPath);
  const evidenceBytes = fs.readFileSync(path.join(profileDirectory, "baseline-verification.json"));
  const evidence = JSON.parse(evidenceBytes);
  if (profile.formatVersion !== 1 || profile.name !== "analysis-timeout" || profile.baseProfile !== "scan-tracker" ||
      profile.baseProfilePatchSha256 !== basePatch || profile.deploymentReady !== false || profile.requiresFreshBaselineVerification !== true ||
      profile.taskBaseCommit !== "1cb0e91781390d6cc836c12090704fd8b114d4a7" || !isHash(profile.patchSha256) ||
      hash(patch) !== profile.patchSha256 || patch.includes(13) || hash(evidenceBytes) !== profile.baselineEvidenceSha256)
    throw new Error("Invalid or modified analysis-timeout profile");
  if (!Array.isArray(profile.changedFiles) || !same(profile.changedFiles.map(file => file.path), changedPaths) ||
      profile.changedFiles.some(file => !isHash(file.afterSha256) || (newPaths.has(file.path) ? file.beforeSha256 !== null : !isHash(file.beforeSha256))))
    throw new Error("The analysis-timeout profile must change exactly the eight reviewed files");
  if (evidence.formatVersion !== 1 || evidence.scope !== "production root module metadata only" ||
      evidence.baseProfile !== "scan-tracker" || evidence.baseProfilePatchSha256 !== basePatch ||
      evidence.baselineReleaseSourceCommit !== "9218c81d89b892e13a159664610157b66b3ec21b" ||
      evidence.rootModuleCount !== 57 || evidence.rootModules?.length !== 57 || new Set(evidence.rootModules.map(module => module.path)).size !== 57 ||
      evidence.rootModules.some(module => !isHash(module.hash) || module.environment !== "isolate") ||
      evidence.moduleSetSha256 !== hash(JSON.stringify(evidence.rootModules)) || !isHash(evidence.schemaSha256) ||
      evidence.requiresFreshVerification !== true || evidence.catalogRowsRead !== 0 || evidence.fullExports !== 0 || evidence.productionDocumentMutationsByVerification !== 0)
    throw new Error("Invalid pinned 57-module production baseline evidence");
  const patchNames = git(repository, ["apply", "--numstat", "-z", patchPath]).toString("utf8").split("\0").filter(Boolean)
    .map(line => line.slice(line.lastIndexOf("\t") + 1)).sort();
  if (!same(patchNames, changedPaths) || /^(?:old mode|new mode|deleted file mode|rename from|copy from) /m.test(patch.toString("utf8")))
    throw new Error("The analysis-timeout patch touches unexpected files or modes");
  // The predecessor rejects existing/related/redirected outputs and extracts
  // pinned historical blobs. Working-tree environments and dependencies stay out.
  const base = prepareScanTrackerBackend({ outputDirectory, repository });
  if (base.profile !== "scan-tracker" || base.patchSha256 !== basePatch) throw new Error("Production baseline lineage mismatch");
  const output = fs.realpathSync(base.outputDirectory), before = new Map(base.sources.map(file => [file.path, file]));
  for (const file of profile.changedFiles) {
    const existing = before.get(file.path);
    if (file.beforeSha256 === null ? existing || fs.existsSync(path.join(output, file.path)) :
        !existing || existing.sha256 !== file.beforeSha256 || digest(path.join(output, file.path)) !== file.beforeSha256)
      throw new Error(`Analysis-timeout input hash mismatch: ${file.path}`);
  }
  git(output, ["apply", "--check", patchPath]); git(output, ["apply", patchPath]);
  const sourceNames = [...before.keys(), ...newPaths].sort();
  const predecessorManifests = ["analysis-memory-release.json", "index-only-release.json", "scan-tracker-release.json"];
  if (!same(inventory(output), [...sourceNames, ...predecessorManifests].sort())) throw new Error("Unexpected prepared file inventory");
  const expected = new Map(profile.changedFiles.map(file => [file.path, file.afterSha256]));
  const sources = sourceNames.map(filename => {
    const actual = digest(path.join(output, filename));
    if (actual !== (expected.get(filename) ?? before.get(filename)?.sha256)) throw new Error(`Unexpected prepared source change: ${filename}`);
    return { path: filename, baselineSha256: before.get(filename)?.sha256 ?? null, sha256: actual };
  });
  const release = { formatVersion: 1, profile: profile.name, taskBaseCommit: profile.taskBaseCommit,
    baseProfile: base.profile, baseProfilePatchSha256: base.patchSha256, patchSha256: profile.patchSha256,
    deploymentReady: false, backendBaselineVerified: false, requiresFreshBaselineVerification: true,
    baselineObservation: { verifiedAt: evidence.verifiedAt, rootModuleCount: 57, moduleSetSha256: evidence.moduleSetSha256,
      schemaSha256: evidence.schemaSha256, evidenceSha256: profile.baselineEvidenceSha256, requiresFreshVerification: true },
    changedFiles: changedPaths, retainedFileIndexes: base.retainedFileIndexes, sources };
  fs.writeFileSync(path.join(output, "analysis-timeout-release.json"), JSON.stringify(release, null, 2) + "\n", { flag: "wx" });
  return { ...release, outputDirectory: output };
}
function invokedAsMain() {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (invokedAsMain()) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== "--output")
      throw new Error("Usage: node scripts/prepare-analysis-timeout-backend.mjs --output <new-directory>");
    const result = prepareAnalysisTimeoutBackend({ outputDirectory: process.argv[3] });
    console.log(JSON.stringify({ outputDirectory: result.outputDirectory, changedFiles: result.changedFiles, deploymentReady: false, backendBaselineVerified: false }, null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
