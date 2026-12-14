// Dashboard reads of file rows for workspaces on Turso (PR B, decision D8).
// Convex queries cannot call Turso, so the four files.list screens and the
// cleanup preview read through these actions and reload when catalogState's
// version moves (it moves after every Turso write lands). Old browser tabs
// that still call files.list / cleanup.previewFiles get [] for a Turso
// workspace, never stale Convex rows.
//
// Every action: member check through an internal query (the workspace always
// comes from the signed-in member), a per-user limit of 120 calls a minute,
// at most 500 rows per call, values passed to SQL only as parameters.
import { ConvexError, v } from "convex/values";
import { action, internalQuery, query } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { inTenant, requireMember } from "./access";
import { tenantFilesMode } from "./filesBackend";
import { safeError } from "./filesStoreConfig";
import { protectedFile } from "./jobUtils";
import { docFromFileRow, readFilesByIds, tenantDatabase } from "./fileCatalog";
import { cloudFileRowFromSql, fileRowFromSql } from "../packages/shared/src/filesStore/rows";
import { listActiveFiles, listCloudFiles, MAX_LIST_LIMIT } from "../packages/shared/src/filesStore/catalog";

export const MAX_READ_ROWS = MAX_LIST_LIMIT;

/** What the dashboard subscribes to: which read path to use, and when to reload. */
export const catalogState = query({
  args: {},
  handler: async ctx => {
    const { tenantId } = await requireMember(ctx);
    const mode = await tenantFilesMode(ctx, tenantId);
    const row = await ctx.db.query("catalogVersions").withIndex("by_tenant", q => q.eq("tenantId", tenantId)).first();
    return { mode, version: row?.version ?? 0 };
  },
});

export const readScope = internalQuery({
  args: { driveId: v.optional(v.string()), projectId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const member = await requireMember(ctx);
    const mode = await tenantFilesMode(ctx, member.tenantId);
    // A filter must belong to the caller's workspace, like files.list.
    if (args.projectId !== undefined) {
      const id = ctx.db.normalizeId("projects", args.projectId);
      if (!(id && inTenant(await ctx.db.get(id), member.tenantId))) return { ok: false as const };
    }
    if (args.driveId !== undefined) {
      const id = ctx.db.normalizeId("drives", args.driveId);
      if (!(id && inTenant(await ctx.db.get(id), member.tenantId))) return { ok: false as const };
    }
    return { ok: true as const, tenantId: member.tenantId, userId: String(member._id), mode };
  },
});

async function scoped(ctx: any, filters: { driveId?: string; projectId?: string } = {}) {
  const scope = await ctx.runQuery(internal.filesRead.readScope, filters);
  if (!scope.ok) return null;
  const limit = await ctx.runMutation(internal.rateLimits.checkFilesReadLimit, { userId: scope.userId });
  if (!limit.ok) throw new ConvexError("Too many file list requests. Try again in a minute.");
  return scope;
}

async function withDatabase<T>(ctx: any, tenantId: string, run: (client: any) => Promise<T>): Promise<T> {
  const db = await tenantDatabase(ctx, tenantId);
  try { return await run(db.client); } catch (error) { throw new Error(safeError(error, db.secrets)); }
}

const clamp = (limit: number | undefined, fallback: number) =>
  Math.min(MAX_READ_ROWS, Math.max(1, Math.floor(Number.isFinite(limit) ? limit! : fallback)));

/** files.list for a workspace on Turso (same filters, at most 500 rows, ordered by id). */
export const list = action({
  args: { limit: v.optional(v.number()), driveId: v.optional(v.string()), projectId: v.optional(v.string()),
    classification: v.optional(v.string()), riskLevel: v.optional(v.string()) },
  handler: async (ctx, args): Promise<any[]> => {
    const scope = await scoped(ctx, { driveId: args.driveId, projectId: args.projectId });
    if (!scope) return [];
    if (scope.mode !== "turso") return await ctx.runQuery(api.files.list, args);
    // files.list applies one filter, in this order of precedence.
    const filter = args.projectId !== undefined ? { projectId: args.projectId } : args.driveId !== undefined ? { driveId: args.driveId }
      : args.classification !== undefined ? { classification: args.classification } : args.riskLevel !== undefined ? { riskLevel: args.riskLevel } : {};
    return await withDatabase(ctx, scope.tenantId, async client => {
      const [result] = await client.execute([listActiveFiles({ ...filter, limit: clamp(args.limit, 50) })]);
      return result.rows.map((raw: any) => docFromFileRow(fileRowFromSql(raw), scope.tenantId));
    });
  },
});

/** cleanup.previewFiles for a workspace on Turso: at most 500 ids per call (the client pages). */
export const preview = action({
  args: { fileIds: v.array(v.string()) },
  handler: async (ctx, args): Promise<any[]> => {
    if (args.fileIds.length > MAX_READ_ROWS) throw new ConvexError(`Preview at most ${MAX_READ_ROWS} files per call.`);
    const scope = await scoped(ctx);
    if (!scope) return [];
    if (scope.mode !== "turso") return await ctx.runQuery(api.cleanup.previewFiles, args);
    return await withDatabase(ctx, scope.tenantId, async client => {
      const found = await readFilesByIds(client, args.fileIds, scope.tenantId);
      const files = [];
      for (const fileId of new Set(args.fileIds)) {
        const file = found.get(fileId);
        if (file && !file.deletedAt) files.push({ ...file, protected: Boolean(protectedFile(file)) });
      }
      return files;
    });
  },
});

/** cloud.listFiles for a workspace on Turso (at most 500 rows per call, keyset by id). */
export const cloudFiles = action({
  args: { projectId: v.optional(v.string()), afterId: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<any[]> => {
    const scope = await scoped(ctx);
    if (!scope) return [];
    if (scope.mode !== "turso") return await ctx.runQuery(api.cloud.listFiles, args.projectId !== undefined ? { projectId: args.projectId } : {});
    return await withDatabase(ctx, scope.tenantId, async client => {
      const [result] = await client.execute([listCloudFiles({ afterId: args.afterId, limit: clamp(args.limit, MAX_READ_ROWS) })]);
      return result.rows.map((raw: any) => cloudFileRowFromSql(raw))
        .filter((row: any) => args.projectId === undefined || row.projectId === args.projectId)
        .map((row: any) => ({ _id: row.id, tenantId: scope.tenantId, provider: row.provider, providerFileId: row.providerFileId,
          cloudConnectionId: row.cloudConnectionId, name: row.name, path: row.path, parentId: row.parentId, sizeBytes: row.sizeBytes,
          mimeType: row.mimeType, ...(row.md5Checksum !== null ? { md5Checksum: row.md5Checksum } : {}), modifiedTime: row.modifiedTime,
          trashed: row.trashed, ...(row.projectId !== null ? { projectId: row.projectId } : {}), classification: row.classification }));
    });
  },
});
