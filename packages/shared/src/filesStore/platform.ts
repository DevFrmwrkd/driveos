// Turso Platform API client. Imported only by Convex (it needs the org API
// token, which lives in Convex env). Never re-exported from the shared index,
// so it never reaches the agent bundle.
//
// There is deliberately no delete function: DriveOS code never deletes a
// Turso database. Every method refuses names outside the configured prefix.
import type { FetchLike } from "./pipeline";

const API_BASE = "https://api.turso.tech";

export type PlatformErrorKind = "unauthorized" | "not_found" | "conflict" | "http" | "network" | "timeout" | "invalid_response" | "invalid_name";
export class PlatformError extends Error {
  constructor(readonly kind: PlatformErrorKind, message: string, readonly status?: number, readonly operation?: string) {
    super(message.slice(0, 200));
    this.name = "PlatformError";
  }
}

const PREFIX = /^[a-z][a-z0-9-]{2,23}$/;
const TENANT = /^[a-z0-9]{16,40}$/;
const NAME = /^[a-z0-9-]{1,64}$/;

export function validDbPrefix(prefix: string) { return typeof prefix === "string" && PREFIX.test(prefix); }

/** `${prefix}-${tenantId}`. Throws on an invalid prefix, tenant id, or a name over 64 characters. */
export function tenantDatabaseName(prefix: string, tenantId: string): string {
  if (!validDbPrefix(prefix)) throw new PlatformError("invalid_name", "The Turso database prefix is invalid.");
  if (typeof tenantId !== "string" || !TENANT.test(tenantId)) throw new PlatformError("invalid_name", "The workspace id cannot be used in a database name.");
  const name = `${prefix}-${tenantId}`;
  if (!NAME.test(name)) throw new PlatformError("invalid_name", "The database name is longer than 64 characters.");
  return name;
}

export interface PlatformConfig { org: string; apiToken: string; group: string; dbPrefix: string; fetch?: FetchLike; timeoutMs?: number }
export interface PlatformUsage { rowsRead: number; rowsWritten: number; storageBytes: number }
export interface PlatformClient {
  createDatabase(name: string): Promise<{ hostname: string; existed: boolean }>;
  getDatabase(name: string): Promise<{ hostname: string; group: string } | null>;
  listDatabases(): Promise<{ name: string; hostname: string }[]>;
  mintToken(name: string, options: { authorization: "full-access" | "read-only"; expirationMinutes: number }): Promise<string>;
  rotateTokens(name: string): Promise<void>;
  usage(name: string, options?: { from?: string; to?: string }): Promise<PlatformUsage>;
}

export function createPlatformClient(config: PlatformConfig): PlatformClient {
  const { org, apiToken, group, dbPrefix } = config;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(org || "")) throw new PlatformError("invalid_name", "The Turso organization name is invalid.");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(group || "")) throw new PlatformError("invalid_name", "The Turso group name is invalid.");
  if (!validDbPrefix(dbPrefix)) throw new PlatformError("invalid_name", "The Turso database prefix is invalid.");
  if (!apiToken) throw new PlatformError("unauthorized", "The Turso API token is not configured.");
  const doFetch: FetchLike = config.fetch ?? ((url, init) => (globalThis.fetch as any)(url, init));
  const timeoutMs = config.timeoutMs ?? 30_000;
  const orgPath = `/v1/organizations/${encodeURIComponent(org)}`;

  const own = (name: string) => {
    if (typeof name !== "string" || !NAME.test(name) || !name.startsWith(`${dbPrefix}-`))
      throw new PlatformError("invalid_name", "Refusing a database outside the configured prefix.");
    return encodeURIComponent(name);
  };

  async function call(operation: string, method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const Controller = (globalThis as any).AbortController as typeof AbortController | undefined;
    const controller = Controller ? new Controller() : undefined;
    let timedOut = false;
    const timer = controller ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : undefined;
    let status: number, text: string;
    try {
      const response = await doFetch(`${API_BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${apiToken}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "manual",
        ...(controller ? { signal: controller.signal } : {}),
      });
      status = response.status;
      text = await response.text();
    } catch {
      if (timedOut) throw new PlatformError("timeout", `Turso Platform API ${operation} timed out.`, undefined, operation);
      throw new PlatformError("network", `Turso Platform API ${operation} failed to connect.`, undefined, operation);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (status >= 300 && status < 400) throw new PlatformError("http", `Turso Platform API ${operation} returned a redirect (HTTP ${status}).`, status, operation);
    if (status === 401 || status === 403) throw new PlatformError("unauthorized", `Turso Platform API ${operation} was refused (HTTP ${status}).`, status, operation);
    if (status === 404) throw new PlatformError("not_found", `Turso Platform API ${operation}: not found (HTTP 404).`, status, operation);
    if (status === 409) throw new PlatformError("conflict", `Turso Platform API ${operation}: already exists (HTTP 409).`, status, operation);
    if (status < 200 || status >= 300) throw new PlatformError("http", `Turso Platform API ${operation} returned HTTP ${status}.`, status, operation);
    if (!text) return { status, json: {} };
    try { return { status, json: JSON.parse(text) }; } catch {
      throw new PlatformError("invalid_response", `Turso Platform API ${operation} returned non-JSON.`, status, operation);
    }
  }

  const hostOf = (database: any) => {
    const hostname = database?.Hostname ?? database?.hostname;
    if (typeof hostname !== "string" || !hostname) throw new PlatformError("invalid_response", "Turso returned a database without a hostname.");
    return hostname.toLowerCase();
  };
  const groupOf = (database: any) => String(database?.group ?? database?.Group ?? "");

  const client: PlatformClient = {
    async getDatabase(name) {
      const path = `${orgPath}/databases/${own(name)}`;
      try {
        const { json } = await call("get-database", "GET", path);
        return { hostname: hostOf(json.database), group: groupOf(json.database) };
      } catch (error) {
        if (error instanceof PlatformError && error.kind === "not_found") return null;
        throw error;
      }
    },
    async createDatabase(name) {
      const encoded = own(name);
      try {
        const { json } = await call("create-database", "POST", `${orgPath}/databases`, { name: decodeURIComponent(encoded), group });
        return { hostname: hostOf(json.database), existed: false };
      } catch (error) {
        if (!(error instanceof PlatformError) || error.kind !== "conflict") throw error;
        const existing = await client.getDatabase(name);
        if (!existing) throw new PlatformError("conflict", "Turso reported the database exists but it could not be read.", 409, "create-database");
        if (existing.group && existing.group !== group)
          throw new PlatformError("conflict", "The existing database belongs to a different group.", 409, "create-database");
        return { hostname: existing.hostname, existed: true };
      }
    },
    async listDatabases() {
      const { json } = await call("list-databases", "GET", `${orgPath}/databases?group=${encodeURIComponent(group)}`);
      const list = Array.isArray(json.databases) ? json.databases : [];
      return list.flatMap((database: any) => {
        const name = String(database?.Name ?? database?.name ?? "");
        if (!name.startsWith(`${dbPrefix}-`)) return [];
        return [{ name, hostname: hostOf(database) }];
      });
    },
    async mintToken(name, options) {
      const minutes = Math.floor(options.expirationMinutes);
      if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) throw new PlatformError("invalid_name", "Token expiration is out of range.");
      const authorization = options.authorization === "read-only" ? "read-only" : "full-access";
      const path = (expiration: string) => `${orgPath}/databases/${own(name)}/auth/tokens?expiration=${expiration}&authorization=${authorization}`;
      let response;
      try {
        response = await call("mint-token", "POST", path(`${minutes}m`));
      } catch (error) {
        // Some API versions only accept whole hours; retry once in that form.
        if (!(error instanceof PlatformError) || error.status !== 400 || minutes % 60 !== 0) throw error;
        response = await call("mint-token", "POST", path(`${minutes / 60}h`));
      }
      const jwt = response.json?.jwt;
      if (typeof jwt !== "string" || jwt.length < 16) throw new PlatformError("invalid_response", "Turso returned no database token.", undefined, "mint-token");
      return jwt;
    },
    async rotateTokens(name) {
      await call("rotate-tokens", "POST", `${orgPath}/databases/${own(name)}/auth/rotate`);
    },
    async usage(name, options = {}) {
      const query = new URLSearchParams();
      if (options.from) query.set("from", options.from);
      if (options.to) query.set("to", options.to);
      const suffix = query.toString() ? `?${query}` : "";
      const { json } = await call("usage", "GET", `${orgPath}/databases/${own(name)}/usage${suffix}`);
      const usage = json?.database?.usage ?? json?.usage ?? {};
      const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;
      return { rowsRead: number(usage.rows_read), rowsWritten: number(usage.rows_written), storageBytes: number(usage.storage_bytes) };
    },
  };
  return client;
}
