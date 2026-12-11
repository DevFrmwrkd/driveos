// The enqueue side of the catalog outbox (see catalogOutbox.ts). Kept free of
// actions and Turso imports so mutation modules (cleanup, drives, cloud) and
// their test loaders stay light.
import { internal } from "./_generated/api";

export type OutboxOp = "quarantined" | "restored" | "purgeDrive" | "cloudUpsert";

export async function bumpCatalogVersion(ctx: any, tenantId: string) {
  const row = await ctx.db.query("catalogVersions").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).first();
  const now = Date.now();
  if (row) await ctx.db.patch(row._id, { version: row.version + 1, updatedAt: now });
  else await ctx.db.insert("catalogVersions", { tenantId, version: 1, updatedAt: now });
}

/** Adds a change in the caller's transaction; schedules the drain when the outbox was empty. */
export async function enqueueCatalogChange(ctx: any, tenantId: string, op: OutboxOp, payload: Record<string, unknown>) {
  const pending = await ctx.db.query("catalogOutbox").withIndex("by_tenant_created", (q: any) => q.eq("tenantId", tenantId)).first();
  await ctx.db.insert("catalogOutbox", { tenantId, op, payload, createdAt: Date.now(), attempts: 0 });
  if (!pending) await ctx.scheduler.runAfter(0, internal.catalogOutbox.drain, { tenantId });
}

export async function outboxPending(ctx: any, tenantId: string): Promise<boolean> {
  return Boolean(await ctx.db.query("catalogOutbox").withIndex("by_tenant_created", (q: any) => q.eq("tenantId", tenantId)).first());
}

export const OUTBOX_PENDING_MESSAGE = "A recent file change is still being saved. Try again in a moment.";
export const CATALOG_PAUSED_MESSAGE = "File operations are paused for maintenance. Try again later.";

/** A write freeze (e.g. the reverse run) pauses every catalog change of a Turso workspace. */
export async function catalogFrozen(ctx: any, tenantId: string): Promise<boolean> {
  const row = await ctx.db.query("filesStoreDatabases").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).first();
  return Boolean(row?.writeFreeze);
}
