// FILES_BACKEND switch for the Turso file store (Convex env, read inside
// handlers, never at module scope).
//
//   unset | "convex" -> convex: no extra reads or writes anywhere
//   "dual"           -> dual: Convex stays authoritative, rows are mirrored
//   "turso"          -> dual for every workspace, and the gated switch command
//                       (filesStore:cutover) may move single workspaces to Turso
//   anything else    -> convex, with a warning (a typo never creates databases)
//
// A workspace that was switched (filesStoreDatabases.primary === "turso") is
// in "turso" mode whatever FILES_BACKEND or the Turso settings say: its Convex
// file rows stopped changing at the switch (and PR C may have deleted them),
// so falling back to them would serve stale data, write new files into an
// empty Convex catalog, and let the Convex analysis delete duplicate groups.
// Without Turso configured, such a workspace's catalog calls fail with "not
// configured" instead (fail closed). The only way back is the reverse run.
import { ConvexError } from "convex/values";

export type FilesBackendMode = "convex" | "dual";
export type TenantFilesMode = "convex" | "dual" | "turso";

export function filesBackend(env: Record<string, string | undefined> = process.env):
  { requested?: string; effective: FilesBackendMode; cutoverAllowed: boolean; warning?: string } {
  const requested = env.FILES_BACKEND;
  if (requested === undefined || requested === "" || requested === "convex") return { requested, effective: "convex", cutoverAllowed: false };
  if (requested === "dual") return { requested, effective: "dual", cutoverAllowed: false };
  if (requested === "turso") return { requested, effective: "dual", cutoverAllowed: true };
  return { requested, effective: "convex", cutoverAllowed: false, warning: "unknown FILES_BACKEND value; using convex" };
}

/** True when this registry row says the workspace's file rows live in Turso. */
export function isTursoPrimary(row: any): boolean {
  return row?.primary === "turso";
}

/**
 * The mode one workspace runs in: one indexed registry read in every mode
 * (PR C, fail closed). A switched workspace is "turso" even when FILES_BACKEND
 * is convex and Turso is not configured; until a workspace has a registry row
 * the read finds nothing and the env decides.
 */
export async function tenantFilesMode(ctx: any, tenantId: string | undefined): Promise<TenantFilesMode> {
  const backend = filesBackend();
  if (!tenantId) return backend.effective;
  const row = await ctx.db.query("filesStoreDatabases").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).first();
  return isTursoPrimary(row) ? "turso" : backend.effective;
}

/** Workspaces whose file rows live in Turso (the registry holds at most a few dozen rows). */
export async function tursoWorkspaceIds(ctx: any): Promise<Set<string>> {
  const rows = await ctx.db.query("filesStoreDatabases").collect();
  return new Set(rows.filter(isTursoPrimary).map((row: any) => String(row.tenantId)));
}

/**
 * Hard guard for maintenance code that treats Convex file rows as the copy
 * (backfill, compaction, tenant stamping, seeds): a workspace on Turso is
 * refused, because its Convex rows stopped changing at the switch.
 */
export async function refuseTursoWorkspace(ctx: any, tenantId: string | undefined, what: string) {
  if (!tenantId) return;
  const row = await ctx.db.query("filesStoreDatabases").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).first();
  if (isTursoPrimary(row)) throw new ConvexError(`${what} refuses this workspace: its file rows live in Turso.`);
}

export const MIRROR_DIRTY_REASONS = [
  "legacy_agent_upload", "legacy_agent_delete", "agent_mirror_failed", "restore", "quarantine", "drive_purge", "cloud_upload", "dev_seed", "reverse",
] as const;
export type MirrorDirtyReason = typeof MIRROR_DIRTY_REASONS[number];

/**
 * Records that a Convex file write did not reach the workspace's Turso copy,
 * so the next backfill reconciles it. In convex mode, before the workspace
 * has a database (the first backfill copies everything), or for a workspace
 * on Turso (nothing is mirrored there: Turso is the copy), this does nothing.
 * Otherwise: one read, and at most one write (only while the mark is unset).
 */
export async function markFilesMirrorDirty(ctx: any, tenantId: string | undefined, reason: MirrorDirtyReason) {
  if (!tenantId || filesBackend().effective !== "dual") return;
  const row = await ctx.db.query("filesStoreDatabases").withIndex("by_tenant", (q: any) => q.eq("tenantId", tenantId)).first();
  if (!row || isTursoPrimary(row) || row.mirrorDirtySince !== undefined) return;
  const now = Date.now();
  await ctx.db.patch(row._id, { mirrorDirtySince: now, mirrorDirtyReason: reason, updatedAt: now });
}
