// Requires the fresh anonymous loopback backend prepared by the runner.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const app = process.env.DRIVEOS_TEST_ANALYSIS_FIXTURE;
assert.ok(app && path.isAbsolute(app));
const config = JSON.parse(fs.readFileSync(path.join(app, ".convex/local/default/config.json"), "utf8"));
assert.equal(config.deploymentName, "anonymous-agent");
const url = process.env.DRIVEOS_TEST_URL;
assert.equal(url, `http://127.0.0.1:${config.ports.cloud}`);
const client = new ConvexHttpClient(url, { logger: false });
const admin = new ConvexHttpClient(url, { logger: false }); admin.setAdminAuth(config.adminKey);
const signed = await client.action(anyApi.auth.signIn, { provider: "password", params: {
  flow: "signUp", email: `qa-analysis-memory-${Date.now()}@driveos.test`, password: "DriveOS-local-QA-2026!",
  name: "Synthetic memory QA", orgName: "DriveOS Scan Analysis QA",
} });
assert.ok(signed.tokens?.token); client.setAuth(signed.tokens.token);
const context = await client.query(anyApi.tenants.currentContext, {});
assert.ok(context?.tenant?.id);
const tenantId = context.tenant.id;
let metadataBytes = 0;
const count = 6000, began = Date.now();
for (let offset = 0; offset < count; offset += 12) {
  let seeded;
  for (let attempt = 0; ; attempt++) {
    try {
      seeded = await admin.mutation(anyApi.qaScanAnalysisReview.seedMemoryPage, { tenantId, offset, count: Math.min(12, count - offset) });
      break;
    } catch (error) {
      // The local backend enforces write throughput too. Only retry an explicit
      // pre-execution throughput rejection, never an uncertain transport error.
      if (attempt >= 8 || !String(error).includes('"code":"TooManyWrites"')) throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  metadataBytes += seeded.metadataBytes;
  await new Promise(resolve => setTimeout(resolve, 100));
}
assert.ok(metadataBytes > 64 * 1024 * 1024, "Full file metadata must exceed the Convex JS heap limit");
assert.equal((await client.mutation(anyApi.scans.requestAnalysis, {})).scheduled, true);
let status;
const deadline = Date.now() + 300_000;
do {
  status = await client.query(anyApi.scans.analysisStatus, {});
  assert.notEqual(status.status, "failed", status.error);
  if (status.status === "completed" && status.catalogCurrent) break;
  await new Promise(resolve => setTimeout(resolve, 200));
} while (Date.now() < deadline);
assert.equal(status.status, "completed", JSON.stringify(status));
assert.equal(status.catalogCurrent, true);
assert.deepEqual(await client.query(anyApi.duplicates.list, {}), []);
const recommendations = await client.query(anyApi.recommendations.list, {});
const cache = recommendations.find(row => row.type === "delete_cache");
assert.ok(cache);
assert.equal(cache.affectedFileIds.length, 4000);
assert.equal(new Set(cache.affectedFileIds).size, 4000);
assert.equal(cache.affectedBytes, 4000 * 4096, "Space estimate must match selected files");
assert.match(cache.explanation, /remaining files can be reviewed/);
assert.deepEqual(await client.query(anyApi.cleanup.listJobs, {}), []);
for (const reference of [anyApi.duplicates.runDuplicateDetection, anyApi.recommendations.generateRecommendations]) {
  await assert.rejects(admin.action(reference, { tenantId, maxFiles: 100 }), /explicit analysis limit of 100/);
  assert.deepEqual(await client.query(anyApi.recommendations.list, {}), recommendations,
    "A collection budget failure must preserve existing published recommendations");
  assert.equal((await client.query(anyApi.scans.analysisStatus, {})).catalogCurrent, true);
}
const gcDeadline = Date.now() + 60_000;
let scratch;
do {
  scratch = await admin.query(anyApi.qaScanAnalysisReview.scratchCounts, { tenantId });
  if (scratch.workspaces === 0) break;
  await new Promise(resolve => setTimeout(resolve, 200));
} while (Date.now() < gcDeadline);
assert.deepEqual(scratch, { workspaces: 0, nonemptyWorkspaces: 0 });
const summary = { status: "passed", count, metadataBytes, selectedCacheFiles: cache.affectedFileIds.length,
  scratch, explicitBudgetFailuresPreserveResults: true, elapsedSeconds: (Date.now() - began) / 1000, productionAccess: false };
fs.writeFileSync(path.join(process.env.DRIVEOS_TEST_DIRECTORY, "memory-summary.json"), JSON.stringify(summary, null, 2) + "\n");
process.stdout.write(`PASS bounded-memory scheduled analysis: ${count} unique hashes, ${(metadataBytes / 1024 ** 2).toFixed(1)} MiB file metadata; 4000 selected IDs; scratch removed\n`);
