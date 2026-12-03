// Reproduce the isolated production analysis fix without contacting Convex,
// loading credentials, installing dependencies, or running app functions.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { prepareIndexOnlyBackend } from "./prepare-index-only-backend.mjs";

const sourceRepository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const profileDirectory = path.join(sourceRepository, "rollouts/catalog-analysis-memory");
const changedPaths = [
  "convex/analysisWorkspace.ts", "convex/catalogAnalysis.ts", "convex/cleanup.ts",
  "convex/duplicates.ts", "convex/recommendations.ts", "convex/scans.ts", "convex/schema.ts",
];
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = filename => sha256(fs.readFileSync(filename));
const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function git(directory, args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  env.GIT_CEILING_DIRECTORIES = path.dirname(directory);
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd: directory, env, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function inventory(root) {
  const files = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(filename);
      else if (entry.isFile()) files.push(path.relative(root, filename).split(path.sep).join("/"));
      else throw new Error("An analysis release cannot contain links or special files");
    }
  }
  visit(root);
  return files.sort();
}

export function prepareAnalysisMemoryBackend({ outputDirectory, repository = sourceRepository } = {}) {
  const profile = JSON.parse(fs.readFileSync(path.join(profileDirectory, "manifest.json"), "utf8"));
  const patchPath = path.join(profileDirectory, "analysis-memory.patch");
  const patch = fs.readFileSync(patchPath);
  const evidencePath = path.join(profileDirectory, "baseline-verification.json");
  const evidenceBytes = fs.readFileSync(evidencePath);
  const evidence = JSON.parse(evidenceBytes);
  if (profile.formatVersion !== 1 || profile.name !== "catalog-analysis-memory" ||
      profile.deploymentReady !== false || profile.requiresFreshBaselineVerification !== true ||
      !/^[a-f0-9]{40}$/.test(profile.baseCommit) || !isHash(profile.patchSha256) ||
      sha256(patch) !== profile.patchSha256 || patch.includes(13) ||
      sha256(evidenceBytes) !== profile.baselineEvidenceSha256)
    throw new Error("Invalid or modified analysis-memory profile");
  if (!Array.isArray(profile.changedFiles) ||
      !same(profile.changedFiles.map(file => file.path).sort(), changedPaths) ||
      profile.changedFiles.some(file => !isHash(file.afterSha256) ||
        (file.path === "convex/analysisWorkspace.ts" ? file.beforeSha256 !== null : !isHash(file.beforeSha256))))
    throw new Error("The analysis-memory profile must change exactly the seven reviewed analysis files");
  if (evidence.formatVersion !== 1 || evidence.baseCommit !== profile.baseCommit ||
      evidence.baseProfilePatchSha256 !== profile.baseProfilePatchSha256 ||
      evidence.scope !== "production root modules only" || evidence.sdkVersion !== "1.40.0" ||
      evidence.matchingModuleCount !== 53 || !Array.isArray(evidence.rootModules) ||
      evidence.rootModules.length !== 53 || new Set(evidence.rootModules.map(module => module.path)).size !== 53 ||
      evidence.rootModules.some(module => !isHash(module.hash) || module.environment !== "isolate") ||
      evidence.moduleSetSha256 !== sha256(JSON.stringify(evidence.rootModules)))
    throw new Error("Invalid pinned production baseline evidence");

  // The base preparer rejects existing, related or redirected output paths and
  // extracts only pinned Git blobs, never working-tree environments or data.
  const base = prepareIndexOnlyBackend({ outputDirectory, repository });
  const output = fs.realpathSync(base.outputDirectory);
  if (base.baseCommit !== profile.baseCommit || base.patchSha256 !== profile.baseProfilePatchSha256)
    throw new Error("Analysis-memory baseline lineage mismatch");
  const before = new Map(base.sources.map(file => [file.path, file]));
  for (const file of profile.changedFiles) {
    const existing = before.get(file.path);
    if (file.beforeSha256 === null ? existing || fs.existsSync(path.join(output, file.path)) :
        !existing || existing.sha256 !== file.beforeSha256 || digest(path.join(output, file.path)) !== file.beforeSha256)
      throw new Error(`Analysis-memory input hash mismatch: ${file.path}`);
  }
  const patchPaths = git(output, ["apply", "--numstat", "-z", patchPath]).toString("utf8")
    .split("\0").filter(Boolean).map(line => line.slice(line.lastIndexOf("\t") + 1)).sort();
  if (!same(patchPaths, changedPaths)) throw new Error("The analysis-memory patch touches unexpected files");
  git(output, ["apply", "--check", patchPath]);
  git(output, ["apply", patchPath]);
  const names = [...before.keys(), "convex/analysisWorkspace.ts", "index-only-release.json"].sort();
  if (!same(inventory(output), names)) throw new Error("Unexpected analysis release file inventory");
  const expected = new Map(profile.changedFiles.map(file => [file.path, file.afterSha256]));
  const sources = names.filter(filename => filename !== "index-only-release.json").map(filename => {
    const actual = digest(path.join(output, filename));
    if (actual !== (expected.get(filename) ?? before.get(filename)?.sha256))
      throw new Error(`Unexpected analysis release source change: ${filename}`);
    return { path: filename, baselineSha256: before.get(filename)?.sha256 ?? null, sha256: actual };
  });
  const release = {
    formatVersion: 1, profile: profile.name, baseCommit: base.baseCommit,
    baseProfile: base.profile, baseProfilePatchSha256: base.patchSha256,
    // A recorded comparison is provenance. Preparation does not perform a
    // fresh production comparison, runtime validation or deployment approval.
    deploymentReady: false, backendBaselineVerified: false,
    baselineObservation: {
      observedAt: evidence.observedAt, scope: evidence.scope,
      matchingModuleCount: evidence.matchingModuleCount,
      moduleSetSha256: evidence.moduleSetSha256, evidenceSha256: profile.baselineEvidenceSha256,
      requiresFreshVerification: true,
    },
    changedFiles: changedPaths, patchSha256: profile.patchSha256,
    retainedFileIndexes: base.retainedFileIndexes, sources,
  };
  fs.writeFileSync(path.join(output, "analysis-memory-release.json"), `${JSON.stringify(release, null, 2)}\n`, { flag: "wx" });
  return { ...release, outputDirectory: output };
}

function invokedAsMain() {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (invokedAsMain()) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== "--output")
      throw new Error("Usage: node scripts/prepare-analysis-memory-backend.mjs --output <new-directory>");
    const result = prepareAnalysisMemoryBackend({ outputDirectory: args[1] });
    console.log(JSON.stringify({ outputDirectory: result.outputDirectory, baseCommit: result.baseCommit,
      changedFiles: result.changedFiles, deploymentReady: false, backendBaselineVerified: false }, null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
