import assert from "node:assert/strict";
import test from "node:test";
import { withEnv } from "./lib/convex-harness.mjs";
import { DEPLOYMENT, setup, TURSO_MODE_ENV } from "./lib/turso-fixture.mjs";

// The four production safeguards (convex/filesStoreConfig.ts isNonProdDeployment):
// the purge's 7-day minimum, the purge's backup reference (check 9), the
// synthetic dev seed and measureWrites are relaxed only on the dev deployment
// and loopback backends. Any other deployment, or no readable URL, is production.
const PROD_LIKE = [
  ["a custom domain", "https://api.driveos.example"],
  ["another convex.cloud deployment", "https://happy-otter-123.convex.cloud"],
  ["production", "https://determined-anaconda-827.convex.cloud"],
  ["the dev name under another domain", `https://${DEPLOYMENT}.convex.cloud.driveos.example`],
  ["the dev name as a subdomain", `https://x.${DEPLOYMENT}.convex.cloud`],
  ["the dev name on another port", `https://${DEPLOYMENT}.convex.cloud:8443`],
  ["the dev host as userinfo", `https://${DEPLOYMENT}.convex.cloud@api.driveos.example`],
  ["the dev site URL", `https://${DEPLOYMENT}.convex.site`],
  ["no URL", undefined],
  ["an empty URL", ""],
  ["an unreadable URL", "not a url"],
];
const NON_PROD = [
  ["the dev deployment", `https://${DEPLOYMENT}.convex.cloud`],
  ["a loopback backend", "http://127.0.0.1:3210"],
  ["localhost", "http://localhost:3210"],
  ["IPv6 loopback", "http://[::1]:3210"],
];
const urlEnv = url => ({ CONVEX_CLOUD_URL: url });
const numbers = failures => [...new Set(failures.map(text => text.split(":")[0]))].sort();

test("only the dev deployment and loopback backends are non-production; any other or unreadable URL is production", async t => {
  const s = setup();
  t.after(s.done);
  const config = s.m("filesStoreConfig");
  for (const [label, url] of PROD_LIKE) {
    const env = url === undefined ? {} : urlEnv(url);
    assert.equal(config.isNonProdDeployment(env), false, label);
    assert.deepEqual([config.purgeMinDays({ ...env, FILES_STORE_PURGE_MIN_DAYS: "0" }), config.purgeMinDays({ ...env, FILES_STORE_PURGE_MIN_DAYS: "30" }),
      config.purgeMinDays(env)], [7, 30, 7], label);
  }
  for (const [label, url] of NON_PROD) {
    assert.equal(config.isNonProdDeployment(urlEnv(url)), true, label);
    assert.deepEqual([config.purgeMinDays({ ...urlEnv(url), FILES_STORE_PURGE_MIN_DAYS: "0" }), config.purgeMinDays({ ...urlEnv(url), FILES_STORE_PURGE_MIN_DAYS: "3" }),
      config.purgeMinDays(urlEnv(url))], [0, 3, 7], label);
  }
  // The default reads this process's environment.
  const restore = withEnv({ CONVEX_CLOUD_URL: undefined });
  try { assert.equal(config.isNonProdDeployment(), false); } finally { restore(); }
});

test("all four safeguards apply with a made-up production URL and with no URL; none changes on the dev or a loopback URL", async t => {
  const s = setup({ env: { ...TURSO_MODE_ENV, FILES_STORE_PURGE_MIN_DAYS: "0" } });
  t.after(s.done);
  await s.prepare();
  assert.equal((await s.cutover("alpha")).ok, true);
  await s.drain({ only: ["filesStoreActions.rotateTenantCredentials"] });
  const alpha = s.tenantId("alpha"), beta = s.tenantId("beta");
  const purge = s.m("filesStorePurge"), seed = s.m("filesStoreDevSeed"), jobs = s.m("filesStoreJobs");
  const cases = [...PROD_LIKE.map(([label, url]) => ({ label, url, prod: true })), ...NON_PROD.map(([label, url]) => ({ label, url, prod: false }))];
  for (const { label, url, prod } of cases) {
    const restore = withEnv({ CONVEX_CLOUD_URL: url, DRIVEOS_ENABLE_SYNTHETIC_SEED: "1" });
    try {
      // 1 + 2. The purge (switched a moment ago, FILES_STORE_PURGE_MIN_DAYS=0): the 7-day minimum (check 6)
      // and a backup reference for a real run (check 9) apply on production only.
      const confirm = `${s.m("filesStore").deploymentName()}:${alpha}`;
      const real = await purge.purgeFailures(s.ctx, alpha, { stage: "start", confirm, dryRun: false });
      const dry = await purge.purgeFailures(s.ctx, alpha, { stage: "start", confirm, dryRun: true });
      const withRef = await purge.purgeFailures(s.ctx, alpha, { stage: "start", confirm, dryRun: false, backupRef: "convex-export 2026-12-11" });
      // Without a readable deployment name the confirm string cannot match (check 8) either.
      const confirmFails = url === undefined || url === "" || url === "not a url" ? ["8"] : [];
      if (prod) {
        assert.deepEqual(numbers(real), ["6", ...confirmFails, "9"], label);
        assert.match(real.find(text => text.startsWith("6:")), /less than 7 day/, label);
        assert.deepEqual(numbers(dry), ["6", ...confirmFails], label);
        assert.deepEqual(numbers(withRef), ["6", ...confirmFails], label);
      } else {
        assert.deepEqual([real, dry, withRef], [[], [], []], label);
      }
      // 3. The synthetic dev seed (beta stays in dual mode).
      if (prod) {
        for (const name of ["seed", "resolveConflict"])
          await assert.rejects(seed[name].handler(s.ctx, { tenantId: beta, driveId: s.catalog.beta.drive._id }), /never runs on production/, `${label} ${name}`);
        await assert.rejects(seed.clear.handler(s.ctx, { tenantId: beta }), /never runs on production/, label);
      } else {
        assert.deepEqual(await seed.resolveConflict.handler(s.ctx, { tenantId: beta, driveId: s.catalog.beta.drive._id }), { deleted: 0, remaining: 0 }, label);
        assert.deepEqual(await seed.clear.handler(s.ctx, { tenantId: beta }), { deleted: 0, done: true }, label);
      }
      // 4. measureWrites refuses before any Turso call on production.
      const calls = s.turso.calls.length;
      if (prod) {
        await assert.rejects(jobs.measureWrites.handler(s.ctx, { tenantId: beta, scenario: "usage" }), /dev-only/, label);
        assert.equal(s.turso.calls.length, calls, `${label}: no Turso call`);
      } else {
        const result = await jobs.measureWrites.handler(s.ctx, { tenantId: beta, scenario: "usage" });
        assert.equal(typeof result.usage.rowsWritten, "number", label);
      }
    } finally { restore(); }
  }
  // Nothing was purged or seeded along the way.
  assert.equal(s.store.rows("filesStoreRuns").filter(run => run.kind === "purge").length, 0);
  assert.equal(s.store.rows("files").some(row => typeof row.path === "string" && row.path.startsWith("/driveos-synthetic/")), false);
});
