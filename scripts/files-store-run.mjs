#!/usr/bin/env node
// Starts and follows Turso file-store runs.
//
//   node scripts/files-store-run.mjs status
//   node scripts/files-store-run.mjs backfill [--dry-run] [--tenants a,b] [--skip c,d] [--page-size n] [--write-factor f]
//   node scripts/files-store-run.mjs verify [--tenants a,b] [--skip c,d]
//   node scripts/files-store-run.mjs resume --run <runId>
//   node scripts/files-store-run.mjs cancel --run <runId>
//   node scripts/files-store-run.mjs cutover --tenants <id> --confirm <deployment>:<tenantId>
//   node scripts/files-store-run.mjs reverse --tenants <id> --confirm <deployment>:<tenantId> [--dry-run]
//   node scripts/files-store-run.mjs purge --tenants <id> --confirm <deployment>:<tenantId> [--dry-run] [--backup-ref <text>]
//   node scripts/files-store-run.mjs rotate --tenants <id>
//
// Every command also takes --deployment <type:name> (e.g. prod:determined-anaconda-827;
// "prod" adds --prod to every convex run) and refuses when the backend's own
// filesStore:deploymentIdentity names another deployment.
//
// Guard (PR B): on dev deployments and loopback backends every command works.
// On any other deployment only `status` and `backfill --dry-run` run, unless
// the command also passes --allow-write <type:name> naming that deployment.
// A dry run reads Convex only: no Platform API call, no registry row, only its
// own run record. It reads every Convex file row once.
// `purge` (PR C) is never read-only (even its dry run mints a Turso token), so
// outside dev and local it needs --allow-write, and a real purge there also
// needs --backup-ref naming the Convex backup export taken first.
// `rotate` resets one workspace database's tokens now and records the attempt
// (a purge needs a successful reset that started after the switch); outside
// dev and local it needs --allow-write.
//
// Exit codes: 0 PASS / completed / purged / rotated, 1 FAIL / completed with
// issues / refused (a purge whose checks or backup check refused) / rotation
// failed (retries are scheduled), 2 INCONCLUSIVE, 3 precondition or error.
//
// Prints ids and counts only, never file paths, tokens or environment values.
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
    else if (["--tenants", "--skip", "--run", "--page-size", "--write-factor", "--env-file", "--confirm", "--deployment", "--allow-write", "--backup-ref"].includes(key)) options[key.slice(2)] = rest[++i];
    else throw new Error(`Unknown option ${key}`);
  }
  return { command, options };
}

function convexRun(fn, args, options) {
  const cli = path.join(root, "node_modules/convex/bin/main.js");
  const argv = [cli, "run", fn, JSON.stringify(args), ...(options.prod ? ["--prod"] : []), ...(options["env-file"] ? ["--env-file", options["env-file"]] : [])];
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

function printPurge(status) {
  const segments = ["files", "legacyFiles", "cloud", "legacyCloud"];
  console.table(segments.map(segment => ({ segment, ...(status.totals?.[segment] ?? {}) })));
  const report = status.report ?? {};
  console.log("Purge:", JSON.stringify({ dryRun: status.dryRun, verdict: report.verdict ?? null, status: report.status ?? null,
    drainCalls: status.totals?.drainCalls ?? 0, markedDrives: status.totals?.markedDrives ?? 0, ...(report.leftovers ? { analysisLeftovers: report.leftovers } : {}) }));
  if (report.unexplainedIds?.length || report.mismatchIds?.length || report.removedDriveIds?.length)
    console.log("Ids:", JSON.stringify({ unexplained: report.unexplainedIds, mismatch: report.mismatchIds, removedDrive: report.removedDriveIds }));
}

/** What `rotate` prints: status, attempt, start time, retry, and the sanitized error. */
export function rotationSummary(result) {
  return { status: result?.status ?? "unknown", ...(result?.attempt !== undefined ? { attempt: result.attempt } : {}),
    ...(result?.startedAt !== undefined ? { startedAt: new Date(result.startedAt).toISOString() } : {}),
    ...(result?.retryScheduled !== undefined ? { retryScheduled: result.retryScheduled } : {}), ...(result?.error ? { error: result.error } : {}) };
}

export function printReverse(status, log = console.log) {
  const t = status.totals ?? {};
  log("Reverse:", JSON.stringify({ dryRun: status.dryRun, ...t, status: status.report?.status ?? null }));
  const skipped = (t.skippedForeign ?? 0) + (t.cloudSkippedForeign ?? 0);
  if (skipped) log(`Skipped ${t.skippedForeign ?? 0} file row(s) and ${t.cloudSkippedForeign ?? 0} cloud row(s) on another workspace's drive or connection (not copied).`);
  const cleared = (t.clearedForeignProject ?? 0) + (t.cloudClearedForeignProject ?? 0);
  if (cleared) log(`Cleared the project on ${t.clearedForeignProject ?? 0} file row(s) and ${t.cloudClearedForeignProject ?? 0} cloud row(s) whose project is missing or another workspace's (copied without it).`);
}

function exitFor(status) {
  if (status.status !== "completed") { console.log(`Run ${status.status}: ${status.error ?? ""}`); return 3; }
  if (status.kind === "verify") return { PASS: 0, FAIL: 1, INCONCLUSIVE: 2 }[status.report?.verdict] ?? 3;
  if (status.kind === "reverse") return 0;
  if (status.kind === "purge") return status.report?.verdict === "PASS" ? 0 : status.report?.verdict === "REFUSED" ? 1 : 3;
  const reports = Object.values(status.report?.tenants ?? {});
  return reports.some(r => r.status === "failed" || r.status === "completed_with_issues" || r.needsAnotherPass) ? 1 : 0;
}

const READ_ONLY = (command, options) => command === "status" || (command === "backfill" && Boolean(options.dryRun));

/**
 * Which deployment this invocation targets and whether the command may run
 * there. Pure, so the guard is unit-tested without a backend.
 */
export function planDeployment(command, options, env = process.env, cwd = root) {
  const resolved = resolveDeployment(env, cwd);
  let target;
  if (options.deployment !== undefined) {
    const match = /^([a-z]+):([a-z0-9-]+)$/.exec(options.deployment);
    if (!match) return { ok: false, error: "--deployment must look like <type>:<name>, e.g. prod:determined-anaconda-827." };
    if (resolved.kind === "self-hosted") return { ok: false, error: "--deployment names a cloud deployment, but a self-hosted backend is configured." };
    target = { type: match[1], name: match[2], label: options.deployment };
    if (target.type !== "prod" && resolved.label !== target.label)
      return { ok: false, error: `--deployment ${target.label} does not match the configured deployment ${resolved.label}.` };
  } else if (resolved.kind === "self-hosted") {
    if (!resolved.allowed) return { ok: false, error: `Refusing ${resolved.label}: only loopback self-hosted backends are allowed.` };
    target = { type: "local", name: null, label: resolved.label };
  } else {
    const [type, name] = resolved.label.split(":");
    if (!type || !name) return { ok: false, error: "No deployment configured. Pass --deployment <type:name> or set CONVEX_DEPLOYMENT." };
    target = { type, name, label: resolved.label };
  }
  const unrestricted = target.type === "local" || target.type === "dev";
  if (!unrestricted && !READ_ONLY(command, options) && options["allow-write"] !== target.label)
    return { ok: false, error: `Refusing ${command} on ${target.label}: only status and backfill --dry-run run there without --allow-write ${target.label}.` };
  if (command === "purge" && !unrestricted && !options.dryRun && !options["backup-ref"])
    return { ok: false, error: `Refusing purge on ${target.label} without --backup-ref: take a Convex backup export first and name it there.` };
  return { ok: true, target, prod: target.type === "prod" };
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  const env = options["env-file"] ? { ...process.env, ...readEnvFile(options["env-file"]) } : process.env;
  const plan = planDeployment(command, options, env);
  if (!plan.ok) { console.error(plan.error); return 3; }
  if (plan.prod) options.prod = true;
  if (plan.target.type !== "local") {
    // The backend names itself (from its CONVEX_CLOUD_URL); a mismatch means
    // the CLI would talk to another deployment than the one named here.
    let identity;
    try { identity = convexRun("filesStore:deploymentIdentity", {}, options); }
    catch { console.error("This deployment has no filesStore:deploymentIdentity. Deploy the PR A + B functions first."); return 3; }
    if (identity?.name !== plan.target.name) { console.error(`Refusing: the backend reports deployment ${identity?.name ?? "?"}, not ${plan.target.name}.`); return 3; }
  }
  console.log(`Deployment: ${plan.target.label}`);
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
  } else if (command === "reverse") {
    // Copies a Turso workspace back to Convex and returns it to dual (RUNBOOK.md).
    const tenants = list(options.tenants) ?? [];
    if (tenants.length !== 1 || !options.confirm) {
      console.error("Usage: node scripts/files-store-run.mjs reverse --tenants <id> --confirm <deployment>:<tenantId> [--dry-run]");
      return 3;
    }
    const started = convexRun("filesStore:startReverse", { tenantId: tenants[0], confirm: options.confirm, dryRun: Boolean(options.dryRun) }, options);
    if (!started?.ok) {
      console.log("Reverse run refused:");
      for (const failure of started?.failures ?? ["unknown"]) console.log(`  ${failure}`);
      return 1;
    }
    runId = started.runId;
    if (!options.dryRun) console.log(`Catalog writes for ${tenants[0]} are paused; copying starts in ${Math.round(started.graceMs / 1000)} s.`);
  } else if (command === "purge") {
    // PR C: deletes ONE switched workspace's old Convex file rows after proving
    // Turso holds every one of them (RUNBOOK.md section 15).
    const tenants = list(options.tenants) ?? [];
    if (tenants.length !== 1 || !options.confirm) {
      console.error("Usage: node scripts/files-store-run.mjs purge --tenants <id> --confirm <deployment>:<tenantId> [--dry-run] [--backup-ref <text>]");
      return 3;
    }
    const started = convexRun("filesStorePurge:startPurge", { tenantId: tenants[0], confirm: options.confirm, dryRun: Boolean(options.dryRun),
      ...(options["backup-ref"] ? { backupRef: options["backup-ref"] } : {}), by: "files-store-run" }, options);
    if (!started?.ok) {
      console.log("Purge refused:");
      for (const failure of started?.failures ?? ["unknown"]) console.log(`  check ${failure}`);
      return 1;
    }
    runId = started.runId;
  } else if (command === "rotate") {
    // Resets ONE workspace database's tokens now (RUNBOOK.md section 8).
    const tenants = list(options.tenants) ?? [];
    if (tenants.length !== 1) {
      console.error("Usage: node scripts/files-store-run.mjs rotate --tenants <id>");
      return 3;
    }
    const result = convexRun("filesStoreActions:rotateTenantCredentials", { tenantId: tenants[0] }, options);
    console.log("Rotation:", JSON.stringify(rotationSummary(result)));
    return result?.status === "rotated" ? 0 : result?.status === "failed" ? 1 : 3;
  } else {
    console.error("Usage: node scripts/files-store-run.mjs <status|backfill|verify|resume|cancel|cutover|reverse|purge|rotate> [options]");
    return 3;
  }
  console.log(`Run ${runId} started.`);
  const status = await follow(runId, options);
  if (status.kind === "backfill") printBackfill(status);
  else if (status.kind === "reverse") printReverse(status);
  else if (status.kind === "purge") printPurge(status);
  else printVerify(status);
  return exitFor(status);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => process.exit(code), error => { console.error(String(error?.message ?? error).slice(0, 500)); process.exit(3); });
}
