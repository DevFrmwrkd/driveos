#!/usr/bin/env node
// Starts and follows Turso file-store backfill and verify runs.
//
//   node scripts/files-store-run.mjs status
//   node scripts/files-store-run.mjs backfill [--dry-run] [--tenants a,b] [--skip c,d] [--page-size n] [--write-factor f]
//   node scripts/files-store-run.mjs verify [--tenants a,b] [--skip c,d]
//   node scripts/files-store-run.mjs resume --run <runId>
//   node scripts/files-store-run.mjs cancel --run <runId>
//   node scripts/files-store-run.mjs cutover --tenants <id> --confirm <deployment>:<tenantId>
//
// Exit codes: 0 PASS / completed, 1 FAIL / completed with issues,
// 2 INCONCLUSIVE, 3 precondition or error.
//
// PR A guard: refuses any deployment other than dev nautical-giraffe-891 or a
// loopback self-hosted backend. Prints ids and counts only, never file paths,
// tokens or environment values.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWED_DEPLOYMENT = "dev:nautical-giraffe-891";

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(fs.readFileSync(file, "utf8").split(/\r?\n/).map(line => /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line))
    .filter(Boolean).map(match => [match[1], match[2].replace(/^['"]|['"]$/g, "")]));
}

export function resolveDeployment(env = process.env, cwd = root) {
  const local = readEnvFile(path.join(cwd, ".env.local"));
  const selfHosted = env.CONVEX_SELF_HOSTED_URL ?? local.CONVEX_SELF_HOSTED_URL;
  if (selfHosted) {
    let host = "";
    try { host = new URL(selfHosted).hostname; } catch { /* invalid */ }
    return { kind: "self-hosted", allowed: ["127.0.0.1", "localhost", "[::1]"].includes(host), label: `self-hosted ${host || "?"}` };
  }
  const deployment = (env.CONVEX_DEPLOYMENT ?? local.CONVEX_DEPLOYMENT ?? "").split("#")[0].trim();
  return { kind: "cloud", allowed: deployment === ALLOWED_DEPLOYMENT, label: deployment || "(none)" };
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i];
    if (key === "--dry-run") options.dryRun = true;
    else if (["--tenants", "--skip", "--run", "--page-size", "--write-factor", "--env-file", "--confirm"].includes(key)) options[key.slice(2)] = rest[++i];
    else throw new Error(`Unknown option ${key}`);
  }
  return { command, options };
}

function convexRun(fn, args, options) {
  const cli = path.join(root, "node_modules/convex/bin/main.js");
  const argv = [cli, "run", fn, JSON.stringify(args), ...(options["env-file"] ? ["--env-file", options["env-file"]] : [])];
  const result = spawnSync(process.execPath, argv, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`convex run ${fn} failed: ${(result.stderr || result.stdout || "").trim().split(/\r?\n/).slice(-3).join(" ")}`);
  const text = result.stdout.trim();
  return text ? JSON.parse(text) : null;
}

const list = value => value ? value.split(",").map(item => item.trim()).filter(Boolean) : undefined;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function printBackfill(status) {
  const rows = Object.entries(status.report?.tenants ?? {}).map(([tenantId, report]) => {
    const t = status.totals?.tenants?.[tenantId] ?? {};
    return status.dryRun
      ? { tenantId, rows: report.rows, active: report.active, deleted: report.deleted, drives: report.drives, cloudFiles: report.cloudFiles,
        legacyRouted: report.legacyRouted, estRowsWritten: report.estimatedRowsWritten, ...(report.estimatedRowsWrittenWithIndexes ? { estWithIndexes: report.estimatedRowsWrittenWithIndexes } : {}) }
      : { tenantId, status: report.status ?? "-", read: t.read ?? 0, upserted: t.upserted ?? 0, rowsWritten: t.rowsWritten ?? 0, unchanged: t.unchanged ?? 0,
        conflicts: t.conflicts ?? 0, invalid: t.invalid ?? 0, healed: t.healed ?? 0, swept: t.swept ?? 0, cloud: t.cloudRead ?? 0, cloudSwept: t.cloudSwept ?? 0,
        anotherPass: report.needsAnotherPass ? "yes" : "no" };
  });
  if (rows.length) console.table(rows);
  if (status.report?.legacy) console.log("Legacy rows:", JSON.stringify({ read: status.report.legacy.read, orphans: status.report.legacy.orphans,
    outOfScope: status.report.legacy.outOfScope, invalid: status.report.legacy.invalid ?? 0, orphanIds: status.report.legacy.orphanIds }));
  if (status.dryRun) console.log("Totals:", JSON.stringify(status.totals));
  for (const [tenantId, report] of Object.entries(status.report?.tenants ?? {}))
    if (report.conflictIds?.length || report.invalidIds?.length || report.error)
      console.log(`Issues ${tenantId}:`, JSON.stringify({ conflictIds: report.conflictIds, invalidIds: report.invalidIds, error: report.error }));
}

function printVerify(status) {
  const rows = Object.entries(status.report?.tenants ?? {}).map(([tenantId, t]) => ({
    tenantId, verdict: t.verdict, drives: t.drives ?? 0, convexRows: t.convexRows ?? 0, tursoRows: t.tursoRows ?? 0,
    convexCloud: t.convexCloudFiles ?? 0, tursoCloud: t.tursoCloudFiles ?? 0, mismatchedDrives: t.mismatchedDrives?.length ?? 0,
    sampleChecked: t.sampleChecked ?? 0, sampleIssues: t.sampleIssues?.length ?? 0,
    dupGroups: t.duplicates ? `${t.duplicates.convexGroups ?? "-"}/${t.duplicates.sqlGroups ?? "-"}` : "-",
    dupMismatches: t.duplicates?.mismatchedKeys?.length ?? 0, published: t.duplicates?.published ?? t.reason ?? "-",
  }));
  if (rows.length) console.table(rows);
  for (const [tenantId, t] of Object.entries(status.report?.tenants ?? {}))
    if (t.verdict !== "PASS") console.log(`Details ${tenantId}:`, JSON.stringify({ mismatchedDrives: t.mismatchedDrives, sampleIssues: t.sampleIssues,
      duplicateMismatches: t.duplicates?.mismatchedKeys, publishedMismatchIds: t.duplicates?.publishedMismatchIds, invalidIds: t.invalidIds, activity: t.activity, reason: t.reason }));
  console.log(`Verdict: ${status.report?.verdict ?? "?"}`);
}

async function follow(runId, options) {
  for (;;) {
    const status = convexRun("filesStore:runStatus", { runId }, options);
    if (!status) throw new Error("Run not found.");
    if (status.status !== "running") return status;
    process.stdout.write(`  ${status.kind} ${runId}: ${status.phase ?? "-"} (workspace ${Number(status.tenantIndex ?? 0) + 1}/${status.tenantIds.length})\n`);
    await sleep(10_000);
  }
}

function exitFor(status) {
  if (status.status !== "completed") { console.log(`Run ${status.status}: ${status.error ?? ""}`); return 3; }
  if (status.kind === "verify") return { PASS: 0, FAIL: 1, INCONCLUSIVE: 2 }[status.report?.verdict] ?? 3;
  const reports = Object.values(status.report?.tenants ?? {});
  return reports.some(r => r.status === "failed" || r.status === "completed_with_issues" || r.needsAnotherPass) ? 1 : 0;
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  const deployment = resolveDeployment(options["env-file"] ? { ...process.env, ...readEnvFile(options["env-file"]) } : process.env);
  if (!deployment.allowed) {
    console.error(`Refusing deployment ${deployment.label}: PR A runs only on ${ALLOWED_DEPLOYMENT} or a loopback backend.`);
    return 3;
  }
  console.log(`Deployment: ${deployment.label}`);
  if (command === "status") { console.log(JSON.stringify(convexRun("filesStore:status", {}, options), null, 2)); return 0; }
  let runId;
  if (command === "backfill") {
    runId = convexRun("filesStore:startBackfill", { dryRun: Boolean(options.dryRun), ...(list(options.tenants) ? { tenants: list(options.tenants) } : {}),
      ...(list(options.skip) ? { skipTenants: list(options.skip) } : {}), ...(options["page-size"] ? { pageSize: Number(options["page-size"]) } : {}),
      ...(options["write-factor"] ? { writeFactor: Number(options["write-factor"]) } : {}) }, options).runId;
  } else if (command === "verify") {
    runId = convexRun("filesStore:startVerify", { ...(list(options.tenants) ? { tenants: list(options.tenants) } : {}),
      ...(list(options.skip) ? { skipTenants: list(options.skip) } : {}) }, options).runId;
  } else if (command === "resume") {
    runId = options.run; console.log(JSON.stringify(convexRun("filesStore:resumeRun", { runId }, options)));
  } else if (command === "cancel") {
    console.log(JSON.stringify(convexRun("filesStore:cancelRun", { runId: options.run }, options))); return 0;
  } else if (command === "cutover") {
    // Moves ONE workspace's file rows to Turso. Refuses unless every check in
    // RUNBOOK.md passes; prints each failing check. The only way back is the
    // reverse run.
    const tenants = list(options.tenants) ?? [];
    if (tenants.length !== 1 || !options.confirm) {
      console.error("Usage: node scripts/files-store-run.mjs cutover --tenants <id> --confirm <deployment>:<tenantId>");
      return 3;
    }
    const result = convexRun("filesStore:cutover", { tenantId: tenants[0], confirm: options.confirm }, options);
    if (!result?.ok) {
      console.log("Switch refused:");
      for (const failure of result?.failures ?? ["unknown"]) console.log(`  check ${failure}`);
      return 1;
    }
    console.log(`Workspace ${tenants[0]} is now on Turso (analysis ${result.analysisQueued ? "queued" : "follows the run in flight"}).`);
    return 0;
  } else {
    console.error("Usage: node scripts/files-store-run.mjs <status|backfill|verify|resume|cancel|cutover> [options]");
    return 3;
  }
  console.log(`Run ${runId} started.`);
  const status = await follow(runId, options);
  if (status.kind === "backfill") printBackfill(status); else printVerify(status);
  return exitFor(status);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => process.exit(code), error => { console.error(String(error?.message ?? error).slice(0, 500)); process.exit(3); });
}
