"use node";
import { createHash } from "node:crypto";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { filesStoreConfig, isNonProdDeployment, safeError, type FilesStoreConfig } from "./filesStoreConfig";
import { databaseClient, platformFor, provisionTenantDatabase } from "./filesStoreProvision";
import { FilesStoreError, type PipelineClient, type StmtResult } from "../packages/shared/src/filesStore/pipeline";
import {
  canonicalCloudFileRow, canonicalFileRow, cloudFileRowFromSql, differingFields, DUPLICATE_GROUPS_SQL, duplicateGroupsOf, FILE_COLUMNS, fileRowFromSql,
  upsertCloudFileRowsStatements, upsertFileRowsStatements, validateCloudFileRow, validateFileRow, type CloudFileRow, type DuplicateGroup, type FileRow,
} from "../packages/shared/src/filesStore/rows";
import { MIGRATIONS } from "../packages/shared/src/filesStore/migrations.generated";
import { MAX_IDS_PER_SELECT } from "../packages/shared/src/filesStore/catalog";

// Backfill (= reconcile) and verify workers for the per-workspace Turso file
// store, plus the rows-written measurement. Every worker holds a run lease,
// saves its position after each page, works for at most RUN_BUDGET_MS and then
// reschedules itself, so a run survives restarts and the action time limit.
// Reports carry ids and counts only, never paths or tokens.

const RUN_BUDGET_MS = 4 * 60_000;
const DEFAULT_PAGE = 500;
const TURSO_PAGE = 2000;
const SAMPLE_SIZE = 200;
const MAX_IDS = 100;
const MAX_DUPLICATE_ROWS = 3_000_000;
const MASK64 = (BigInt(1) << BigInt(64)) - BigInt(1); // no bigint literals: apps/web typechecks this file below ES2020

class LostLease extends Error {}

const now = () => Date.now();
const keep = (list: string[], id: string) => { if (list.length < MAX_IDS) list.push(id); };
const driveKeyOf = (driveId: string | null | undefined) => driveId ?? "";

function digest64(text: string): bigint {
  return BigInt(`0x${createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16)}`);
}
function addDigest(sumHex: string | undefined, text: string) {
  return ((BigInt(`0x${sumHex || "0"}`) + digest64(text)) & MASK64).toString(16);
}

function requireConfig(): FilesStoreConfig {
  const loaded = filesStoreConfig();
  if (!loaded.ok) throw new Error(`The Turso file store is not configured (${loaded.problems.join(", ")}).`);
  return loaded.config;
}

// Routes a legacy row (no tenantId) through its drive; a row's own tenantId
// always wins. Shared by backfill and verify so both see the same row set.
export function routeRow(rowTenantId: string | null, driveId: string | null, driveTenants: Map<string, string | null>) {
  if (rowTenantId) {
    const driveTenant = driveId ? driveTenants.get(driveId) : undefined;
    return { tenantId: rowTenantId, mismatch: Boolean(driveId && driveTenant && driveTenant !== rowTenantId) };
  }
  const tenantId = driveId ? driveTenants.get(driveId) ?? null : null;
  return { tenantId, mismatch: false };
}

async function loadDriveTenants(ctx: any, cache: Map<string, string | null>, driveIds: (string | null)[]) {
  const missing = [...new Set(driveIds.filter((id): id is string => Boolean(id) && !cache.has(id!)))];
  for (let i = 0; i < missing.length; i += 1000) {
    const found = await ctx.runQuery(internal.filesStore.driveTenants, { driveIds: missing.slice(i, i + 1000) });
    for (const [id, tenantId] of Object.entries(found)) cache.set(id, tenantId as string | null);
  }
}
async function loadConnectionTenants(ctx: any, cache: Map<string, string | null>, ids: string[]) {
  const missing = [...new Set(ids.filter(id => id && !cache.has(id)))];
  for (let i = 0; i < missing.length; i += 1000) {
    const found = await ctx.runQuery(internal.filesStore.cloudConnectionTenants, { connectionIds: missing.slice(i, i + 1000) });
    for (const [id, tenantId] of Object.entries(found)) cache.set(id, tenantId as string | null);
  }
}

interface RunContext {
  ctx: any; runId: string; lease: string; run: any; position: any; totals: any; report: any;
  deadline: number; config: FilesStoreConfig | null; secrets: string[];
  clients: Map<string, { client: PipelineClient; dbName: string }>;
  /** Delay before the next slice when a worker yields (the reverse run's grace period). */
  delayMs?: number;
}

async function save(rc: RunContext, release = false) {
  const result = await rc.ctx.runMutation(internal.filesStore.saveRunProgress, {
    runId: rc.runId, lease: rc.lease, position: rc.position, totals: rc.totals, report: rc.report, release,
  });
  if (!result.ok) throw new LostLease();
}
const outOfTime = (rc: RunContext) => now() > rc.deadline;

async function tenantClient(rc: RunContext, tenantId: string) {
  const cached = rc.clients.get(tenantId);
  if (cached) return cached;
  const db = await rc.ctx.runQuery(internal.filesStore.tenantDatabase, { tenantId });
  if (!db?.ready || !db.hostname) throw new Error("The workspace database is not ready.");
  const { client, token } = await databaseClient(rc.config!, { dbName: db.dbName, hostname: db.hostname });
  rc.secrets.push(token);
  const entry = { client, dbName: db.dbName as string };
  rc.clients.set(tenantId, entry);
  return entry;
}

type RunKind = "backfill" | "verify" | "reverse" | "purge";
const workerRef = (kind: RunKind) => kind === "backfill" ? internal.filesStoreJobs.backfill : kind === "verify" ? internal.filesStoreJobs.verify
  : kind === "reverse" ? internal.filesStoreJobs.reverse : internal.filesStoreJobs.purge;

async function withLease(ctx: any, runId: string, worker: (rc: RunContext) => Promise<"done" | "yield">, kind: RunKind): Promise<any> {
  const claim: any = await ctx.runMutation(internal.filesStore.claimRunLease, { runId });
  if (!claim.ok) return { status: claim.reason };
  const run = claim.run;
  const rc: RunContext = {
    ctx, runId, lease: claim.lease, run, position: run.position ?? {}, totals: run.totals ?? {}, report: run.report ?? {},
    deadline: now() + RUN_BUDGET_MS, config: null, secrets: [], clients: new Map(),
  };
  try {
    if (!(kind === "backfill" && run.dryRun)) { rc.config = requireConfig(); rc.secrets.push(rc.config.apiToken); }
    const outcome = await worker(rc);
    if (outcome === "yield") {
      await save(rc, true);
      await ctx.scheduler.runAfter(rc.delayMs ?? 0, workerRef(kind), { runId });
      return { status: "yielded" };
    }
    await ctx.runMutation(internal.filesStore.finishRun, { runId, lease: rc.lease, status: "completed", totals: rc.totals, report: rc.report });
    return { status: "completed" };
  } catch (error) {
    if (error instanceof LostLease) return { status: "lost_lease" };
    const message = safeError(error, rc.secrets);
    // Persist the last saved position so `resumeRun` continues from it.
    await ctx.runMutation(internal.filesStore.finishRun, { runId, lease: rc.lease, status: "failed", totals: rc.totals, report: rc.report, error: message });
    return { status: "failed", error: message };
  }
}

// ---- Backfill ------------------------------------------------------------

type Upsertable = { kind: "files"; rows: FileRow[] } | { kind: "cloud"; rows: CloudFileRow[] };
interface UpsertTotals { upserted: number; rowsWritten: number; unchanged: number; conflicts: number; healed: number }

function emptyTenantTotals() {
  return { read: 0, upserted: 0, rowsWritten: 0, unchanged: 0, conflicts: 0, invalid: 0, healed: 0, swept: 0,
    cloudRead: 0, cloudUpserted: 0, cloudSwept: 0, legacyRouted: 0, driveTenantMismatch: 0 };
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

// The Turso rows holding the unique keys of a chunk ((drive, path) for files,
// (provider, providerFileId) for cloud files) under another id that Convex no
// longer has: left over when Convex re-created a row under a new id (a reverse
// run after a PR C purge re-creates every row). One Turso lookup and one
// Convex existence check for up to 100 rows.
async function staleHolders(rc: RunContext, client: PipelineClient, kind: "files" | "cloud", rows: any[]): Promise<{ ids: string[]; rows: number }> {
  const keyOf = kind === "files" ? (a: unknown, b: unknown) => `${a ?? ""}\u0000${String(b)}` : (a: unknown, b: unknown) => `${String(a)}\u0000${String(b)}`;
  const rowKey = (row: any) => kind === "files" ? keyOf(row.driveId, row.path) : keyOf(row.provider, row.providerFileId);
  const groups = new Map<string | null, Set<string>>();
  for (const row of rows) {
    const group = kind === "files" ? row.driveId : row.provider;
    (groups.get(group) ?? groups.set(group, new Set()).get(group)!).add(kind === "files" ? row.path : row.providerFileId);
  }
  const statements = [...groups].map(([group, values]) => {
    const list = [...values];
    if (kind === "cloud") return { sql: `SELECT id, provider, provider_file_id FROM cloud_files WHERE provider = ? AND provider_file_id IN (${placeholders(list.length)})`, args: [group, ...list] };
    return group === null
      ? { sql: `SELECT id, drive_id, path FROM files WHERE drive_id IS NULL AND path IN (${placeholders(list.length)})`, args: list }
      : { sql: `SELECT id, drive_id, path FROM files WHERE drive_id = ? AND path IN (${placeholders(list.length)})`, args: [group, ...list] };
  });
  const ownId = new Map(rows.map(row => [rowKey(row), String(row.id)]));
  const holders = new Map<string, string>();
  for (const result of await client.execute(statements)) for (const raw of result.rows) {
    const key = kind === "files" ? keyOf(raw.drive_id, raw.path) : keyOf(raw.provider, raw.provider_file_id);
    if (ownId.get(key) !== String(raw.id)) holders.set(String(raw.id), key);
  }
  if (!holders.size) return { ids: [], rows: 0 };
  const candidates = [...holders.keys()].slice(0, 1000);
  const present = new Set<string>(await rc.ctx.runQuery(internal.filesStore.existingIds, { table: kind === "files" ? "files" : "cloudFiles", ids: candidates }));
  const ids = candidates.filter(id => !present.has(id));
  const healedKeys = new Set(ids.map(id => holders.get(id)));
  return { ids, rows: rows.filter(row => healedKeys.has(rowKey(row))).length };
}

async function upsertRows(rc: RunContext, client: PipelineClient, batch: Upsertable, report: any): Promise<UpsertTotals> {
  const out: UpsertTotals = { upserted: 0, rowsWritten: 0, unchanged: 0, conflicts: 0, healed: 0 };
  if (!batch.rows.length) return out;
  const build = (rows: any[]) => batch.kind === "files" ? upsertFileRowsStatements(rows) : upsertCloudFileRowsStatements(rows);
  const statements = build(batch.rows);
  const settled = await client.executeSettled(statements);
  const add = (result: StmtResult) => { out.upserted += result.affectedRowCount; out.rowsWritten += result.rowsWritten ?? 0; };
  const failed: any[][] = [];
  settled.forEach((result, index) => {
    if (!(result instanceof FilesStoreError)) return add(result);
    if (result.kind !== "constraint") throw result;
    failed.push(batch.rows.slice(index * 100, index * 100 + 100));
  });
  const retry: any[] = [];
  for (const chunk of failed) {
    // Batched heal: remove the chunk's stale holders (deleted in Convex), retry
    // the chunk once; only if that still fails, go row by row.
    const stale = await staleHolders(rc, client, batch.kind, chunk);
    if (stale.ids.length) {
      const table = batch.kind === "files" ? "files" : "cloud_files";
      const deletes = [];
      for (let i = 0; i < stale.ids.length; i += 500) {
        const ids = stale.ids.slice(i, i + 500);
        deletes.push({ sql: `DELETE FROM ${table} WHERE id IN (${placeholders(ids.length)})`, args: ids });
      }
      await client.execute(deletes);
      const again = (await client.executeSettled(build(chunk)))[0];
      if (!(again instanceof FilesStoreError)) { add(again); out.healed += stale.rows; continue; }
      if (again.kind !== "constraint") throw again;
    }
    retry.push(...chunk);
  }
  for (const row of retry) {
    const single = await client.executeSettled(build([row]));
    const result = single[0];
    if (!(result instanceof FilesStoreError)) { add(result); continue; }
    if (result.kind !== "constraint") throw result;
    // A stale Turso row (deleted in Convex) may hold the same unique key under
    // another id. Remove it if Convex no longer has it, then retry once.
    const [found] = await client.execute([batch.kind === "files"
      ? { sql: "SELECT id FROM files WHERE drive_id IS ? AND path = ? AND id <> ?", args: [(row as FileRow).driveId, (row as FileRow).path, row.id] }
      : { sql: "SELECT id FROM cloud_files WHERE provider = ? AND provider_file_id = ? AND id <> ?", args: [(row as CloudFileRow).provider, (row as CloudFileRow).providerFileId, row.id] }]);
    const holders = found.rows.map(r => String(r.id));
    const present = holders.length ? await rc.ctx.runQuery(internal.filesStore.existingIds, { table: batch.kind === "files" ? "files" : "cloudFiles", ids: holders }) : [];
    const stale = holders.filter(id => !present.includes(id));
    if (holders.length && stale.length === holders.length) {
      const table = batch.kind === "files" ? "files" : "cloud_files";
      await client.execute([{ sql: `DELETE FROM ${table} WHERE id IN (${stale.map(() => "?").join(",")})`, args: stale }]);
      const again = (await client.executeSettled(build([row])))[0];
      if (!(again instanceof FilesStoreError)) { add(again); out.healed++; continue; }
      if (again.kind !== "constraint") throw again;
    }
    out.conflicts++;
    report.conflictIds ??= [];
    keep(report.conflictIds, row.id);
  }
  out.unchanged = batch.rows.length - out.upserted - out.conflicts;
  return out;
}

function validRows<T>(entries: { row: any }[], validate: (row: any) => T, invalidIds: string[], counter: { invalid: number }): T[] {
  const rows: T[] = [];
  for (const entry of entries) {
    try { rows.push(validate(entry.row)); } catch { counter.invalid++; keep(invalidIds, String(entry.row?.id ?? "?")); }
  }
  return rows;
}

async function backfillWorker(rc: RunContext): Promise<"done" | "yield"> {
  const p = rc.position;
  const pageSize = Math.min(500, Math.max(1, p.pageSize ?? DEFAULT_PAGE));
  rc.report.tenants ??= {};
  rc.totals.tenants ??= {};
  const tenantTotals = (tenantId: string) => (rc.totals.tenants[tenantId] ??= emptyTenantTotals());
  const tenantReport = (tenantId: string) => (rc.report.tenants[tenantId] ??= {});
  p.tenants ??= {};
  const driveTenants = new Map<string, string | null>();
  const connectionTenants = new Map<string, string | null>();

  if (rc.run.dryRun) return await dryRunWorker(rc, pageSize, driveTenants);

  // 1. Setup: provision, then open each workspace's pass.
  if (p.phase === "setup") {
    p.setupIndex ??= 0;
    while (p.setupIndex < rc.run.tenantIds.length) {
      if (outOfTime(rc)) return "yield";
      const tenantId = rc.run.tenantIds[p.setupIndex];
      const counts = await rc.ctx.runQuery(internal.filesStore.tenantFileCounts, { tenantId });
      if (!counts.hasFiles && !counts.hasCloudFiles) {
        tenantReport(tenantId).status = "skipped_no_rows";
      } else {
        const provisioned: any = await provisionTenantDatabase(rc.ctx, tenantId);
        const db = await rc.ctx.runQuery(internal.filesStore.tenantDatabase, { tenantId });
        if (!db?.ready) {
          tenantReport(tenantId).status = "failed";
          tenantReport(tenantId).error = String(provisioned?.error ?? provisioned?.reason ?? provisioned?.status ?? "database not ready").slice(0, 200);
        } else {
          const begun = await rc.ctx.runMutation(internal.filesStore.beginTenantBackfill, { tenantId, runId: rc.runId });
          if (begun.ok) p.tenants[tenantId] = { passStartedAt: begun.passStartedAt, driveCounts: {}, cloudCount: 0 };
          else tenantReport(tenantId).status = "failed";
        }
      }
      p.setupIndex++;
      await save(rc);
    }
    Object.assign(p, { phase: "legacy", cursor: null });
    await save(rc);
  }

  // 2. Legacy rows without a tenantId, routed through their drive (once per run).
  if (p.phase === "legacy") {
    rc.report.legacy ??= { read: 0, orphans: 0, orphanIds: [], outOfScope: 0, invalid: 0, invalidIds: [] };
    const legacy = rc.report.legacy;
    while (true) {
      if (outOfTime(rc)) return "yield";
      const page = await rc.ctx.runQuery(internal.filesStore.pageFiles, { cursor: p.cursor, numItems: pageSize, syncedAt: now() });
      await loadDriveTenants(rc.ctx, driveTenants, page.rows.map((e: any) => e.row.driveId));
      const byTenant = new Map<string, FileRow[]>();
      legacy.read += page.rows.length;
      for (const entry of page.rows) {
        const route = routeRow(null, entry.row.driveId, driveTenants);
        if (!route.tenantId) { legacy.orphans++; keep(legacy.orphanIds, entry.row.id); continue; }
        if (!p.tenants[route.tenantId]) { legacy.outOfScope++; continue; }
        let row: FileRow;
        try { row = validateFileRow(entry.row); } catch { legacy.invalid++; keep(legacy.invalidIds, entry.row.id); continue; }
        (byTenant.get(route.tenantId) ?? byTenant.set(route.tenantId, []).get(route.tenantId)!).push(row);
      }
      for (const [tenantId, rows] of byTenant) {
        const { client } = await tenantClient(rc, tenantId);
        const result = await upsertRows(rc, client, { kind: "files", rows }, tenantReport(tenantId));
        const t = tenantTotals(tenantId);
        t.read += rows.length; t.legacyRouted += rows.length;
        t.upserted += result.upserted; t.rowsWritten += result.rowsWritten; t.unchanged += result.unchanged; t.conflicts += result.conflicts; t.healed += result.healed;
        const counts = p.tenants[tenantId].driveCounts;
        for (const row of rows) counts[driveKeyOf(row.driveId)] = (counts[driveKeyOf(row.driveId)] ?? 0) + 1;
      }
      p.cursor = page.isDone ? null : page.continueCursor;
      if (page.isDone) Object.assign(p, { phase: "legacyCloud", cursor: null });
      await save(rc);
      if (page.isDone) break;
    }
  }
  if (p.phase === "legacyCloud") {
    const legacy = rc.report.legacy;
    legacy.cloudOrphans ??= 0;
    while (true) {
      if (outOfTime(rc)) return "yield";
      const page = await rc.ctx.runQuery(internal.filesStore.pageCloudFiles, { cursor: p.cursor, numItems: pageSize, syncedAt: now() });
      await loadConnectionTenants(rc.ctx, connectionTenants, page.rows.map((e: any) => e.row.cloudConnectionId));
      const byTenant = new Map<string, CloudFileRow[]>();
      for (const entry of page.rows) {
        const tenantId = connectionTenants.get(entry.row.cloudConnectionId) ?? null;
        if (!tenantId) { legacy.cloudOrphans++; continue; }
        if (!p.tenants[tenantId]) { legacy.outOfScope++; continue; }
        try { (byTenant.get(tenantId) ?? byTenant.set(tenantId, []).get(tenantId)!).push(validateCloudFileRow(entry.row)); }
        catch { legacy.invalid++; keep(legacy.invalidIds, entry.row.id); }
      }
      for (const [tenantId, rows] of byTenant) {
        const { client } = await tenantClient(rc, tenantId);
        const result = await upsertRows(rc, client, { kind: "cloud", rows }, tenantReport(tenantId));
        const t = tenantTotals(tenantId);
        t.cloudRead += rows.length; t.cloudUpserted += result.upserted; t.rowsWritten += result.rowsWritten; t.conflicts += result.conflicts;
        p.tenants[tenantId].cloudCount += rows.length;
      }
      p.cursor = page.isDone ? null : page.continueCursor;
      if (page.isDone) Object.assign(p, { phase: "tenant", tenantIndex: 0, sub: "files", cursor: null });
      await save(rc);
      if (page.isDone) break;
    }
  }

  // 3. Per workspace: copy, sweep, finish.
  while (p.phase === "tenant" && p.tenantIndex < rc.run.tenantIds.length) {
    const tenantId = rc.run.tenantIds[p.tenantIndex];
    const state = p.tenants[tenantId];
    const next = async () => { Object.assign(p, { tenantIndex: p.tenantIndex + 1, sub: "files", cursor: null, sweep: undefined }); await save(rc); };
    if (!state) { await next(); continue; }
    const t = tenantTotals(tenantId);
    const r = tenantReport(tenantId);
    r.invalidIds ??= [];

    if (p.sub === "files") {
      while (true) {
        if (outOfTime(rc)) return "yield";
        const page = await rc.ctx.runQuery(internal.filesStore.pageFiles, { tenantId, cursor: p.cursor, numItems: pageSize, syncedAt: now() });
        const rows = validRows<FileRow>(page.rows, validateFileRow, r.invalidIds, t);
        if (page.rows.some((e: any) => e.row.driveId)) {
          await loadDriveTenants(rc.ctx, driveTenants, page.rows.map((e: any) => e.row.driveId));
          for (const entry of page.rows) if (routeRow(tenantId, entry.row.driveId, driveTenants).mismatch) t.driveTenantMismatch++;
        }
        const { client } = await tenantClient(rc, tenantId);
        const result = await upsertRows(rc, client, { kind: "files", rows }, r);
        t.read += page.rows.length; t.upserted += result.upserted; t.rowsWritten += result.rowsWritten;
        t.unchanged += result.unchanged; t.conflicts += result.conflicts; t.healed += result.healed;
        for (const entry of page.rows) state.driveCounts[driveKeyOf(entry.row.driveId)] = (state.driveCounts[driveKeyOf(entry.row.driveId)] ?? 0) + 1;
        p.cursor = page.isDone ? null : page.continueCursor;
        if (page.isDone) Object.assign(p, { sub: "cloud", cursor: null });
        await save(rc);
        if (page.isDone) break;
      }
    }
    if (p.sub === "cloud") {
      while (true) {
        if (outOfTime(rc)) return "yield";
        const page = await rc.ctx.runQuery(internal.filesStore.pageCloudFiles, { tenantId, cursor: p.cursor, numItems: pageSize, syncedAt: now() });
        const rows = validRows<CloudFileRow>(page.rows, validateCloudFileRow, r.invalidIds, t);
        const { client } = await tenantClient(rc, tenantId);
        const result = await upsertRows(rc, client, { kind: "cloud", rows }, r);
        t.cloudRead += page.rows.length; t.cloudUpserted += result.upserted; t.rowsWritten += result.rowsWritten; t.conflicts += result.conflicts;
        state.cloudCount += page.rows.length;
        p.cursor = page.isDone ? null : page.continueCursor;
        if (page.isDone) Object.assign(p, { sub: "sweep", cursor: null });
        await save(rc);
        if (page.isDone) break;
      }
    }
    if (p.sub === "sweep") {
      const outcome = await sweepTenant(rc, tenantId, state, t);
      if (outcome === "yield") return "yield";
      Object.assign(p, { sub: "finish", sweep: undefined });
      await save(rc);
    }
    if (p.sub === "finish") {
      const finished = await rc.ctx.runMutation(internal.filesStore.finishTenantBackfill, { tenantId, runId: rc.runId });
      r.status = finished.ok ? (t.conflicts || t.invalid ? "completed_with_issues" : "completed") : "superseded";
      r.needsAnotherPass = Boolean(finished.needsBackfill) || t.conflicts > 0;
      delete p.tenants[tenantId].driveCounts;
      await next();
    }
  }
  return "done";
}

// Deletes Turso rows that Convex no longer has. Never touches rows written at
// or after this pass started (agent mirrors and this pass's own copies).
async function sweepTenant(rc: RunContext, tenantId: string, state: any, t: any): Promise<"done" | "yield"> {
  const { client } = await tenantClient(rc, tenantId);
  const before = state.passStartedAt as number;
  const p = rc.position;
  if (!p.sweep) {
    const [grouped] = await client.execute([{ sql: "SELECT drive_id, COUNT(*) AS n FROM files GROUP BY drive_id" }]);
    const drives = grouped.rows.map(row => ({ key: driveKeyOf(row.drive_id as string | null), turso: Number(row.n) }))
      .map(drive => ({ ...drive, convex: state.driveCounts[drive.key] ?? 0 }))
      .filter(drive => drive.turso > drive.convex);
    const [cloud] = await client.execute([{ sql: "SELECT COUNT(*) AS n FROM cloud_files" }]);
    p.sweep = { drives, index: 0, cursor: null, cloud: Number(cloud.rows[0].n) > state.cloudCount, cloudCursor: null };
    await save(rc);
  }
  const sweep = p.sweep;
  while (sweep.index < sweep.drives.length) {
    if (outOfTime(rc)) return "yield";
    const drive = sweep.drives[sweep.index];
    if (drive.convex === 0 && drive.key !== "") {
      // (a) A drive with no Convex rows in this workspace: purged or foreign.
      const [deleted] = await client.execute([{ sql: "DELETE FROM files WHERE id IN (SELECT id FROM files WHERE drive_id = ? AND synced_at < ? LIMIT 1000)", args: [drive.key, before] }]);
      t.swept += deleted.affectedRowCount;
      if (deleted.affectedRowCount < 1000) Object.assign(sweep, { index: sweep.index + 1, cursor: null });
      await save(rc);
      continue;
    }
    // (b) More rows in Turso than Convex: check each older row's existence.
    const page = await tursoDrivePage(client, drive.key, sweep.cursor, TURSO_PAGE, "id, path, synced_at");
    const candidates = page.rows.filter(row => Number(row.synced_at) < before).map(row => String(row.id));
    for (let i = 0; i < candidates.length; i += 1000) {
      const chunk = candidates.slice(i, i + 1000);
      const present = new Set(await rc.ctx.runQuery(internal.filesStore.existingIds, { table: "files", ids: chunk }));
      const stale = chunk.filter(id => !present.has(id));
      for (let j = 0; j < stale.length; j += 500) {
        const ids = stale.slice(j, j + 500);
        const [deleted] = await client.execute([{ sql: `DELETE FROM files WHERE synced_at < ? AND id IN (${ids.map(() => "?").join(",")})`, args: [before, ...ids] }]);
        t.swept += deleted.affectedRowCount;
      }
    }
    if (page.next) sweep.cursor = page.next; else Object.assign(sweep, { index: sweep.index + 1, cursor: null });
    await save(rc);
  }
  while (sweep.cloud) {
    if (outOfTime(rc)) return "yield";
    const [page] = await client.execute([{ sql: "SELECT id, synced_at FROM cloud_files WHERE id > ? ORDER BY id LIMIT ?", args: [sweep.cloudCursor ?? "", TURSO_PAGE] }]);
    const candidates = page.rows.filter(row => Number(row.synced_at) < before).map(row => String(row.id));
    for (let i = 0; i < candidates.length; i += 1000) {
      const chunk = candidates.slice(i, i + 1000);
      const present = new Set(await rc.ctx.runQuery(internal.filesStore.existingIds, { table: "cloudFiles", ids: chunk }));
      const stale = chunk.filter(id => !present.has(id));
      if (stale.length) {
        const [deleted] = await client.execute([{ sql: `DELETE FROM cloud_files WHERE synced_at < ? AND id IN (${stale.map(() => "?").join(",")})`, args: [before, ...stale] }]);
        t.cloudSwept += deleted.affectedRowCount;
      }
    }
    if (page.rows.length === TURSO_PAGE) sweep.cloudCursor = String(page.rows[page.rows.length - 1].id); else sweep.cloud = false;
    await save(rc);
  }
  return "done";
}

async function tursoDrivePage(client: PipelineClient, driveKey: string, cursor: { path: string; id: string } | null, limit: number, columns = "*") {
  const args: (string | number)[] = [];
  let where: string, order: string;
  if (driveKey === "") {
    // NULL drive ids are not unique by path; page by (path, id).
    where = "drive_id IS NULL"; order = "path, id";
    if (cursor) { where += " AND (path > ? OR (path = ? AND id > ?))"; args.push(cursor.path, cursor.path, cursor.id); }
  } else {
    where = "drive_id = ?"; order = "path"; args.push(driveKey);
    if (cursor) { where += " AND path > ?"; args.push(cursor.path); }
  }
  const [result] = await client.execute([{ sql: `SELECT ${columns} FROM files WHERE ${where} ORDER BY ${order} LIMIT ?`, args: [...args, limit] }]);
  const last = result.rows[result.rows.length - 1];
  return { rows: result.rows, next: result.rows.length === limit ? { path: String(last.path), id: String(last.id) } : null };
}

async function dryRunWorker(rc: RunContext, pageSize: number, driveTenants: Map<string, string | null>): Promise<"done" | "yield"> {
  const p = rc.position;
  const inScope = new Set<string>(rc.run.tenantIds);
  rc.report.dryRun = true;
  rc.report.tenants ??= {};
  const tenant = (id: string) => (rc.report.tenants[id] ??= { rows: 0, active: 0, deleted: 0, drives: 0, cloudFiles: 0, legacyRouted: 0 });
  p.drives ??= {};
  if (p.phase === "setup") Object.assign(p, { phase: "legacy", cursor: null });
  rc.report.legacy ??= { read: 0, orphans: 0, orphanIds: [], outOfScope: 0 };
  while (p.phase === "legacy") {
    if (outOfTime(rc)) return "yield";
    const page = await rc.ctx.runQuery(internal.filesStore.pageFiles, { cursor: p.cursor, numItems: pageSize, syncedAt: 0 });
    await loadDriveTenants(rc.ctx, driveTenants, page.rows.map((e: any) => e.row.driveId));
    rc.report.legacy.read += page.rows.length;
    for (const entry of page.rows) {
      const route = routeRow(null, entry.row.driveId, driveTenants);
      if (!route.tenantId) { rc.report.legacy.orphans++; keep(rc.report.legacy.orphanIds, entry.row.id); continue; }
      if (!inScope.has(route.tenantId)) { rc.report.legacy.outOfScope++; continue; }
      const t = tenant(route.tenantId);
      t.rows++; t.legacyRouted++; if (entry.row.deletedAt === null) t.active++; else t.deleted++;
      (p.drives[route.tenantId] ??= {})[driveKeyOf(entry.row.driveId)] = 1;
    }
    p.cursor = page.isDone ? null : page.continueCursor;
    if (page.isDone) Object.assign(p, { phase: "tenant", tenantIndex: 0, sub: "files", cursor: null });
    await save(rc);
  }
  while (p.phase === "tenant" && p.tenantIndex < rc.run.tenantIds.length) {
    if (outOfTime(rc)) return "yield";
    const tenantId = rc.run.tenantIds[p.tenantIndex];
    const t = tenant(tenantId);
    if (p.sub === "files") {
      const page = await rc.ctx.runQuery(internal.filesStore.pageFiles, { tenantId, cursor: p.cursor, numItems: pageSize, syncedAt: 0 });
      for (const entry of page.rows) {
        t.rows++; if (entry.row.deletedAt === null) t.active++; else t.deleted++;
        (p.drives[tenantId] ??= {})[driveKeyOf(entry.row.driveId)] = 1;
      }
      p.cursor = page.isDone ? null : page.continueCursor;
      if (page.isDone) Object.assign(p, { sub: "cloud", cursor: null });
    } else {
      const page = await rc.ctx.runQuery(internal.filesStore.pageCloudFiles, { tenantId, cursor: p.cursor, numItems: pageSize, syncedAt: 0 });
      t.cloudFiles += page.rows.length;
      p.cursor = page.isDone ? null : page.continueCursor;
      if (page.isDone) {
        t.drives = Object.keys(p.drives[tenantId] ?? {}).length;
        delete p.drives[tenantId];
        Object.assign(p, { tenantIndex: p.tenantIndex + 1, sub: "files", cursor: null });
      }
    }
    await save(rc);
  }
  const factor = typeof p.writeFactor === "number" && p.writeFactor > 0 ? p.writeFactor : null;
  let rows = 0;
  for (const t of Object.values<any>(rc.report.tenants)) {
    t.estimatedRowsWritten = t.rows + t.cloudFiles;
    if (factor) t.estimatedRowsWrittenWithIndexes = Math.round((t.rows + t.cloudFiles) * factor);
    rows += t.rows + t.cloudFiles;
  }
  rc.totals.rows = rows;
  rc.totals.estimatedRowsWritten = rows;
  if (factor) rc.totals.estimatedRowsWrittenWithIndexes = Math.round(rows * factor);
  return "done";
}

export const backfill = internalAction({
  args: { runId: v.string() },
  handler: async (ctx, args): Promise<any> => await withLease(ctx, args.runId, backfillWorker, "backfill"),
});

// ---- Verify --------------------------------------------------------------

interface DriveDigest { total: number; active: number; sum: string; recent?: number }

function addFileDigest(acc: Record<string, DriveDigest>, row: FileRow) {
  const key = driveKeyOf(row.driveId);
  const drive = acc[key] ??= { total: 0, active: 0, sum: "0" };
  drive.total++;
  if (row.deletedAt === null) drive.active++;
  drive.sum = addDigest(drive.sum, canonicalFileRow(row));
}

function reservoir(state: { seen: number; ids: string[] }, id: string) {
  state.seen++;
  if (state.ids.length < SAMPLE_SIZE) state.ids.push(id);
  else {
    const slot = Math.floor(Math.random() * state.seen);
    if (slot < SAMPLE_SIZE) state.ids[slot] = id;
  }
}

async function verifyWorker(rc: RunContext): Promise<"done" | "yield"> {
  const p = rc.position;
  const pageSize = Math.min(500, Math.max(1, p.pageSize ?? DEFAULT_PAGE));
  rc.report.tenants ??= {};
  const startedAt = rc.run.startedAt as number;
  const driveTenants = new Map<string, string | null>();
  const connectionTenants = new Map<string, string | null>();

  while (p.tenantIndex < rc.run.tenantIds.length) {
    const tenantId = rc.run.tenantIds[p.tenantIndex];
    const out = rc.report.tenants[tenantId] ??= {};
    const next = async () => { Object.assign(p, { tenantIndex: p.tenantIndex + 1, sub: undefined, cursor: null, acc: undefined }); await save(rc); };
    if (!p.sub) {
      const db = await rc.ctx.runQuery(internal.filesStore.tenantDatabase, { tenantId });
      if (db?.primary === "turso") {
        // Convex is no longer this workspace's copy; there is nothing to compare.
        Object.assign(out, { verdict: "SKIPPED", reason: "workspace is on Turso" });
        await next();
        continue;
      }
      const counts = await rc.ctx.runQuery(internal.filesStore.tenantFileCounts, { tenantId });
      if (!db?.ready) {
        out.verdict = counts.hasFiles || counts.hasCloudFiles ? "FAIL" : "PASS";
        out.reason = counts.hasFiles || counts.hasCloudFiles ? "no ready database" : "no rows and no database";
        if (db) await rc.ctx.runMutation(internal.filesStore.recordVerifyResult, { tenantId, runId: rc.runId, verdict: out.verdict });
        await next();
        continue;
      }
      // A PASS counts only if this generation is unchanged when the verdict is recorded.
      const generation = await rc.ctx.runQuery(internal.filesStore.catalogGenerationOf, { tenantId });
      Object.assign(p, { sub: "convex", cursor: null, acc: { generation, convex: {}, convexCloud: { total: 0, active: 0, sum: "0" }, sample: { seen: 0, ids: [] },
        turso: {}, tursoCloud: { total: 0, active: 0, sum: "0" }, invalid: [], legacyDone: false } });
      await save(rc);
    }
    const acc = p.acc;
    const { client } = await tenantClient(rc, tenantId);

    // A. Convex digests per drive (own rows, then legacy rows routed here).
    while (p.sub === "convex") {
      if (outOfTime(rc)) return "yield";
      const legacy = acc.legacyDone === "files";
      const page = await rc.ctx.runQuery(internal.filesStore.pageFiles, { ...(legacy ? {} : { tenantId }), cursor: p.cursor, numItems: pageSize, syncedAt: 0 });
      if (legacy) await loadDriveTenants(rc.ctx, driveTenants, page.rows.map((e: any) => e.row.driveId));
      for (const entry of page.rows) {
        if (legacy && routeRow(null, entry.row.driveId, driveTenants).tenantId !== tenantId) continue;
        let row: FileRow;
        try { row = validateFileRow(entry.row); } catch { keep(acc.invalid, `convex:${entry.row.id}`); continue; }
        addFileDigest(acc.convex, row);
        reservoir(acc.sample, row.id);
      }
      p.cursor = page.isDone ? null : page.continueCursor;
      if (page.isDone) {
        if (!legacy) acc.legacyDone = "files"; else Object.assign(p, { sub: "convexCloud" });
        p.cursor = null;
      }
      await save(rc);
    }
    while (p.sub === "convexCloud") {
      if (outOfTime(rc)) return "yield";
      const legacy = acc.legacyDone === "cloud";
      const page = await rc.ctx.runQuery(internal.filesStore.pageCloudFiles, { ...(legacy ? {} : { tenantId }), cursor: p.cursor, numItems: pageSize, syncedAt: 0 });
      if (legacy) await loadConnectionTenants(rc.ctx, connectionTenants, page.rows.map((e: any) => e.row.cloudConnectionId));
      for (const entry of page.rows) {
        if (legacy && connectionTenants.get(entry.row.cloudConnectionId) !== tenantId) continue;
        try {
          const row = validateCloudFileRow(entry.row);
          acc.convexCloud.total++; acc.convexCloud.sum = addDigest(acc.convexCloud.sum, canonicalCloudFileRow(row));
        } catch { keep(acc.invalid, `convex:${entry.row.id}`); }
      }
      p.cursor = page.isDone ? null : page.continueCursor;
      if (page.isDone) {
        if (!legacy) acc.legacyDone = "cloud"; else Object.assign(p, { sub: "turso", tursoDrives: null, driveIndex: 0 });
        p.cursor = null;
      }
      await save(rc);
    }

    // B. Turso digests per drive, by (drive_id, path) keyset pages.
    if (p.sub === "turso") {
      if (!p.tursoDrives) {
        const [grouped] = await client.execute([{ sql: "SELECT drive_id FROM files GROUP BY drive_id" }]);
        p.tursoDrives = grouped.rows.map(row => driveKeyOf(row.drive_id as string | null));
        await save(rc);
      }
      while (p.driveIndex < p.tursoDrives.length) {
        if (outOfTime(rc)) return "yield";
        const key = p.tursoDrives[p.driveIndex];
        const page = await tursoDrivePage(client, key, p.cursor, TURSO_PAGE);
        for (const raw of page.rows) {
          let row: FileRow;
          try { row = fileRowFromSql(raw); } catch { keep(acc.invalid, `turso:${raw.id}`); continue; }
          addFileDigest(acc.turso, row);
          if (row.syncedAt >= startedAt) acc.turso[key].recent = (acc.turso[key].recent ?? 0) + 1;
        }
        if (page.next) p.cursor = page.next; else Object.assign(p, { driveIndex: p.driveIndex + 1, cursor: null });
        await save(rc);
      }
      Object.assign(p, { sub: "tursoCloud", cursor: null });
      await save(rc);
    }
    while (p.sub === "tursoCloud") {
      if (outOfTime(rc)) return "yield";
      const [page] = await client.execute([{ sql: "SELECT * FROM cloud_files WHERE id > ? ORDER BY id LIMIT ?", args: [p.cursor ?? "", TURSO_PAGE] }]);
      for (const raw of page.rows) {
        try {
          const row = cloudFileRowFromSql(raw);
          acc.tursoCloud.total++; acc.tursoCloud.sum = addDigest(acc.tursoCloud.sum, canonicalCloudFileRow(row));
          if (row.syncedAt >= startedAt) acc.tursoCloud.recent = (acc.tursoCloud.recent ?? 0) + 1;
        } catch { keep(acc.invalid, `turso:${raw.id}`); }
      }
      if (page.rows.length === TURSO_PAGE) p.cursor = String(page.rows[page.rows.length - 1].id);
      else Object.assign(p, { sub: "sample", cursor: null });
      await save(rc);
    }

    // C + D in one invocation: field sample, then duplicate groups.
    if (p.sub === "sample") {
      const sampleIssues: { id: string; fields: string[] }[] = [];
      const ids: string[] = acc.sample.ids;
      if (ids.length) {
        const convexRows = await rc.ctx.runQuery(internal.filesStore.fileRowsByIds, { ids });
        const [tursoResult] = await client.execute([{ sql: `SELECT * FROM files WHERE id IN (${ids.map(() => "?").join(",")})`, args: ids }]);
        const tursoById = new Map(tursoResult.rows.map(raw => [String(raw.id), raw]));
        for (const entry of convexRows) {
          const raw = tursoById.get(entry.row.id);
          if (!raw) { sampleIssues.push({ id: entry.row.id, fields: ["<missing in Turso>"] }); continue; }
          let left: FileRow, right: FileRow;
          try { left = validateFileRow(entry.row); right = fileRowFromSql(raw); } catch { sampleIssues.push({ id: entry.row.id, fields: ["<invalid>"] }); continue; }
          const fields = differingFields(left, right);
          if (fields.length) sampleIssues.push({ id: entry.row.id, fields });
        }
      }
      acc.sampleChecked = ids.length;
      acc.sampleIssues = sampleIssues.slice(0, MAX_IDS);
      Object.assign(p, { sub: "duplicates" });
      await save(rc);
    }
    if (p.sub === "duplicates") {
      const duplicates = await verifyDuplicates(rc, client, tenantId, driveTenants);
      acc.duplicates = duplicates;
      Object.assign(p, { sub: "verdict" });
      await save(rc);
    }
    if (p.sub === "verdict") {
      Object.assign(out, await verdictFor(rc, tenantId, acc, startedAt));
      const recorded = await rc.ctx.runMutation(internal.filesStore.recordVerifyResult, { tenantId, runId: rc.runId, verdict: out.verdict,
        ...(acc.generation !== undefined ? { catalogGeneration: acc.generation } : {}) });
      if (recorded.verdict !== out.verdict) Object.assign(out, { verdict: recorded.verdict, reason: "the catalog changed while verify ran" });
      await next();
    }
  }
  const verdicts = Object.values<any>(rc.report.tenants).map(t => t.verdict);
  rc.report.verdict = verdicts.includes("FAIL") ? "FAIL" : verdicts.includes("INCONCLUSIVE") ? "INCONCLUSIVE" : "PASS";
  return "done";
}

async function verifyDuplicates(rc: RunContext, client: PipelineClient, tenantId: string, driveTenants: Map<string, string | null>) {
  const rows: Pick<FileRow, "id" | "sizeBytes" | "fullHash" | "quickHash" | "deletedAt">[] = [];
  for (const legacy of [false, true]) {
    let cursor: string | null = null;
    for (;;) {
      const page: any = await rc.ctx.runQuery(internal.filesStore.pageFiles, { ...(legacy ? {} : { tenantId }), cursor, numItems: 500, syncedAt: 0 });
      if (legacy) await loadDriveTenants(rc.ctx, driveTenants, page.rows.map((e: any) => e.row.driveId));
      for (const entry of page.rows) {
        if (entry.row.deletedAt !== null) continue;
        if (legacy && routeRow(null, entry.row.driveId, driveTenants).tenantId !== tenantId) continue;
        rows.push({ id: entry.row.id, sizeBytes: entry.row.sizeBytes, fullHash: entry.row.fullHash, quickHash: entry.row.quickHash, deletedAt: null });
        if (rows.length > MAX_DUPLICATE_ROWS) return { skipped: `more than ${MAX_DUPLICATE_ROWS} active rows` };
      }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
  }
  const convexGroups = duplicateGroupsOf(rows);
  const [result] = await client.execute([{ sql: DUPLICATE_GROUPS_SQL }]);
  const sqlGroups: DuplicateGroup[] = result.rows.map(r => ({ k: String(r.k), n: Number(r.n), minId: String(r.min_id), maxId: String(r.max_id), bytes: Number(r.bytes) }));
  const sqlByKey = new Map(sqlGroups.map(group => [group.k, group]));
  const convexByKey = new Map(convexGroups.map(group => [group.k, group]));
  const mismatchedKeys: string[] = [];
  for (const key of new Set([...sqlByKey.keys(), ...convexByKey.keys()])) {
    const a = convexByKey.get(key), b = sqlByKey.get(key);
    if (!a || !b || a.n !== b.n || a.minId !== b.minId || a.maxId !== b.maxId || a.bytes !== b.bytes) keep(mismatchedKeys, key.slice(0, 80));
  }
  // Published groups (Duplicate Center) must exist in SQL with the same size.
  const published: string[] = [];
  let publishedNote = "checked";
  let cursor: string | null = null;
  for (;;) {
    const page: any = await rc.ctx.runQuery(internal.filesStore.publishedClusters, { tenantId, cursor });
    if (!page.current) { publishedNote = "published groups stale, skipped"; break; }
    for (const cluster of page.clusters) {
      const group = sqlByKey.get(cluster.key);
      if (!group || Math.min(group.n, 512) !== cluster.fileCount) keep(published, cluster.id);
    }
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  return { convexGroups: convexGroups.length, sqlGroups: sqlGroups.length, mismatchedKeys, publishedMismatchIds: published, published: publishedNote };
}

function digestsEqual(a: DriveDigest | undefined, b: DriveDigest | undefined) {
  return (a?.total ?? 0) === (b?.total ?? 0) && (a?.active ?? 0) === (b?.active ?? 0) && (a?.sum ?? "0") === (b?.sum ?? "0");
}

async function verdictFor(rc: RunContext, tenantId: string, acc: any, startedAt: number) {
  const drives = new Set<string>([...Object.keys(acc.convex), ...Object.keys(acc.turso)]);
  const mismatchedDrives: { driveId: string; convex: number; turso: number; reason: string }[] = [];
  for (const key of drives) {
    const a = acc.convex[key], b = acc.turso[key];
    if (!digestsEqual(a, b)) mismatchedDrives.push({ driveId: key || "<none>", convex: a?.total ?? 0, turso: b?.total ?? 0,
      reason: (a?.total ?? 0) !== (b?.total ?? 0) ? "count" : (a?.active ?? 0) !== (b?.active ?? 0) ? "active" : "checksum" });
  }
  const cloudMismatch = acc.convexCloud.total !== acc.tursoCloud.total || acc.convexCloud.sum !== acc.tursoCloud.sum;
  const duplicates = acc.duplicates ?? {};
  const duplicateMismatch = Boolean(duplicates.mismatchedKeys?.length || duplicates.publishedMismatchIds?.length);
  const issues = mismatchedDrives.length + (cloudMismatch ? 1 : 0) + (acc.sampleIssues?.length ?? 0) + (duplicateMismatch ? 1 : 0) + acc.invalid.length;
  const summary = {
    drives: drives.size, convexRows: Object.values<any>(acc.convex).reduce((n, d) => n + d.total, 0),
    tursoRows: Object.values<any>(acc.turso).reduce((n, d) => n + d.total, 0),
    convexCloudFiles: acc.convexCloud.total, tursoCloudFiles: acc.tursoCloud.total,
    mismatchedDrives: mismatchedDrives.slice(0, MAX_IDS), cloudMismatch, sampleChecked: acc.sampleChecked ?? 0, sampleIssues: acc.sampleIssues ?? [],
    duplicates, invalidIds: acc.invalid,
  };
  if (!issues) return { verdict: "PASS", ...summary };
  // A mismatch is inconclusive only where there was activity after verify
  // started: a later dirty mark, a later scan session, or rows mirrored later.
  const activity = await rc.ctx.runQuery(internal.filesStore.verifyActivity, { tenantId, since: startedAt });
  const dirtyLater = activity.mirrorDirtySince !== null && activity.mirrorDirtySince >= startedAt;
  const recentRows = Object.values<any>(acc.turso).some(d => (d.recent ?? 0) > 0) || (acc.tursoCloud.recent ?? 0) > 0;
  const tenantActive = dirtyLater || activity.scanDriveIds.length > 0 || recentRows;
  const driveActive = (key: string) => dirtyLater || activity.scanDriveIds.includes(key) || (acc.turso[key]?.recent ?? 0) > 0;
  const explained = mismatchedDrives.every(d => driveActive(d.driveId === "<none>" ? "" : d.driveId)) &&
    (!cloudMismatch || dirtyLater || (acc.tursoCloud.recent ?? 0) > 0) &&
    (!acc.sampleIssues?.length || tenantActive) && (!duplicateMismatch || tenantActive) && !acc.invalid.length;
  return { verdict: explained ? "INCONCLUSIVE" : "FAIL", activity: { tenantActive, scanDrives: activity.scanDriveIds.length }, ...summary };
}

export const verify = internalAction({
  args: { runId: v.string() },
  handler: async (ctx, args): Promise<any> => await withLease(ctx, args.runId, verifyWorker, "verify"),
});

// ---- Reverse run (PR B, D9) -------------------------------------------------
//
// Copies a Turso workspace back into Convex while its catalog writes are
// frozen: after a grace period for in-flight writes, (1) deletes the
// workspace's Convex rows that Turso no longer has (done first, so rows this
// run inserts are never swept), (2) patches the Convex rows that Turso has
// and inserts Turso-created rows with new ids, for files and cloud files,
// skipping (and counting) rows on another workspace's drive or connection
// and clearing (and counting) project links that are missing or another
// workspace's, (3) points active quarantine items at the new ids, (4) returns the
// workspace to dual. A dry run counts only and freezes nothing.

async function reverseWorker(rc: RunContext): Promise<"done" | "yield"> {
  const p = rc.position;
  const tenantId: string = rc.run.tenantIds[0];
  const dryRun: boolean = rc.run.dryRun;
  const t = rc.totals;
  for (const key of ["swept", "patched", "unchanged", "inserted", "skippedForeign", "clearedForeignProject", "cloudSwept", "cloudPatched", "cloudUnchanged",
    "cloudInserted", "cloudSkippedForeign", "cloudClearedForeignProject", "remapped", "unmapped"]) t[key] ??= 0;
  if (p.phase === "grace") {
    const wait = p.graceUntil - now();
    if (wait > 0) { rc.delayMs = wait; return "yield"; }
    Object.assign(p, { phase: "sweep", cursor: null });
    await save(rc);
  }
  const { client } = await tenantClient(rc, tenantId);
  const tables = { sweep: ["files", "files"], cloudSweep: ["cloudFiles", "cloud_files"] } as const;
  for (const phase of ["sweep", "cloudSweep"] as const) {
    while (p.phase === phase) {
      if (outOfTime(rc)) return "yield";
      const [table, sqlTable] = tables[phase];
      const page = await rc.ctx.runQuery(internal.filesStore.reverseConvexPage, { tenantId, table, cursor: p.cursor });
      const present = new Set<string>();
      for (let i = 0; i < page.ids.length; i += 200) {
        const ids = page.ids.slice(i, i + 200);
        const [found] = await client.execute([{ sql: `SELECT id FROM ${sqlTable} WHERE id IN (${ids.map(() => "?").join(",")})`, args: ids }]);
        for (const row of found.rows) present.add(String(row.id));
      }
      const missing = page.ids.filter((id: string) => !present.has(id));
      if (missing.length && !dryRun) {
        const result = await rc.ctx.runMutation(internal.filesStore.reverseDeleteRows, { runId: rc.runId, lease: rc.lease, tenantId, table, ids: missing });
        if (!result.ok) throw new LostLease();
      }
      t[phase === "sweep" ? "swept" : "cloudSwept"] += missing.length;
      p.cursor = page.isDone ? null : page.continueCursor;
      if (page.isDone) Object.assign(p, phase === "sweep" ? { phase: "cloudSweep", cursor: null } : { phase: "copy", cursor: "" });
      await save(rc);
    }
  }
  const copies = { copy: ["files", "files", fileRowFromSql, ""], cloudCopy: ["cloudFiles", "cloud_files", cloudFileRowFromSql, "cloud"] } as const;
  for (const phase of ["copy", "cloudCopy"] as const) {
    while (p.phase === phase) {
      if (outOfTime(rc)) return "yield";
      const [table, sqlTable, fromSql, prefix] = copies[phase];
      const [page] = await client.execute([{ sql: `SELECT * FROM ${sqlTable} WHERE id > ? ORDER BY id LIMIT 500`, args: [p.cursor ?? ""] }]);
      const rows = page.rows.map(raw => (fromSql as (raw: any) => any)(raw));
      if (rows.length) {
        const result = await rc.ctx.runMutation(internal.filesStore.reverseApplyRows, { runId: rc.runId, lease: rc.lease, tenantId, table, rows, dryRun });
        if (!result.ok) throw new LostLease();
        const key = (name: string) => prefix ? `${prefix}${name[0].toUpperCase()}${name.slice(1)}` : name;
        t[key("patched")] += result.patched; t[key("unchanged")] += result.unchanged; t[key("inserted")] += result.inserted;
        t[key("skippedForeign")] += result.skippedForeign; t[key("clearedForeignProject")] += result.clearedForeignProject;
        p.cursor = String(rows[rows.length - 1].id);
      }
      if (rows.length < 500) Object.assign(p, phase === "copy" ? { phase: "cloudCopy", cursor: "" } : { phase: dryRun ? "finish" : "remap", cursor: null });
      await save(rc);
    }
  }
  // (3) Quarantine items, 500 per page: ids that are Turso-created or no
  // longer resolve (after a PR C purge every row has a new Convex id) are
  // looked up in Turso by id and remapped by (drive, path).
  while (p.phase === "remap") {
    if (outOfTime(rc)) return "yield";
    const page: { items: { itemId: string; ids: string[] }[]; continueCursor: string; isDone: boolean } =
      await rc.ctx.runQuery(internal.filesStore.reverseRemapCandidates, { tenantId, cursor: p.cursor ?? null });
    const ids = [...new Set(page.items.flatMap(item => item.ids))];
    const keys = new Map<string, { id: string; driveId: string | null; path: string }>();
    const statements = [];
    for (let i = 0; i < ids.length; i += MAX_IDS_PER_SELECT) {
      const chunk = ids.slice(i, i + MAX_IDS_PER_SELECT);
      statements.push({ sql: `SELECT id, drive_id, path FROM files WHERE id IN (${chunk.map(() => "?").join(",")})`, args: chunk });
    }
    for (const found of statements.length ? await client.execute(statements) : [])
      for (const row of found.rows) keys.set(String(row.id), { id: String(row.id), driveId: row.drive_id === null ? null : String(row.drive_id), path: String(row.path) });
    const items = page.items.map(item => ({ itemId: item.itemId, keys: item.ids.flatMap(id => keys.has(id) ? [keys.get(id)!] : []) }));
    t.unmapped += page.items.reduce((n, item) => n + item.ids.filter(id => !keys.has(id)).length, 0);
    const withKeys = items.filter(item => item.keys.length);
    if (withKeys.length) {
      const result = await rc.ctx.runMutation(internal.filesStore.reverseRemap, { runId: rc.runId, lease: rc.lease, tenantId, items: withKeys });
      if (!result.ok) throw new LostLease();
      t.remapped += result.remapped; t.unmapped += result.unmapped;
    }
    if (page.isDone) Object.assign(p, { phase: "finish", cursor: null }); else p.cursor = page.continueCursor;
    await save(rc);
  }
  if (p.phase === "finish") {
    rc.report.dryRun = dryRun;
    if (dryRun) return "done";
    const finished = await rc.ctx.runMutation(internal.filesStore.finishReverse, { runId: rc.runId, lease: rc.lease, tenantId });
    if (!finished.ok) throw new Error(`The reverse run cannot finish: ${finished.reason}. Resolve it, then resume the run.`);
    rc.report.status = "returned_to_dual";
  }
  return "done";
}

export const reverse = internalAction({
  args: { runId: v.string() },
  handler: async (ctx, args): Promise<any> => await withLease(ctx, args.runId, reverseWorker, "reverse"),
});

// ---- Purge (PR C) -------------------------------------------------------------
//
// Deletes one switched workspace's old Convex file and cloud-file rows
// (filesStorePurge.ts has the checks and the mutations): (1) drain the
// workspace's analysis scratch rows, (2) check every row against Turso without
// deleting anything (REFUSED unless Turso holds each one with the same
// identity, or a removed drive explains its absence), (3) the gate re-checks
// and marks the drives, (4) delete page by page, re-checking each page first,
// (5) finish once nothing is left. A dry run does (2) only. Paths stay in this
// action's memory; position, totals and report hold ids and counts.

type PurgeSegment = "files" | "legacyFiles" | "cloud" | "legacyCloud";
const PURGE_SEGMENTS: PurgeSegment[] = ["files", "legacyFiles", "cloud", "legacyCloud"];
interface PurgeRow { id: string; driveId?: string | null; path?: string; provider?: string; providerFileId?: string }
interface PurgePage { rows: PurgeRow[]; drives: Record<string, "owned" | "gone" | "foreign">; isDone: boolean; cursor: string | null; driveAfter: number | null; driveId: string | null }

/** Why each Convex row of a page may (present, removedDrive) or may not (unexplained, mismatch) be deleted. */
async function classifyPurgePage(client: PipelineClient, segment: PurgeSegment, page: PurgePage) {
  const cloud = segment === "cloud" || segment === "legacyCloud";
  const out = { present: [] as string[], removedDrive: [] as string[], unexplained: [] as string[], mismatch: [] as string[] };
  if (!page.rows.length) return out;
  const ids = page.rows.map(row => row.id);
  const statements = [];
  for (let i = 0; i < ids.length; i += MAX_IDS_PER_SELECT) {
    const chunk = ids.slice(i, i + MAX_IDS_PER_SELECT);
    statements.push({ sql: cloud ? `SELECT id, provider, provider_file_id FROM cloud_files WHERE id IN (${placeholders(chunk.length)})`
      : `SELECT id, drive_id, path FROM files WHERE id IN (${placeholders(chunk.length)})`, args: chunk });
  }
  const found = new Map<string, any>();
  for (const result of await client.execute(statements)) for (const raw of result.rows) found.set(String(raw.id), raw);
  // A row missing in Turso is explained only by its drive having been removed:
  // the drive row is gone in Convex and Turso holds no row for that drive.
  const goneDrives = [...new Set(page.rows.filter(row => !cloud && !found.has(row.id) && row.driveId && page.drives[row.driveId] === "gone").map(row => row.driveId!))];
  const tursoHasDrive = new Map<string, boolean>();
  if (goneDrives.length) {
    const results = await client.execute(goneDrives.map(driveId => ({ sql: "SELECT 1 AS n FROM files WHERE drive_id = ? LIMIT 1", args: [driveId] })));
    goneDrives.forEach((driveId, i) => tursoHasDrive.set(driveId, results[i].rows.length > 0));
  }
  for (const row of page.rows) {
    const raw = found.get(row.id);
    if (raw) {
      const same = cloud ? raw.provider === row.provider && raw.provider_file_id === row.providerFileId
        : (raw.drive_id ?? null) === (row.driveId ?? null) && raw.path === row.path;
      (same ? out.present : out.mismatch).push(row.id);
    } else if (!cloud && row.driveId && tursoHasDrive.get(row.driveId) === false) out.removedDrive.push(row.id);
    else out.unexplained.push(row.id);
  }
  return out;
}

function advancePurgeWalk(p: any, page: PurgePage) {
  if (page.isDone) Object.assign(p, { segment: PURGE_SEGMENTS[PURGE_SEGMENTS.indexOf(p.segment) + 1] ?? null, cursor: null, driveAfter: null, driveId: null });
  else Object.assign(p, { cursor: page.cursor, driveAfter: page.driveAfter, driveId: page.driveId });
}

async function purgeWorker(rc: RunContext): Promise<"done" | "yield"> {
  const p = rc.position;
  const tenantId: string = rc.run.tenantIds[0];
  const dryRun: boolean = rc.run.dryRun;
  const t = rc.totals, r = rc.report;
  for (const segment of PURGE_SEGMENTS) t[segment] ??= { checked: 0, present: 0, removedDrive: 0, unexplained: 0, mismatch: 0, deleted: 0, skipped: 0 };
  t.drainCalls ??= 0;
  r.dryRun = dryRun;
  r.unexplainedIds ??= []; r.mismatchIds ??= []; r.removedDriveIds ??= [];
  const restartWalk = (phase: string) => Object.assign(p, { phase, segment: "files", cursor: null, driveAfter: null, driveId: null });
  const nextPage = async (): Promise<PurgePage> => await rc.ctx.runQuery(internal.filesStorePurge.purgePage,
    { tenantId, segment: p.segment, cursor: p.cursor ?? null, driveAfter: p.driveAfter ?? null, driveId: p.driveId ?? null });

  // 1. Drain: the analysis scratch tables stay (convex/dual workspaces use them); this workspace's leftovers go.
  if (p.phase === "drain") {
    for (;;) {
      if (outOfTime(rc)) return "yield";
      const drained = await rc.ctx.runMutation(internal.analysisWorkspace.drainTenant, { tenantId });
      t.drainCalls++;
      if (drained.done) {
        if (drained.activeKept > 0) { await save(rc); throw new Error(`${drained.activeKept} analysis workspace(s) still active; resume after they expire.`); }
        restartWalk("check");
        await save(rc);
        break;
      }
      if (t.drainCalls % 25 === 0) await save(rc);
    }
  }

  // 2. Check every row; nothing is deleted.
  if (p.phase === "check") {
    if (dryRun && !r.leftovers) r.leftovers = await rc.ctx.runQuery(internal.filesStorePurge.purgeLeftovers, { tenantId });
    const { client } = await tenantClient(rc, tenantId);
    while (p.segment) {
      if (outOfTime(rc)) return "yield";
      const page = await nextPage();
      const result = await classifyPurgePage(client, p.segment, page);
      const st = t[p.segment];
      st.checked += page.rows.length; st.present += result.present.length; st.removedDrive += result.removedDrive.length;
      st.unexplained += result.unexplained.length; st.mismatch += result.mismatch.length;
      for (const id of result.unexplained) keep(r.unexplainedIds, id);
      for (const id of result.mismatch) keep(r.mismatchIds, id);
      for (const id of result.removedDrive) keep(r.removedDriveIds, id);
      advancePurgeWalk(p, page);
      await save(rc);
    }
    const unexplained = PURGE_SEGMENTS.reduce((n, segment) => n + t[segment].unexplained, 0);
    const mismatch = PURGE_SEGMENTS.reduce((n, segment) => n + t[segment].mismatch, 0);
    r.verdict = unexplained || mismatch ? "REFUSED" : "PASS";
    if (r.verdict === "REFUSED") {
      r.status = "refused";
      if (!dryRun) {
        const audited = await rc.ctx.runMutation(internal.filesStorePurge.recordPurgeRefused, { runId: rc.runId, lease: rc.lease, tenantId, unexplained, mismatch });
        if (!audited.ok) throw new LostLease();
      }
      return "done";
    }
    if (dryRun) { r.status = "checked"; return "done"; }
    p.phase = "gate";
    await save(rc);
  }

  // 3. Gate: re-check, record the purge, mark the drives.
  if (p.phase === "gate") {
    const gate = await rc.ctx.runMutation(internal.filesStorePurge.purgeGate, { runId: rc.runId, lease: rc.lease, tenantId });
    if (!gate.ok) {
      if (gate.lostLease) throw new LostLease();
      throw new Error(`The purge gate refused: ${gate.failures.join(" ")}`);
    }
    p.gateAt = gate.gateAt;
    t.markedDrives = gate.marked;
    restartWalk("delete");
    await save(rc);
  }

  // 4. Delete, re-checking each page against Turso first.
  if (p.phase === "delete") {
    const { client } = await tenantClient(rc, tenantId);
    while (p.segment) {
      if (outOfTime(rc)) return "yield";
      const page = await nextPage();
      if (page.rows.length) {
        const result = await classifyPurgePage(client, p.segment, page);
        const changed = [...result.unexplained, ...result.mismatch];
        if (changed.length)
          throw new Error(`${changed.length} row(s) changed in Turso since the check (first: ${changed[0]}); nothing on this page was deleted. Cancel and run the purge again to re-check.`);
        const deleted = await rc.ctx.runMutation(internal.filesStorePurge.purgeDeleteRows,
          { runId: rc.runId, lease: rc.lease, tenantId, segment: p.segment, ids: [...result.present, ...result.removedDrive] });
        if (!deleted.ok) {
          if (deleted.lostLease) throw new LostLease();
          throw new Error(`The purge stopped: ${deleted.reason}.`);
        }
        t[p.segment].deleted += deleted.deleted; t[p.segment].skipped += deleted.skipped;
      }
      advancePurgeWalk(p, page);
      await save(rc);
    }
    p.phase = "finish";
    await save(rc);
  }

  // 5. Finish once nothing of this workspace is left in Convex.
  if (p.phase === "finish") {
    const deleted = PURGE_SEGMENTS.reduce((n, segment) => n + t[segment].deleted, 0);
    const finished = await rc.ctx.runMutation(internal.filesStorePurge.finishPurge, { runId: rc.runId, lease: rc.lease, tenantId, deleted });
    if (!finished.ok) {
      if (finished.lostLease) throw new LostLease();
      throw new Error(`The purge cannot finish: ${finished.reason}. Resolve it, then resume the run.`);
    }
    Object.assign(r, { verdict: "PASS", status: "purged" });
  }
  return "done";
}

export const purge = internalAction({
  args: { runId: v.string() },
  handler: async (ctx, args): Promise<any> => await withLease(ctx, args.runId, purgeWorker, "purge"),
});

// ---- Rows-written measurement (dev only) ----------------------------------

const MEASURE_DRIVE = "driveos-measure";
function measureRow(i: number, patch: Partial<FileRow> = {}): FileRow {
  return {
    id: `measure-${String(i).padStart(6, "0")}`, driveId: MEASURE_DRIVE, machineId: null, projectId: null, source: "local",
    path: `/driveos-synthetic/measure/${i}.mov`, name: `${i}.mov`, extension: "mov", sizeBytes: 2_000_000 + i,
    createdAtFile: 1_700_000_000_000.5, modifiedAtFile: 1_700_000_000_000.5 + i, lastSeenAt: 1_700_000_000_000, deletedAt: null,
    observationRevision: 1, quickHash: `mq${i}`, fullHash: null, classification: "RAW", riskLevel: "green", storageTier: "hot",
    isGenerated: false, isRaw: true, isFinal: false, isProjectFile: false, metadata: null, syncedAt: now(), ...patch,
  };
}

// Builds the v1 (0001: rowid table, TEXT primary key, 5 indexes) and v2 (0002:
// WITHOUT ROWID, 4 indexes) files DDL under another table name, taken from the
// embedded migrations so the measurement uses exactly the shipped schema.
export function measureTableStatements(table: "measure_v1" | "measure_v2"): string[] {
  const version = table === "measure_v1" ? 1 : 2;
  const migration = MIGRATIONS.find(m => m.version === version)!;
  const create = migration.statements.find(sql => /^CREATE TABLE (IF NOT EXISTS )?files(_v2)? \(/.test(sql))!;
  const indexes = migration.statements.filter(sql => /^CREATE (UNIQUE )?INDEX (IF NOT EXISTS )?files_\w+ ON files\(/.test(sql));
  return [
    create.replace(/^CREATE TABLE (IF NOT EXISTS )?files(_v2)? \(/, `CREATE TABLE ${table} (`),
    ...indexes.map(sql => sql.replace(/INDEX (IF NOT EXISTS )?files_(\w+) ON files\(/, `INDEX ${table}_$2 ON ${table}(`)),
  ];
}

async function schemaCompare(client: PipelineClient, count: number) {
  const tables = ["measure_v1", "measure_v2"] as const;
  const drop = tables.map(table => ({ sql: `DROP TABLE IF EXISTS ${table}` }));
  await client.execute(drop);
  const out: Record<string, any> = {};
  try {
    for (const table of tables) {
      await client.execute(measureTableStatements(table).map(sql => ({ sql })));
      const columns = FILE_COLUMNS.join(",");
      const rows = Array.from({ length: count }, (_, i) => measureRow(i, { syncedAt: 1 }));
      const ids = rows.map(row => row.id);
      const byIds = (sql: string, args: (string | number | null)[] = []) => {
        const stmts = [];
        for (let i = 0; i < ids.length; i += 200) {
          const chunk = ids.slice(i, i + 200);
          stmts.push({ sql: `${sql} WHERE id IN (${chunk.map(() => "?").join(",")})`, args: [...args, ...chunk] });
        }
        return stmts;
      };
      const insert = upsertFileRowsStatements(rows).map(stmt => ({ ...stmt, sql: stmt.sql.replace(/^INSERT INTO files /, `INSERT INTO ${table} `)
        .replace(/ON CONFLICT\(id\)[\s\S]*$/, "") }));
      // The PR A upsert fence on an unchanged row: must write nothing.
      const resave = upsertFileRowsStatements(rows.map(row => ({ ...row, syncedAt: 2 }))).map(stmt => ({ ...stmt,
        sql: stmt.sql.replace(/^INSERT INTO files /, `INSERT INTO ${table} `).replace(/\bfiles\./g, `${table}.`) }));
      // Order matters: the unchanged re-save runs while rows still equal the inserted ones.
      const steps: [string, { sql: string; args?: any[] }[]][] = [
        ["insert", insert],
        ["resaveUnchanged", resave],
        ["hashChange", byIds(`UPDATE ${table} SET full_hash = 'mf' || id, observation_revision = observation_revision + 1`)],
        ["softDelete", byIds(`UPDATE ${table} SET deleted_at = ?, observation_revision = observation_revision + 1`, [1_700_000_100_000])],
      ];
      const result: Record<string, any> = { columns: columns.split(",").length, indexes: measureTableStatements(table).length - 1 };
      for (const [name, statements] of steps) {
        const results = await client.execute(statements);
        const rowsWritten = results.reduce((n, r) => n + (r.rowsWritten ?? 0), 0);
        result[name] = { statements: statements.length, affected: results.reduce((n, r) => n + r.affectedRowCount, 0), rowsWritten,
          perRow: Math.round((rowsWritten / count) * 100) / 100 };
      }
      out[table] = result;
    }
  } finally {
    await client.execute(drop);
  }
  return out;
}

// One scenario per call (an action may run 10 minutes). The e2e driver runs
// cleanup, insert, reupsert, update, delete, cleanup in order and reads the
// Turso usage API before and after each. "schema-compare" creates the v1 and
// v2 files schemas as measure_v1 / measure_v2, writes the same rows to both,
// reports rows written per statement kind, and drops both tables.
export const measureWrites = internalAction({
  args: { tenantId: v.string(), scenario: v.union(v.literal("insert"), v.literal("reupsert"), v.literal("update"), v.literal("delete"), v.literal("cleanup"), v.literal("usage"),
    v.literal("schema-compare")),
    rows: v.optional(v.number()) },
  handler: async (ctx, args): Promise<any> => {
    const config = requireConfig();
    if (!isNonProdDeployment()) throw new Error("measureWrites is dev-only (the dev deployment or a loopback backend).");
    const db: any = await ctx.runQuery(internal.filesStore.tenantDatabase, { tenantId: args.tenantId });
    if (!db?.hostname || (args.scenario !== "schema-compare" && !db?.ready)) throw new Error("The workspace database is not ready.");
    const count = Math.min(5000, Math.max(1, Math.floor(args.rows ?? 1000)));
    const usage = async (): Promise<{ rowsRead: number; rowsWritten: number; storageBytes: number }> => await platformFor(config).usage(db.dbName);
    if (args.scenario === "usage") return { usage: await usage() };
    const { client, token } = await databaseClient(config, { dbName: db.dbName, hostname: db.hostname });
    if (args.scenario === "schema-compare") {
      try { return { scenario: args.scenario, rows: count, ...(await schemaCompare(client, count)) }; }
      catch (error) { throw new Error(safeError(error, [config.apiToken, token])); }
    }
    try {
      let statements;
      if (args.scenario === "cleanup") statements = [{ sql: "DELETE FROM files WHERE drive_id = ?", args: [MEASURE_DRIVE] }];
      else {
        const rows = Array.from({ length: count }, (_, i) =>
          args.scenario === "update" ? measureRow(i, { observationRevision: 2, sizeBytes: 3_000_000 + i, fullHash: `mf${i}` })
            : args.scenario === "delete" ? measureRow(i, { observationRevision: 3, sizeBytes: 3_000_000 + i, fullHash: `mf${i}`, deletedAt: 1_700_000_100_000 })
              : measureRow(i));
        statements = upsertFileRowsStatements(rows);
      }
      const before = await usage();
      const results = await client.execute(statements);
      return {
        scenario: args.scenario, rows: count, statements: statements.length,
        affected: results.reduce((n, r) => n + r.affectedRowCount, 0),
        pipelineRowsWritten: results.reduce((n, r) => n + (r.rowsWritten ?? 0), 0),
        pipelineRowsRead: results.reduce((n, r) => n + (r.rowsRead ?? 0), 0),
        usageBefore: before,
      };
    } catch (error) {
      throw new Error(safeError(error, [config.apiToken, token]));
    }
  },
});
