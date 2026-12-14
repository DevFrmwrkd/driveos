// Agent HTTP handlers for the Turso file store, called from http.ts after the
// shared post() wrapper verified the machine token, the per-machine agentApi
// limit and the workspace link. This module registers no functions.
import { internal } from "./_generated/api";
import { hashToken } from "./agentAuth";
import { filesStoreConfig } from "./filesStoreConfig";
import { createPlatformClient } from "../packages/shared/src/filesStore/platform";
import { FILES_MIRROR_PROTOCOL, type FetchLike } from "../packages/shared/src/filesStore/pipeline";

export const FILES_MIRROR_HEADER = "X-DriveOS-Files-Mirror-Protocol";
const RETRY_SECONDS = 300;
const MIRROR_FAILURE_REASONS = new Set(["timeout", "network", "http_error", "unauthorized", "conflict", "invalid_response"]);

function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });
}
const unauthorized = () => json({ error: "Unauthorized: this machine token is no longer valid." }, 401);
const stayOnConvex = (reason: string) => ({ success: true, mode: "convex", reason, retryAfterSeconds: RETRY_SECONDS });

/**
 * Absent means an older agent. "1" is a pre-fix agent that sent file times as
 * lossy Hrana floats: accepted, but files.ts treats it like an agent without
 * the header, so the backend copies its rows. Any other value is an error.
 */
export function filesMirrorProtocol(request: Request): { protocol?: 1 | typeof FILES_MIRROR_PROTOCOL; error?: Response } {
  const header = request.headers.get(FILES_MIRROR_HEADER);
  if (header === null) return {};
  if (header === "1") return { protocol: 1 };
  if (header === String(FILES_MIRROR_PROTOCOL)) return { protocol: FILES_MIRROR_PROTOCOL };
  return { error: json({ error: "Unsupported files mirror protocol. Update the DriveOS agent." }, 400) };
}

async function requestTokenHash(request: Request) {
  const match = (request.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/i);
  return match ? await hashToken(match[1].trim()) : "";
}

// Mints a short-lived token for the caller's own workspace database only. The
// token is created inside this HTTP action, returned once, and never stored,
// logged or passed to another Convex function.
export async function filesStoreCredentials(ctx: any, machine: { machineId: string; tenantId: string }, request: Request, deps: { fetch?: FetchLike } = {}) {
  const limit = await ctx.runMutation(internal.rateLimits.checkFilesStoreCredentialsLimit, { machineId: String(machine.machineId) });
  if (!limit.ok) return json({ error: "Too many file store credential requests. Retry later." }, 429,
    { "Retry-After": String(Math.ceil((limit.retryAfter || 60_000) / 1000)) });
  const scopeArgs = { machineId: String(machine.machineId), tenantId: machine.tenantId, tokenHash: await requestTokenHash(request) };
  const scope = await ctx.runQuery(internal.filesStore.credentialScope, scopeArgs);
  if (!scope.ok) return unauthorized();
  // A workspace on Turso: the server is the only writer (D2), agents get no token.
  if (scope.mode === "convex") return { success: true, mode: "convex", reason: "backend_convex", ...(scope.writer ? { writer: scope.writer } : {}) };
  if (!scope.configured) return stayOnConvex("unavailable");
  if (!scope.ready) {
    if (scope.provisionEligible) await ctx.scheduler.runAfter(0, internal.filesStoreActions.provisionTenant, { tenantId: machine.tenantId });
    const status = scope.database?.status;
    return stayOnConvex(!scope.database ? "provisioning" : status === "failed" ? "unavailable" : status === "provisioning" ? "provisioning" : "migrating");
  }
  const loaded = filesStoreConfig();
  if (!loaded.ok) return stayOnConvex("unavailable");
  const minutes = loaded.config.agentTokenMinutes;
  let token = "";
  try {
    token = await createPlatformClient({ ...loaded.config, fetch: deps.fetch })
      .mintToken(scope.database.dbName, { authorization: "full-access", expirationMinutes: minutes });
  } catch {
    return stayOnConvex("unavailable");
  }
  // The machine may have been revoked or removed while the token was minted.
  const recheck = await ctx.runQuery(internal.filesStore.credentialScope, scopeArgs);
  if (!recheck.ok) { token = ""; return unauthorized(); }
  if (recheck.mode !== "dual" || !recheck.ready || recheck.database?.hostname !== scope.database.hostname) { token = ""; return stayOnConvex("unavailable"); }
  const now = Date.now();
  // mirrorProtocol: agents send rows to Turso only with this protocol's header.
  return {
    success: true, mode: "dual", mirrorProtocol: FILES_MIRROR_PROTOCOL,
    database: { url: `https://${scope.database.hostname}`, token, expiresAt: now + minutes * 60_000 - 60_000, schemaVersion: scope.database.schemaVersion },
  };
}

// An agent could not write accepted rows to Turso. Marks the workspace for a
// reconcile pass; carries counts and a reason kind only.
export async function filesMirrorStatus(ctx: any, body: any, machine: { tenantId: string }) {
  const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).sort() : [];
  const valid = keys.length === 2 && keys[0] === "reason" && keys[1] === "unmirroredRows" &&
    Number.isSafeInteger(body.unmirroredRows) && body.unmirroredRows >= 1 && body.unmirroredRows <= 10_000_000 &&
    MIRROR_FAILURE_REASONS.has(body.reason);
  if (!valid) return json({ error: "filesMirrorStatus requires unmirroredRows (1 to 10,000,000) and a known reason." }, 400);
  await ctx.runMutation(internal.filesStore.markMirrorFailed, { tenantId: machine.tenantId });
  return { success: true };
}
