// Prepare an isolated backend release candidate. This command never contacts
// Convex, installs dependencies, selects a deployment, or runs app functions.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const sourceRepository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const profileDirectory = path.join(sourceRepository, "rollouts", "catalog-index-only");
const extractionPaths = ["convex", "packages/shared", "package.json", "package-lock.json",
  "apps/agent/package.json", "apps/desktop/package.json", "apps/web/package.json"];
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = filename => sha256(fs.readFileSync(filename));
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
};

function git(repository, args) {
  // Do not let an inherited Git worktree/index override redirect this local
  // preparation to another checkout. No network Git operation is supported.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  // Git ignores a ceiling equal to cwd. Stop before checking the parent so
  // applying a patch in a fresh directory cannot discover another checkout.
  env.GIT_CEILING_DIRECTORIES = path.dirname(repository);
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd: repository, env, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function safeRelativePath(filename) {
  if (!filename || filename.includes("\\") || filename.includes("\0") || path.posix.isAbsolute(filename) ||
      filename.split("/").some(part => part === ".." || part === "." || !part))
    throw new Error("Unsafe path in pinned source tree");
  return filename;
}

export function prepareIndexOnlyBackend({ outputDirectory, repository = sourceRepository } = {}) {
  if (typeof outputDirectory !== "string" || !outputDirectory.trim()) throw new Error("A fresh output directory is required");
  repository = fs.realpathSync(repository);
  const output = path.resolve(outputDirectory);
  if (inside(repository, output) || inside(output, repository)) throw new Error("Output must be outside the source checkout");
  if (fs.existsSync(output)) throw new Error("Output already exists; preparation never overwrites a directory");
  const parent = path.dirname(output);
  fs.mkdirSync(parent, { recursive: true });
  const resolvedParent = fs.realpathSync(parent);
  const resolvedOutput = path.join(resolvedParent, path.basename(output));
  if (inside(repository, resolvedOutput) || inside(resolvedOutput, repository)) throw new Error("Output resolves inside the source checkout");
  const profile = JSON.parse(fs.readFileSync(path.join(profileDirectory, "manifest.json"), "utf8"));
  const patch = fs.readFileSync(path.join(profileDirectory, "index-only.patch"));
  if (profile.formatVersion !== 1 || !/^[a-f0-9]{40}$/.test(profile.baseCommit) ||
      sha256(patch) !== profile.patchSha256 || profile.deploymentReady !== false)
    throw new Error("Invalid or modified index-only profile");
  const changes = ["convex/scans.ts", "convex/schema.ts", "convex/tenants.ts"];
  if (JSON.stringify(profile.changedFiles.map(file => file.path).sort()) !== JSON.stringify(changes))
    throw new Error("The index-only profile must change exactly schema, scans and tenants");
  if (JSON.stringify(profile.extractionPaths) !== JSON.stringify(extractionPaths))
    throw new Error("Unexpected extraction paths in the index-only profile");
  const commit = git(repository, ["rev-parse", "--verify", `${profile.baseCommit}^{commit}`]).toString("utf8").trim();
  if (commit !== profile.baseCommit) throw new Error("Pinned baseline commit is unavailable");
  const names = git(repository, ["ls-tree", "-r", "-z", "--name-only", commit, "--", ...profile.extractionPaths])
    .toString("utf8").split("\0").filter(Boolean).map(safeRelativePath);
  const blobs = new Map(names.map(filename => [filename, git(repository, ["show", `${commit}:${filename}`])]));
  for (const file of profile.changedFiles) if (!blobs.has(file.path) || sha256(blobs.get(file.path)) !== file.beforeSha256)
    throw new Error(`Pinned baseline mismatch: ${file.path}`);
  // All source comes from commit objects, never working-tree .env/.convex or
  // dependency folders. The allowlist includes workspace manifests so npm ci
  // can resolve the original locked dependency graph in the isolated app.
  for (const name of names) if (name.split("/").some(part => part === ".convex" || part === "node_modules" || part === ".env" || part.startsWith(".env.")))
    throw new Error("A linked configuration or environment file cannot be packaged");
  fs.mkdirSync(output, { recursive: false });
  const sources = [];
  for (const [filename, bytes] of blobs) {
    const target = path.join(output, filename);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: "wx" });
    sources.push({ path: filename, baselineSha256: sha256(bytes) });
  }
  // Git apply outside a repository only patches this fresh directory. Both the
  // input and output hashes are pinned, and every copied file is checked below.
  const patchPath = path.join(profileDirectory, "index-only.patch");
  git(output, ["apply", "--check", patchPath]);
  git(output, ["apply", patchPath]);
  const actualNames = [];
  function inventory(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) inventory(filename);
      else if (entry.isFile()) actualNames.push(path.relative(output, filename).split(path.sep).join("/"));
      else throw new Error("A release candidate cannot contain symlinks or special files");
    }
  }
  inventory(output);
  if (JSON.stringify(actualNames.sort()) !== JSON.stringify([...names].sort()))
    throw new Error("The patch added or removed an unexpected release file");
  const expected = new Map(profile.changedFiles.map(file => [file.path, file.afterSha256]));
  for (const source of sources) {
    source.sha256 = digest(path.join(output, source.path));
    if (source.sha256 !== (expected.get(source.path) ?? source.baselineSha256))
      throw new Error(`Unexpected release-candidate change: ${source.path}`);
  }
  const release = {
    formatVersion: 1, profile: profile.name, baseCommit: commit,
    backendBaselineVerified: false, deploymentReady: false,
    baselineStatus: profile.baselineStatus,
    changedFiles: [...expected.keys()].sort(), removedIndexes: profile.removedIndexes,
    retainedFileIndexes: profile.retainedFileIndexes, patchSha256: profile.patchSha256, sources,
  };
  fs.writeFileSync(path.join(output, "index-only-release.json"), `${JSON.stringify(release, null, 2)}\n`, { flag: "wx" });
  return { ...release, outputDirectory: output };
}

function invokedAsMain() {
  if (!process.argv[1]) return false;
  // Node resolves the module URL through symlinks/junctions, while argv may
  // retain the caller's alias. Compare the same canonical paths on both sides.
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (invokedAsMain()) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== "--output") throw new Error("Usage: node scripts/prepare-index-only-backend.mjs --output <new-directory>");
    const result = prepareIndexOnlyBackend({ outputDirectory: args[1] });
    console.log(JSON.stringify({ outputDirectory: result.outputDirectory, baseCommit: result.baseCommit,
      changedFiles: result.changedFiles, deploymentReady: false, backendBaselineVerified: false }, null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
