// Outbox for file changes made by Convex mutations in workspaces on Turso
// (PR B, decision D5): finished quarantines and restores, drive removal and
// cloud metadata. No mutation can call Turso, so the mutation adds a
// catalogOutbox row in its own transaction and the drain action applies rows
// to Turso in order: one Turso transaction per change (with the catalog_state
// generation bump for file changes), then the row is deleted and
// catalogVersions moves. A failure is retried with backoff; after 10 attempts
// the row is marked stuck (audited, shown in filesStore:status) and blocks
// the rows behind it, because order matters (a quarantine must land before
// the restore of the same file).
//
// Waits for an empty outbox: Turso-mode cleanup approval, every SQL analysis
// publish step, the reverse run, and PR C's deletion.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { safeError } from "./filesStoreConfig";
import { tenantDatabase } from "./fileCatalog";
import type { FetchLike, PipelineClient } from "../packages/shared/src/filesStore/pipeline";
import { validateCloudFileRow } from "../packages/shared/src/filesStore/rows";
import { BUMP_GENERATION, markQuarantined, purgeDrivePage, restoreFile, upsertCloudFiles } from "../packages/shared/src/filesStore/catalog";
import { bumpCatalogVersion, type OutboxOp } from "./catalogOutboxQueue";
export { bumpCatalogVersion, enqueueCatalogChange, OUTBOX_PENDING_MESSAGE, outboxPending, type OutboxOp } from "./catalogOutboxQueue";

const LEASE_MS = 60_000;
const DRAIN_BUDGET_MS = 45_000;
export const MAX_OUTBOX_ATTEMPTS = 10;
const PURGE_PAGE = 500;

const backoffMs = (attempts: number) => Math.min(10 * 60_000, 5_000 * 2 ** Math.max(0, attempts - 1));

async function leaseRow(ctx: any, tenantId: string) {
  return await ctx.db.query("catalogOutboxLeases").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).first();
}

export const claimLease = internalMutation({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => {
    const registry = await ctx.db.query("filesStoreDatabases").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).first();
    // The outbox pauses during a write freeze (e.g. the reverse run).
    if (registry?.writeFreeze) return { ok: false as const, reason: "frozen" as const };
    const now = Date.now();
    const lease = await leaseRow(ctx, args.tenantId);
    if (lease && lease.expiresAt > now) return { ok: false as const, reason: "leased" as const };
    const leaseToken = crypto.randomUUID();
    if (lease) await ctx.db.patch(lease._id, { leaseToken, expiresAt: now + LEASE_MS });
    else await ctx.db.insert("catalogOutboxLeases", { tenantId: args.tenantId, leaseToken, expiresAt: now + LEASE_MS });
    return { ok: true as const, leaseToken };
  },
});

export const releaseLease = internalMutation({
  args: { tenantId: v.string(), leaseToken: v.string() },
  handler: async (ctx, args) => {
    const lease = await leaseRow(ctx, args.tenantId);
    if (lease?.leaseToken === args.leaseToken) await ctx.db.patch(lease._id, { expiresAt: 0 });
  },
});

export const nextEntry = internalQuery({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => {
    const entry = await ctx.db.query("catalogOutbox").withIndex("by_tenant_created", q => q.eq("tenantId", args.tenantId)).first();
    return entry ? { _id: String(entry._id), op: entry.op, payload: entry.payload, attempts: entry.attempts,
      nextAttemptAt: entry.nextAttemptAt ?? null, stuckAt: entry.stuckAt ?? null } : null;
  },
});

async function holdsLease(ctx: any, tenantId: string, leaseToken: string) {
  const lease = await leaseRow(ctx, tenantId);
  return Boolean(lease && lease.leaseToken === leaseToken && lease.expiresAt > Date.now());
}

export const completeEntry = internalMutation({
  args: { tenantId: v.string(), entryId: v.string(), leaseToken: v.string(), done: v.boolean(), progress: v.optional(v.any()) },
  handler: async (ctx, args) => {
    if (!(await holdsLease(ctx, args.tenantId, args.leaseToken))) return { ok: false as const };
    const id = ctx.db.normalizeId("catalogOutbox", args.entryId);
    const entry = id ? await ctx.db.get(id) : null;
    if (!entry || entry.tenantId !== args.tenantId) return { ok: false as const };
    const lease = (await leaseRow(ctx, args.tenantId))!;
    await ctx.db.patch(lease._id, { expiresAt: Date.now() + LEASE_MS });
    if (!args.done) {
      // A multi-page change (drive purge) keeps its row; progress is informational.
      await ctx.db.patch(entry._id, { payload: { ...entry.payload, progress: args.progress }, attempts: 0, nextAttemptAt: undefined, lastError: undefined });
    } else await ctx.db.delete(entry._id);
    await bumpCatalogVersion(ctx, args.tenantId);
    return { ok: true as const };
  },
});

export const failEntry = internalMutation({
  args: { tenantId: v.string(), entryId: v.string(), leaseToken: v.string(), error: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("catalogOutbox", args.entryId);
    const entry = id ? await ctx.db.get(id) : null;
    const lease = await leaseRow(ctx, args.tenantId);
    if (lease?.leaseToken === args.leaseToken) await ctx.db.patch(lease._id, { expiresAt: 0 });
    if (!entry || entry.tenantId !== args.tenantId) return { stuck: false, retryAt: null };
    const now = Date.now();
    const attempts = entry.attempts + 1;
    const lastError = args.error.slice(0, 200);
    if (attempts >= MAX_OUTBOX_ATTEMPTS) {
      await ctx.db.patch(entry._id, { attempts, lastError, stuckAt: now, nextAttemptAt: undefined });
      await ctx.db.insert("auditLogs", { tenantId: args.tenantId, action: "files_store_outbox_stuck", entityType: "catalogOutbox", entityId: String(entry._id),
        message: `A ${entry.op} change could not be saved to the Turso file store after ${attempts} attempts; later changes wait. Last error: ${lastError}`, createdAt: now });
      return { stuck: true, retryAt: null };
    }
    const retryAt = now + backoffMs(attempts);
    await ctx.db.patch(entry._id, { attempts, lastError, nextAttemptAt: retryAt });
    return { stuck: false, retryAt };
  },
});

/** Operator action after fixing the cause of a stuck change (see RUNBOOK.md). */
export const retryStuck = internalMutation({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => {
    const entries = await ctx.db.query("catalogOutbox").withIndex("by_tenant_created", q => q.eq("tenantId", args.tenantId)).take(100);
    let reset = 0;
    for (const entry of entries) if (entry.stuckAt !== undefined || entry.nextAttemptAt !== undefined) {
      await ctx.db.patch(entry._id, { attempts: 0, stuckAt: undefined, nextAttemptAt: undefined });
      reset++;
    }
    if (entries.length) await ctx.scheduler.runAfter(0, internal.catalogOutbox.drain, { tenantId: args.tenantId });
    return { reset };
  },
});

/** Applies one change. Returns false while a multi-page change has more to do. */
export async function applyOutboxEntry(client: PipelineClient, entry: { op: OutboxOp; payload: any }): Promise<{ done: boolean; progress?: any }> {
  const now = Date.now();
  const payload = entry.payload ?? {};
  switch (entry.op) {
    case "quarantined": {
      const ids: string[] = Array.isArray(payload.fileIds) ? payload.fileIds : [];
      if (ids.length) await client.executeTransaction([...ids.map(id => markQuarantined(id, payload.deletedAt, now)), BUMP_GENERATION]);
      return { done: true };
    }
    case "restored":
      await client.executeTransaction([restoreFile(payload.fileId, payload.lastSeenAt, now), BUMP_GENERATION]);
      return { done: true };
    case "purgeDrive": {
      const [page] = await client.executeTransaction([purgeDrivePage(payload.driveId, PURGE_PAGE), BUMP_GENERATION]);
      const deleted = (payload.progress?.deleted ?? 0) + page.affectedRowCount;
      return page.affectedRowCount < PURGE_PAGE ? { done: true } : { done: false, progress: { deleted } };
    }
    case "cloudUpsert": {
      // Cloud metadata is not part of the analysed file catalog: no generation bump.
      const rows = (Array.isArray(payload.rows) ? payload.rows : []).map(validateCloudFileRow);
      if (rows.length) await client.executeTransaction(upsertCloudFiles(rows));
      return { done: true };
    }
  }
}

export async function drainOutbox(ctx: any, tenantId: string, deps: { fetch?: FetchLike } = {}) {
  const lease = await ctx.runMutation(internal.catalogOutbox.claimLease, { tenantId });
  if (!lease.ok) return { status: lease.reason, applied: 0 };
  const leaseToken = lease.leaseToken as string;
  const release = () => ctx.runMutation(internal.catalogOutbox.releaseLease, { tenantId, leaseToken });
  const deadline = Date.now() + DRAIN_BUDGET_MS;
  let applied = 0;
  let db: Awaited<ReturnType<typeof tenantDatabase>> | null = null;
  for (;;) {
    const entry = await ctx.runQuery(internal.catalogOutbox.nextEntry, { tenantId });
    if (!entry) { await release(); return { status: "empty", applied }; }
    if (entry.stuckAt !== null) { await release(); return { status: "stuck", applied }; }
    if (entry.nextAttemptAt !== null && entry.nextAttemptAt > Date.now()) {
      await release();
      await ctx.scheduler.runAfter(entry.nextAttemptAt - Date.now(), internal.catalogOutbox.drain, { tenantId });
      return { status: "waiting", applied };
    }
    if (Date.now() > deadline) {
      await release();
      await ctx.scheduler.runAfter(0, internal.catalogOutbox.drain, { tenantId });
      return { status: "yielded", applied };
    }
    let outcome: { done: boolean; progress?: any };
    try {
      db ??= await tenantDatabase(ctx, tenantId, deps);
      outcome = await applyOutboxEntry(db.client, entry);
    } catch (error) {
      const failed = await ctx.runMutation(internal.catalogOutbox.failEntry, { tenantId, entryId: entry._id, leaseToken,
        error: safeError(error, db?.secrets ?? []) });
      if (failed.retryAt !== null) await ctx.scheduler.runAfter(Math.max(0, failed.retryAt - Date.now()), internal.catalogOutbox.drain, { tenantId });
      return { status: failed.stuck ? "stuck" : "failed", applied };
    }
    const saved = await ctx.runMutation(internal.catalogOutbox.completeEntry, { tenantId, entryId: entry._id, leaseToken,
      done: outcome.done, ...(outcome.progress ? { progress: outcome.progress } : {}) });
    if (!saved.ok) return { status: "lost_lease", applied };
    if (outcome.done) applied++;
  }
}

export const drain = internalAction({
  args: { tenantId: v.string() },
  handler: async (ctx, args): Promise<any> => await drainOutbox(ctx, args.tenantId),
});
