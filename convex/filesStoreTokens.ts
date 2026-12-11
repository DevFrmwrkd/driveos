// Server-side Turso tokens for workspaces whose file rows live in Turso
// (PR B, decision D3). Convex server code is the only writer in "turso" mode,
// and minting a token per upload batch or page view is too slow, so each
// workspace database gets one full-access 12-hour token, cached in
// filesStoreServerTokens and encrypted with AES-256-GCM:
//
//   key   FILES_STORE_TOKEN_KEY (base64 of 32 random bytes, Convex env)
//   aad   "<tenantId>:<dbName>", so a row copied to another workspace never decrypts
//
// The plain token exists only in action memory. Without a key every call
// mints a fresh token (slow; logs a warning). On a Turso 401 the cached token
// is deleted and one new token is minted. Credential rotation also deletes it.
import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { filesStoreConfig } from "./filesStoreConfig";
import { platformFor } from "./filesStoreProvision";
import { createPipelineClient, FilesStoreError, type FetchLike, type PipelineClient } from "../packages/shared/src/filesStore/pipeline";
import { isTursoHostname } from "../packages/shared/src/filesStore/rows";

export const SERVER_TOKEN_MINUTES = 12 * 60;
// A cached token is used only while it has at least this long left.
const REFRESH_MARGIN_MS = 30 * 60_000;

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63] + (i + 1 < bytes.length ? BASE64[(n >> 6) & 63] : "=") + (i + 2 < bytes.length ? BASE64[n & 63] : "=");
  }
  return out;
}
function fromBase64(text: string) {
  const clean = text.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (!/^[A-Za-z0-9+/]*$/.test(clean) || clean.length % 4 === 1) throw new Error("invalid base64");
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const chunk = clean.slice(i, i + 4);
    const n = [...chunk].reduce((acc, ch, j) => acc | (BASE64.indexOf(ch) << (18 - 6 * j)), 0);
    out.push((n >> 16) & 255);
    if (chunk.length > 2) out.push((n >> 8) & 255);
    if (chunk.length > 3) out.push(n & 255);
  }
  return new Uint8Array(out);
}

/** "ok", "missing" or "invalid" (not base64 of exactly 32 bytes). Never returns the key. */
export function tokenKeyStatus(env: Record<string, string | undefined> = process.env): "ok" | "missing" | "invalid" {
  const raw = (env.FILES_STORE_TOKEN_KEY ?? "").trim();
  if (!raw) return "missing";
  try { return fromBase64(raw).length === 32 ? "ok" : "invalid"; } catch { return "invalid"; }
}

async function importKey(env: Record<string, string | undefined> = process.env) {
  if (tokenKeyStatus(env) !== "ok") return null;
  return await crypto.subtle.importKey("raw", fromBase64((env.FILES_STORE_TOKEN_KEY ?? "").trim()), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

const encoder = new TextEncoder();

export async function encryptToken(key: CryptoKey, token: string, aad: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad) }, key, encoder.encode(token)));
  return { iv: toBase64(iv), ciphertext: toBase64(ciphertext) };
}

export async function decryptToken(key: CryptoKey, entry: { iv: string; ciphertext: string }, aad: string) {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(entry.iv), additionalData: encoder.encode(aad) }, key, fromBase64(entry.ciphertext));
  return new TextDecoder().decode(plain);
}

export const cachedToken = internalQuery({
  args: { tenantId: v.string(), dbName: v.string(), validAfter: v.number() },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("filesStoreServerTokens").withIndex("by_tenant_db", q => q.eq("tenantId", args.tenantId).eq("dbName", args.dbName)).first();
    return row && row.expiresAt > args.validAfter ? { iv: row.iv, ciphertext: row.ciphertext, expiresAt: row.expiresAt } : null;
  },
});

export const storeCachedToken = internalMutation({
  args: { tenantId: v.string(), dbName: v.string(), iv: v.string(), ciphertext: v.string(), expiresAt: v.number() },
  handler: async (ctx, args) => {
    const rows = await ctx.db.query("filesStoreServerTokens").withIndex("by_tenant_db", q => q.eq("tenantId", args.tenantId).eq("dbName", args.dbName)).collect();
    for (const row of rows) await ctx.db.delete(row._id);
    await ctx.db.insert("filesStoreServerTokens", { ...args, createdAt: Date.now() });
  },
});

export async function deleteTenantTokens(ctx: any, tenantId: string) {
  const rows = await ctx.db.query("filesStoreServerTokens").withIndex("by_tenant_db", (q: any) => q.eq("tenantId", tenantId)).collect();
  for (const row of rows) await ctx.db.delete(row._id);
  return rows.length;
}

export const deleteCachedTokens = internalMutation({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => ({ deleted: await deleteTenantTokens(ctx, args.tenantId) }),
});

export interface ServerDatabase {
  client: PipelineClient;
  dbName: string;
  hostname: string;
  /** Values to redact from any error text (API token and every token minted here). */
  secrets: string[];
}

/**
 * A pipeline client for one workspace database, authenticated with the
 * server's cached token. `tenantId` must come from the authenticated caller
 * (machine token or dashboard member), never from request input; the database
 * itself always comes from that workspace's registry row.
 */
export async function serverDatabaseClient(ctx: any, tenantId: string, deps: { fetch?: FetchLike } = {}): Promise<ServerDatabase> {
  const loaded = filesStoreConfig();
  if (!loaded.ok) throw new Error("The Turso file store is not configured.");
  const config = loaded.config;
  const db: any = await ctx.runQuery(internal.filesStore.tenantDatabase, { tenantId });
  if (!db?.ready || !db.hostname) throw new Error("The workspace database is not ready.");
  if (!isTursoHostname(db.hostname, db.dbName, config.org)) throw new Error("Refusing an unexpected database hostname.");
  const secrets = [config.apiToken];
  const aad = `${tenantId}:${db.dbName}`;
  const key = await importKey();

  async function mint(): Promise<string> {
    const token = await platformFor(config, deps).mintToken(db.dbName, { authorization: "full-access", expirationMinutes: SERVER_TOKEN_MINUTES });
    secrets.push(token);
    if (key) {
      const sealed = await encryptToken(key, token, aad);
      await ctx.runMutation(internal.filesStoreTokens.storeCachedToken, { tenantId, dbName: db.dbName, ...sealed,
        expiresAt: Date.now() + SERVER_TOKEN_MINUTES * 60_000 - 60_000 });
    } else {
      console.warn("FILES_STORE_TOKEN_KEY is not set: minting a Turso token for every call.");
    }
    return token;
  }
  async function cached(): Promise<string | null> {
    if (!key) return null;
    const entry = await ctx.runQuery(internal.filesStoreTokens.cachedToken, { tenantId, dbName: db.dbName, validAfter: Date.now() + REFRESH_MARGIN_MS });
    if (!entry) return null;
    try {
      const token = await decryptToken(key, entry, aad);
      secrets.push(token);
      return token;
    } catch {
      // A changed key or a tampered row: drop it and mint a new token.
      await ctx.runMutation(internal.filesStoreTokens.deleteCachedTokens, { tenantId });
      return null;
    }
  }
  const make = (token: string) => createPipelineClient({ url: `https://${db.hostname}`, token, fetch: deps.fetch, timeoutMs: 60_000 });
  let inner = make((await cached()) ?? (await mint()));
  let reminted = false;
  async function withRetry<T>(run: (client: PipelineClient) => Promise<T>): Promise<T> {
    try {
      return await run(inner);
    } catch (error) {
      // A 401 is refused before any statement runs, so one retry is safe.
      if (!(error instanceof FilesStoreError && error.kind === "unauthorized") || reminted) throw error;
      reminted = true;
      await ctx.runMutation(internal.filesStoreTokens.deleteCachedTokens, { tenantId });
      inner = make(await mint());
      return await run(inner);
    }
  }
  return {
    dbName: db.dbName, hostname: db.hostname, secrets,
    client: {
      execute: stmts => withRetry(client => client.execute(stmts)),
      executeSettled: stmts => withRetry(client => client.executeSettled(stmts)),
      executeTransaction: stmts => withRetry(client => client.executeTransaction(stmts)),
    },
  };
}
