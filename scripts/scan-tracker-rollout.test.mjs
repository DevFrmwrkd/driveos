import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { prepareScanTrackerBackend } from "./prepare-scan-tracker-backend.mjs";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

test("scan tracker composes exactly nine reviewed files onto the production profile", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-tracker-rollout-"));
  try {
    const output = path.join(temporary, "candidate");
    const result = prepareScanTrackerBackend({ outputDirectory: output });
    assert.equal(result.deploymentReady, false);
    assert.equal(result.backendBaselineVerified, false);
    assert.equal(result.retainedFileIndexes, 5);
    const base = JSON.parse(fs.readFileSync(path.join(output, "analysis-memory-release.json")));
    const changed = result.sources.filter(file => file.sha256 !== base.sources.find(previous => previous.path === file.path)?.sha256);
    assert.deepEqual(changed.map(file => file.path), result.changedFiles);
    for (const file of result.sources) assert.equal(hash(fs.readFileSync(path.join(output, file.path))), file.sha256);
    // Preserve withheld ownership/upload/HTTP/restore behavior and the working
    // paged analyzer. A whole-main copy would fail these baseline hash checks.
    for (const filename of ["convex/files.ts", "convex/agentAuth.ts", "convex/retention.ts", "convex/crons.ts", "convex/recommendations.ts"])
      assert.equal(result.sources.find(file => file.path === filename).sha256, base.sources.find(file => file.path === filename).sha256);
    const cleanup = fs.readFileSync(path.join(output, "convex/cleanup.ts"), "utf8");
    assert.ok(!cleanup.includes('from "./duplicateResolution"'));
    assert.ok(!cleanup.includes('import { requestRestoreAnalysis }'));
    assert.throws(() => prepareScanTrackerBackend({ outputDirectory: output }), /exist/i);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test("tracker overlay source and patch hashes are pinned, with no schema indexes", () => {
  const directory = path.join(root, "rollouts/scan-tracker");
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json")));
  const patch = fs.readFileSync(path.join(directory, "scan-tracker.patch"), "utf8");
  assert.equal(hash(patch), manifest.patchSha256);
  assert.equal(manifest.changedFiles.length, 9);
  assert.equal(manifest.productionBaseline.moduleCount, 55);
  assert.ok(!patch.split("\n").some(line => line.startsWith("+") && /\.index\(/.test(line)));
});
