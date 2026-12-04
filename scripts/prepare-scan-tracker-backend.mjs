// Pure local composition: preserve the verified production backend and apply
// only PR 78's nine-file feature overlay. Never loads credentials or deploys.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { prepareAnalysisMemoryBackend } from "./prepare-analysis-memory-backend.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const profileDirectory = path.join(repositoryRoot, "rollouts/scan-tracker");
const paths = ["convex/activityFailure.ts", "convex/audit.ts", "convex/cleanup.ts", "convex/drives.ts",
  "convex/duplicates.ts", "convex/http.ts", "convex/jobUtils.ts", "convex/scans.ts", "convex/schema.ts"];
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const digest = filename => hash(fs.readFileSync(filename));
function git(directory, args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  env.GIT_CEILING_DIRECTORIES = path.dirname(directory);
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd: directory, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 ** 2,
  });
}
export function prepareScanTrackerBackend({ outputDirectory, repository = repositoryRoot } = {}) {
  const profile = JSON.parse(fs.readFileSync(path.join(profileDirectory, "manifest.json"), "utf8"));
  const patchPath = path.join(profileDirectory, "scan-tracker.patch"), patch = fs.readFileSync(patchPath);
  if (profile.formatVersion !== 1 || profile.name !== "scan-tracker" || profile.baseProfile !== "catalog-analysis-memory" ||
      profile.deploymentReady !== false || profile.requiresFreshBaselineVerification !== true ||
      profile.sourceCommit !== "672ecc1371e0a6b0f9c587bcfb746fc0a3d96425" ||
      hash(patch) !== profile.patchSha256 || patch.includes(13) ||
      !same(profile.changedFiles.map(file => file.path), paths)) throw new Error("Invalid scan-tracker profile");
  const base = prepareAnalysisMemoryBackend({ outputDirectory, repository });
  if (base.patchSha256 !== profile.baseProfilePatchSha256) throw new Error("Analysis baseline lineage mismatch");
  const output = fs.realpathSync(base.outputDirectory), before = new Map(base.sources.map(file => [file.path, file]));
  for (const file of profile.changedFiles) {
    const existing = before.get(file.path);
    if (file.beforeSha256 === null ? existing || fs.existsSync(path.join(output, file.path)) :
        !existing || existing.sha256 !== file.beforeSha256 || digest(path.join(output, file.path)) !== file.beforeSha256)
      throw new Error(`Scan-tracker input hash mismatch: ${file.path}`);
  }
  const patchPaths = git(output, ["apply", "--numstat", "-z", patchPath]).toString("utf8").split("\0").filter(Boolean)
    .map(line => line.slice(line.lastIndexOf("\t") + 1)).sort();
  if (!same(patchPaths, paths)) throw new Error("Unexpected scan-tracker patch scope");
  git(output, ["apply", "--check", patchPath]);
  git(output, ["apply", patchPath]);
  const expected = new Map(profile.changedFiles.map(file => [file.path, file.afterSha256]));
  const sources = [...before.keys(), "convex/activityFailure.ts"].sort().map(filename => {
    const actual = digest(path.join(output, filename));
    if (actual !== (expected.get(filename) ?? before.get(filename)?.sha256)) throw new Error(`Unexpected source change: ${filename}`);
    return { path: filename, baselineSha256: before.get(filename)?.sha256 ?? null, sha256: actual };
  });
  const release = { formatVersion: 1, profile: profile.name, baseProfile: profile.baseProfile,
    baseProfilePatchSha256: profile.baseProfilePatchSha256, sourceCommit: profile.sourceCommit, patchSha256: profile.patchSha256,
    deploymentReady: false, backendBaselineVerified: false, productionBaseline: profile.productionBaseline,
    changedFiles: paths, retainedFileIndexes: base.retainedFileIndexes, sources };
  fs.writeFileSync(path.join(output, "scan-tracker-release.json"), JSON.stringify(release, null, 2) + "\n", { flag: "wx" });
  return { ...release, outputDirectory: output };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== "--output")
      throw new Error("Usage: node scripts/prepare-scan-tracker-backend.mjs --output <new-directory>");
    const result = prepareScanTrackerBackend({ outputDirectory: process.argv[3] });
    console.log(JSON.stringify({ outputDirectory: result.outputDirectory, changedFiles: result.changedFiles,
      deploymentReady: false, backendBaselineVerified: false }, null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
