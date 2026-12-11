// Turso file-store configuration from Convex env. Read inside handlers only.
// Missing or invalid config means the store is "not_configured": agents get
// mode "convex" and no database is ever created.
import { validDbPrefix } from "../packages/shared/src/filesStore/platform";

export interface FilesStoreConfig {
  org: string; apiToken: string; group: string; dbPrefix: string;
  maxDatabases: number; agentTokenMinutes: number;
}

/** The production deployment's name (from its CONVEX_CLOUD_URL). Nothing secret. */
export const PROD_DEPLOYMENT = "determined-anaconda-827";
export const DEFAULT_PURGE_MIN_DAYS = 7;

export function filesStoreConfig(env: Record<string, string | undefined> = process.env):
  { ok: true; config: FilesStoreConfig } | { ok: false; reason: "not_configured"; problems: string[] } {
  const problems: string[] = [];
  const org = env.TURSO_ORG ?? "", apiToken = env.TURSO_API_TOKEN ?? "", group = env.TURSO_GROUP ?? "", dbPrefix = env.TURSO_DB_PREFIX ?? "";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(org)) problems.push("TURSO_ORG");
  if (!apiToken) problems.push("TURSO_API_TOKEN");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(group)) problems.push("TURSO_GROUP");
  if (!validDbPrefix(dbPrefix)) problems.push("TURSO_DB_PREFIX");
  const maxRaw = env.TURSO_MAX_DATABASES === undefined || env.TURSO_MAX_DATABASES === "" ? 25 : Number(env.TURSO_MAX_DATABASES);
  if (!Number.isSafeInteger(maxRaw) || maxRaw < 0 || maxRaw > 10_000) problems.push("TURSO_MAX_DATABASES");
  const minutesRaw = env.TURSO_AGENT_TOKEN_MINUTES === undefined || env.TURSO_AGENT_TOKEN_MINUTES === "" ? 60 : Number(env.TURSO_AGENT_TOKEN_MINUTES);
  if (!Number.isFinite(minutesRaw)) problems.push("TURSO_AGENT_TOKEN_MINUTES");
  if (problems.length) return { ok: false, reason: "not_configured", problems };
  return {
    ok: true,
    config: { org, apiToken, group, dbPrefix, maxDatabases: maxRaw, agentTokenMinutes: Math.min(240, Math.max(15, Math.round(minutesRaw))) },
  };
}

/**
 * PR C: how many days a workspace must have been on Turso before its old
 * Convex file rows may be purged. FILES_STORE_PURGE_MIN_DAYS is an integer
 * 0-365 (default 7; an invalid value means 7). On production it is never
 * below 7, whatever the setting says.
 */
export function purgeMinDays(env: Record<string, string | undefined> = process.env, deployment = ""): number {
  const raw = env.FILES_STORE_PURGE_MIN_DAYS;
  let days = DEFAULT_PURGE_MIN_DAYS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 365) days = parsed;
  }
  return deployment === PROD_DEPLOYMENT ? Math.max(DEFAULT_PURGE_MIN_DAYS, days) : days;
}

/** Sanitized, bounded error text for registry rows and run reports. */
export function safeError(error: unknown, secrets: string[] = []): string {
  let text = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "error");
  for (const secret of secrets) if (secret) text = text.split(secret).join("[redacted]");
  return text.replace(/[\r\n]+/g, " ").slice(0, 200);
}
