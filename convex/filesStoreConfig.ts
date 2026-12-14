// Turso file-store configuration from Convex env. Read inside handlers only.
// Missing or invalid config means the store is "not_configured": agents get
// mode "convex" and no database is ever created.
import { validDbPrefix } from "../packages/shared/src/filesStore/platform";

export interface FilesStoreConfig {
  org: string; apiToken: string; group: string; dbPrefix: string;
  maxDatabases: number; agentTokenMinutes: number;
}

/** The dev deployment's name (from its CONVEX_CLOUD_URL). Nothing secret. */
export const DEV_DEPLOYMENT = "nautical-giraffe-891";
/** Hostnames of a self-hosted backend on this machine (as URL.hostname reports them). */
export const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]", "::1"];
export const DEFAULT_PURGE_MIN_DAYS = 7;

/**
 * Whether production safeguards may be relaxed here: only on the dev
 * deployment (CONVEX_CLOUD_URL host exactly nautical-giraffe-891.convex.cloud)
 * or a loopback backend. Every other deployment counts as production: the
 * production deployment, any other *.convex.cloud name, a custom domain, and
 * a missing or unreadable URL.
 */
export function isNonProdDeployment(env: Record<string, string | undefined> = process.env): boolean {
  let url: URL;
  try { url = new URL(env.CONVEX_CLOUD_URL ?? ""); } catch { return false; }
  return url.host === `${DEV_DEPLOYMENT}.convex.cloud` || LOOPBACK_HOSTS.includes(url.hostname);
}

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
 * 0-365 (default 7; an invalid value means 7). It is never below 7 outside
 * the dev deployment and loopback backends, whatever the setting says.
 */
export function purgeMinDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env.FILES_STORE_PURGE_MIN_DAYS;
  let days = DEFAULT_PURGE_MIN_DAYS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 365) days = parsed;
  }
  return isNonProdDeployment(env) ? days : Math.max(DEFAULT_PURGE_MIN_DAYS, days);
}

/** Sanitized, bounded error text for registry rows and run reports. */
export function safeError(error: unknown, secrets: string[] = []): string {
  let text = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "error");
  for (const secret of secrets) if (secret) text = text.split(secret).join("[redacted]");
  return text.replace(/[\r\n]+/g, " ").slice(0, 200);
}
