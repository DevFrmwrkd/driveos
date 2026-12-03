import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanLocalEnvironment, prepareWorkingBackend, verifyAnonymousConfiguration } from "./run-local-scan-analysis.mjs";

test("the local runner removes hosted selection, inherited test targets and external email credentials", () => {
  const source = { PATH: "synthetic-path", CONVEX_DEPLOYMENT: "prod:synthetic", CONVEX_DEPLOY_KEY: "synthetic-key",
    NEXT_PUBLIC_CONVEX_URL: "https://synthetic.convex.cloud", DRIVEOS_TEST_URL: "https://synthetic.convex.cloud",
    DRIVEOS_AGENT_HOME: "/synthetic-user-data", DRIVEOS_AUTO_ANALYSIS: "true", AUTH_RESEND_KEY: "synthetic-mail-key",
    RESEND_API_KEY: "synthetic-mail-key", JWT_PRIVATE_KEY: "synthetic-key", JWKS: "synthetic-key", SITE_URL: "https://synthetic.invalid",
    NODE_OPTIONS: "--require synthetic-hook" };
  assert.deepEqual(cleanLocalEnvironment(source), { PATH: "synthetic-path", CONVEX_AGENT_MODE: "anonymous", CONVEX_DISABLE_TELEMETRY: "1" });
  assert.equal(source.CONVEX_DEPLOYMENT, "prod:synthetic", "Preparing child environment must not mutate the parent environment");
});

test("anonymous verification rejects hosted configuration, incorrect ports and a different HTTP site", () => {
  const config = { deploymentName: "anonymous-agent", ports: { cloud: 3260, site: 3261 }, adminKey: "synthetic-local-key" };
  const env = "CONVEX_DEPLOYMENT=anonymous:anonymous-agent\nCONVEX_URL=http://127.0.0.1:3260\nCONVEX_SITE_URL=http://127.0.0.1:3261\n";
  verifyAnonymousConfiguration(config, env);
  for (const invalid of [{ ...config, deploymentName: "prod:synthetic" }, { ...config, ports: { cloud: 3210, site: 3261 } },
    { ...config, ports: { cloud: 3260, site: 3211 } }, { ...config, adminKey: "" }])
    assert.throws(() => verifyAnonymousConfiguration(invalid, env));
  assert.throws(() => verifyAnonymousConfiguration(config, env.replace("anonymous:anonymous-agent", "prod:synthetic")));
  assert.throws(() => verifyAnonymousConfiguration(config, env.replace("http://127.0.0.1:3260", "https://synthetic.convex.cloud")));
  assert.throws(() => verifyAnonymousConfiguration(config, env.replace("http://127.0.0.1:3261", "http://127.0.0.1:9999")));
});

test("preparation copies current working sources and only disposable QA fixtures without linked environments", t => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-local-runner-test-"));
  const source = path.join(area, "source"), output = path.join(area, "app");
  function write(name, value) { const target = path.join(source, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, value); }
  t.after(() => {
    const resolved = fs.realpathSync(area);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith("driveos-local-runner-test-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  write("convex/current.ts", "export const workingTreeChange = true;\n");
  write("convex/newUntrackedModule.ts", "export const uncommittedModule = true;\n");
  write("convex/.env.local", "CONVEX_DEPLOYMENT=prod:synthetic\n");
  write("convex/.convex/config.json", "{\"hosted\":true}");
  write("packages/shared/src/index.ts", "export const currentShared = true;\n");
  write("packages/shared/dist/index.js", "compiled fixture should not be copied\n");
  for (const manifest of ["package.json", "package-lock.json", "apps/agent/package.json", "apps/desktop/package.json", "apps/web/package.json"])
    write(manifest, "{}\n");
  write("scripts/fixtures/qaScanAnalysisReview.ts.template", "// disposable QA helper fixture\n");
  fs.mkdirSync(path.join(source, "node_modules"));
  const prepared = prepareWorkingBackend(source, output);
  assert.equal(fs.readFileSync(path.join(output, "convex/current.ts"), "utf8"), "export const workingTreeChange = true;\n");
  assert.ok(prepared.copied.includes("convex/newUntrackedModule.ts"));
  assert.equal(fs.existsSync(path.join(output, "convex/.env.local")), false);
  assert.equal(fs.existsSync(path.join(output, "convex/.convex")), false);
  assert.equal(fs.existsSync(path.join(output, "packages/shared/dist")), false);
  assert.equal(fs.existsSync(path.join(output, "convex/qaScanAnalysisReview.ts")), true);
  assert.equal(fs.existsSync(path.join(source, "convex/qaScanAnalysisReview.ts")), false);
  assert.equal(fs.realpathSync(path.join(output, "node_modules")), fs.realpathSync(path.join(source, "node_modules")));
  // A pinned release candidate need not contain testing code. The runner can
  // insert its trusted QA template into the disposable app alone.
  const externalFixture = path.join(area, "external-local-qa.ts.template");
  fs.writeFileSync(externalFixture, "// external disposable QA helper\n");
  const externalOutput = path.join(area, "external-app");
  prepareWorkingBackend(source, externalOutput, { qaFixturePath: externalFixture });
  assert.equal(fs.readFileSync(path.join(externalOutput, "convex/qaScanAnalysisReview.ts"), "utf8"), "// external disposable QA helper\n");
  assert.equal(fs.existsSync(path.join(source, "convex/qaScanAnalysisReview.ts")), false);
  assert.throws(() => prepareWorkingBackend(source, output), /fresh app directory/);
  assert.throws(() => prepareWorkingBackend(source, path.join(source, "inside-app")), /outside the checkout/);
});
