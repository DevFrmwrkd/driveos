// FILES_BACKEND switch for the Turso file store (Convex env, read inside
// handlers, never at module scope).
//
//   unset | "convex" -> convex: no extra reads or writes anywhere
//   "dual"           -> dual: Convex stays authoritative, rows are mirrored
//   "turso"          -> dual in PR A (Turso reads ship in PR B)
//   anything else    -> convex, with a warning (a typo never creates databases)
export type FilesBackendMode = "convex" | "dual";

export function filesBackend(env: Record<string, string | undefined> = process.env):
  { requested?: string; effective: FilesBackendMode; warning?: string } {
  const requested = env.FILES_BACKEND;
  if (requested === undefined || requested === "" || requested === "convex") return { requested, effective: "convex" };
  if (requested === "dual") return { requested, effective: "dual" };
  if (requested === "turso") return { requested, effective: "dual", warning: "turso reads ship in PR B" };
  return { requested, effective: "convex", warning: "unknown FILES_BACKEND value; using convex" };
}

export const MIRROR_DIRTY_REASONS = [
  "legacy_agent_upload", "legacy_agent_delete", "agent_mirror_failed", "restore", "quarantine", "drive_purge", "cloud_upload", "dev_seed",
] as const;
export type MirrorDirtyReason = typeof MIRROR_DIRTY_REASONS[number];

/**
 * Records that a Convex file write did not reach the workspace's Turso copy,
 * so the next backfill reconciles it. In convex mode, or before the workspace
 * has a database (the first backfill copies everything), this does nothing.
 * Otherwise: one read, and at most one write (only while the mark is unset).
 */
export async function markFilesMirrorDirty(ctx: any, tenantId: string | undefined, reason: MirrorDirtyReason) {
  if (!tenantId || filesBackend().effective !== "dual") return;
  const row = await ctx.db.query("filesStoreDatabases").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).first();
  if (!row || row.mirrorDirtySince !== undefined) return;
  const now = Date.now();
  await ctx.db.patch(row._id, { mirrorDirtySince: now, mirrorDirtyReason: reason, updatedAt: now });
}
