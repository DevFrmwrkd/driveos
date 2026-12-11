import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { filesStoreConfig, safeError } from "./filesStoreConfig";
import { platformFor, provisionTenantDatabase } from "./filesStoreProvision";
import { PlatformError } from "../packages/shared/src/filesStore/platform";
import { LATEST_SCHEMA_VERSION } from "../packages/shared/src/filesStore/migrations.generated";

// Turso Platform API work for the per-workspace file store. Results carry
// statuses and counts only, never tokens.

export const provisionTenant = internalAction({
  args: { tenantId: v.string() },
  handler: async (ctx, args): Promise<any> => await provisionTenantDatabase(ctx, args.tenantId),
});

// Applies pending migrations to every registered database below the latest
// schema version. Credentials are only issued for databases at the latest one.
export const migrateAll = internalAction({
  args: {},
  handler: async (ctx): Promise<any> => {
    const rows: any[] = await ctx.runQuery(internal.filesStore.listRegistry, {});
    const results = [];
    for (const row of rows) {
      if (row.status === "ready" && row.schemaVersion >= LATEST_SCHEMA_VERSION) {
        results.push({ tenantId: row.tenantId, status: "current" });
        continue;
      }
      const result: any = await provisionTenantDatabase(ctx, row.tenantId);
      results.push({ tenantId: row.tenantId, status: result.status, ...(result.error ? { error: result.error } : {}) });
    }
    return results;
  },
});

const ROTATE_RETRIES = 3;

// Resets the workspace database's tokens (every token minted before the
// Turso call stops working) and records the attempt on its registry row
// (filesStore:recordRotation). A failure retries up to 3 times, 30 s apart
// and growing. Also run by hand: files-store-run.mjs rotate.
export const rotateTenantCredentials = internalAction({
  args: { tenantId: v.string(), attempt: v.optional(v.number()) },
  handler: async (ctx, args): Promise<any> => {
    const loaded = filesStoreConfig();
    if (!loaded.ok) return { status: "not_configured" };
    const row: any = await ctx.runQuery(internal.filesStore.tenantDatabase, { tenantId: args.tenantId });
    if (!row?.hostname) return { status: "no_database" };
    // The server's cached token dies with the rotation too; drop it first.
    await ctx.runMutation(internal.filesStoreTokens.deleteCachedTokens, { tenantId: args.tenantId });
    const attempt = args.attempt ?? 0;
    // Taken before the Turso call: the purge counts a reset only if it started after the switch.
    const startedAt = Date.now();
    let error: string | undefined;
    try {
      await platformFor(loaded.config).rotateTokens(row.dbName);
    } catch (caught) {
      error = safeError(caught, [loaded.config.apiToken]);
    }
    await ctx.runMutation(internal.filesStore.recordRotation, { tenantId: args.tenantId, dbName: row.dbName, startedAt, finishedAt: Date.now(), attempt,
      ...(error !== undefined ? { error } : {}) });
    if (error === undefined) return { status: "rotated", attempt, startedAt };
    const retry = attempt < ROTATE_RETRIES;
    if (retry)
      await ctx.scheduler.runAfter((attempt + 1) * 30_000, internal.filesStoreActions.rotateTenantCredentials, { tenantId: args.tenantId, attempt: attempt + 1 });
    return { status: "failed", attempt, startedAt, error, retryScheduled: retry };
  },
});

// Reports whether the Platform API token can list the configured group.
// Prints statuses only. A 403 here means the owner must issue a new token.
export const checkPlatformAccess = internalAction({
  args: {},
  handler: async (ctx): Promise<any> => {
    const loaded = filesStoreConfig();
    if (!loaded.ok) return { configured: false, problems: loaded.problems };
    const registry: any[] = await ctx.runQuery(internal.filesStore.listRegistry, {});
    try {
      const databases = await platformFor(loaded.config).listDatabases();
      return { configured: true, list: "ok", group: loaded.config.group, prefix: loaded.config.dbPrefix,
        prefixedDatabases: databases.length, registryRows: registry.length };
    } catch (error) {
      return { configured: true, list: error instanceof PlatformError ? `${error.kind}${error.status ? ` (HTTP ${error.status})` : ""}` : "error",
        error: safeError(error, [loaded.config.apiToken]), registryRows: registry.length };
    }
  },
});
