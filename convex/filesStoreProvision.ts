// Provisioning and migration helpers shared by filesStoreActions (default
// runtime) and filesStoreJobs (Node). This module registers no functions.
import { internal } from "./_generated/api";
import { filesStoreConfig, safeError, type FilesStoreConfig } from "./filesStoreConfig";
import { createPipelineClient, FilesStoreError, type FetchLike } from "../packages/shared/src/filesStore/pipeline";
import { applyMigrations, MigrationDriftError } from "../packages/shared/src/filesStore/migrate";
import { LATEST_SCHEMA_VERSION } from "../packages/shared/src/filesStore/migrations.generated";
import { isTursoHostname } from "../packages/shared/src/filesStore/rows";
import { createPlatformClient } from "../packages/shared/src/filesStore/platform";

export interface ProvisionDeps { fetch?: FetchLike; sleep?: (ms: number) => Promise<void>; migrateDeadlineMs?: number }
const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function platformFor(config: FilesStoreConfig, deps: ProvisionDeps = {}) {
  return createPlatformClient({ org: config.org, apiToken: config.apiToken, group: config.group, dbPrefix: config.dbPrefix, fetch: deps.fetch });
}

/** A short-lived pipeline client for one workspace database (Convex-side work only). */
export async function databaseClient(config: FilesStoreConfig, db: { dbName: string; hostname: string }, deps: ProvisionDeps = {}, minutes = 15) {
  if (!isTursoHostname(db.hostname, db.dbName, config.org)) throw new Error("Refusing an unexpected database hostname.");
  const token = await platformFor(config, deps).mintToken(db.dbName, { authorization: "full-access", expirationMinutes: minutes });
  return { client: createPipelineClient({ url: `https://${db.hostname}`, token, fetch: deps.fetch, timeoutMs: 60_000 }), token };
}

const retryable = (error: unknown) => !(error instanceof MigrationDriftError) &&
  !(error instanceof FilesStoreError && (error.kind === "sql" || error.kind === "constraint"));

/** Creates (if needed) and migrates one workspace database under a registry claim. */
export async function provisionTenantDatabase(ctx: any, tenantId: string, deps: ProvisionDeps = {}): Promise<any> {
  const claim: any = await ctx.runMutation(internal.filesStore.claimProvision, { tenantId });
  if (claim.status !== "claimed") return claim;
  const loaded = filesStoreConfig();
  const secrets: string[] = loaded.ok ? [loaded.config.apiToken] : [];
  const fail = async (error: unknown) => {
    const lastError = safeError(error, secrets);
    await ctx.runMutation(internal.filesStore.recordProvisionStep, { tenantId, claimToken: claim.claimToken, status: "failed", lastError });
    return { status: "failed" as const, error: lastError };
  };
  if (!loaded.ok) return await fail(new Error("The Turso file store is not configured."));
  const config = loaded.config;
  const sleep = deps.sleep ?? defaultSleep;
  try {
    let hostname: string | null = claim.hostname;
    let created = false;
    if (!hostname) {
      const result = await platformFor(config, deps).createDatabase(claim.dbName);
      if (!isTursoHostname(result.hostname, claim.dbName, config.org)) throw new Error("Turso returned an unexpected database hostname.");
      hostname = result.hostname;
      created = !result.existed;
      const step = await ctx.runMutation(internal.filesStore.recordProvisionStep, { tenantId, claimToken: claim.claimToken, status: "migrating", hostname });
      if (!step.ok) return { status: "lost_claim" as const };
    }
    const { client, token } = await databaseClient(config, { dbName: claim.dbName, hostname: hostname! }, deps);
    secrets.push(token);
    // A new database can take a few seconds to accept connections.
    const deadline = Date.now() + (deps.migrateDeadlineMs ?? 60_000);
    let delay = 1000;
    let migrated: { applied: number[]; version: number };
    for (;;) {
      try { migrated = await applyMigrations(client, Date.now()); break; } catch (error) {
        if (!retryable(error) || Date.now() + delay > deadline) throw error;
        await sleep(delay);
        delay = Math.min(delay * 2, 8000);
      }
    }
    if (migrated.version !== LATEST_SCHEMA_VERSION) throw new Error(`Database stopped at schema v${migrated.version}.`);
    const done = await ctx.runMutation(internal.filesStore.recordProvisionStep, {
      tenantId, claimToken: claim.claimToken, status: "ready", hostname: hostname!, schemaVersion: migrated.version,
    });
    if (!done.ok) return { status: "lost_claim" as const };
    return { status: "ready" as const, dbName: claim.dbName, created, applied: migrated.applied };
  } catch (error) {
    return await fail(error);
  }
}
