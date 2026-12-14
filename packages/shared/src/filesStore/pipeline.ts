// Turso /v2/pipeline (Hrana over HTTP) client. This is the only code that
// sends SQL to Turso. It uses plain fetch, so it runs in the agent bundle, the
// Convex default runtime and Node actions without a native dependency.
//
// Error messages never contain the token, the request body or SQL arguments.

export type SqlValue = string | number | boolean | null;
export interface Stmt { sql: string; args?: SqlValue[] }
export interface StmtResult {
  columns: string[];
  rows: Record<string, string | number | null>[];
  affectedRowCount: number;
  rowsRead?: number;
  rowsWritten?: number;
}
export type FilesStoreErrorKind = "unauthorized" | "constraint" | "http" | "network" | "timeout" | "invalid_response" | "sql";

export class FilesStoreError extends Error {
  constructor(readonly kind: FilesStoreErrorKind, message: string, readonly status?: number, readonly statementIndex?: number) {
    super(message.slice(0, 200));
    this.name = "FilesStoreError";
  }
}

export interface FetchResponseLike { status: number; ok: boolean; text(): Promise<string> }
export type FetchLike = (url: string, init: {
  method: string; headers: Record<string, string>; body?: string; redirect: "manual"; signal?: AbortSignal;
}) => Promise<FetchResponseLike>;

export interface PipelineClient {
  /** Runs the statements in order. Throws the first statement error. */
  execute(stmts: Stmt[]): Promise<StmtResult[]>;
  /** Runs the statements in order and returns each result or error. */
  executeSettled(stmts: Stmt[]): Promise<(StmtResult | FilesStoreError)[]>;
  /**
   * Runs the statements as one write transaction (a Hrana batch: BEGIN
   * IMMEDIATE, each statement only if the previous step succeeded, COMMIT, and
   * ROLLBACK unless COMMIT succeeded). Returns each statement's result, or
   * throws the first failure; nothing is applied unless every statement ran.
   */
  executeTransaction(stmts: Stmt[]): Promise<StmtResult[]>;
}

type HranaValue =
  | { type: "null" }
  | { type: "integer"; value: string }
  | { type: "float"; value: number }
  | { type: "text"; value: string }
  | { type: "blob"; base64: string };

/**
 * The files-mirror protocol (X-DriveOS-Files-Mirror-Protocol) that agents and
 * the backend share. Version 2 agents send non-integer numbers as text
 * (encodeSqlValue). Version 1 agents sent them as Hrana floats, which Turso can
 * store as a different double, so the backend copies their rows itself.
 */
export const FILES_MIRROR_PROTOCOL = 2;

/**
 * Turso parses a Hrana `float` argument lossily. It reads the JSON number's
 * digits as a u64, rounds that to a double, then multiplies or divides by a
 * power of ten. The double rounding can store a 17-digit value as the
 * neighbouring double. Most Windows file times have 17 digits
 * (1797221013210.6707 is stored as 1797221013210.671). On dev, 115 of 2,180
 * such values changed.
 *
 * A non-integer number is therefore sent as its shortest round-trip decimal
 * text. SQLite converts it to a double when it applies REAL affinity, that is
 * when the value is stored in a REAL column or compared with one; on dev that
 * gave back the original double for all 3,000 file times probed. Bind
 * non-integer numbers only in those places: anywhere else the value stays text.
 */
export function encodeSqlValue(value: SqlValue): HranaValue {
  if (value === null) return { type: "null" };
  if (typeof value === "string") return { type: "text", value };
  if (typeof value === "boolean") return { type: "integer", value: value ? "1" : "0" };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new FilesStoreError("invalid_response", "A SQL argument is not a finite number.");
    if (Number.isSafeInteger(value)) return { type: "integer", value: String(value) };
    return { type: "text", value: String(value) };
  }
  throw new FilesStoreError("invalid_response", "Unsupported SQL argument type.");
}

export function decodeSqlValue(value: unknown): string | number | null {
  const v = value as { type?: unknown; value?: unknown };
  if (!v || typeof v !== "object") throw new FilesStoreError("invalid_response", "Turso returned a malformed value.");
  switch (v.type) {
    case "null": return null;
    case "text":
      if (typeof v.value !== "string") break;
      return v.value;
    case "float":
      if (typeof v.value !== "number" || !Number.isFinite(v.value)) break;
      return v.value;
    case "integer": {
      if (typeof v.value !== "string" || !/^-?\d+$/.test(v.value)) break;
      const parsed = Number(v.value);
      if (!Number.isSafeInteger(parsed)) throw new FilesStoreError("invalid_response", "Turso returned an integer outside the safe range.");
      return parsed;
    }
    case "blob": throw new FilesStoreError("invalid_response", "Turso returned a blob value, which DriveOS never stores.");
  }
  throw new FilesStoreError("invalid_response", "Turso returned a malformed value.");
}

function sanitize(message: string, token: string) {
  let text = String(message || "");
  if (token) text = text.split(token).join("[redacted]");
  return text.replace(/[\r\n]+/g, " ").slice(0, 200);
}

function statementError(error: any, index: number, token: string) {
  const message = sanitize(error?.message ?? "SQL error", token);
  const kind: FilesStoreErrorKind = /UNIQUE constraint failed/i.test(message) ? "constraint" : "sql";
  return new FilesStoreError(kind, `Turso statement ${index} failed: ${message}`, undefined, index);
}

function decodeResult(raw: any, index: number, token: string): StmtResult | FilesStoreError {
  if (!raw || typeof raw !== "object") return new FilesStoreError("invalid_response", "Turso returned a malformed result.", undefined, index);
  if (raw.type === "error") return statementError(raw.error, index, token);
  return decodeExecuteResult(raw.type === "ok" && raw.response?.type === "execute" ? raw.response.result : null, index);
}

function decodeExecuteResult(result: any, index: number): StmtResult | FilesStoreError {
  if (!result || !Array.isArray(result.cols) || !Array.isArray(result.rows))
    return new FilesStoreError("invalid_response", "Turso returned a malformed result.", undefined, index);
  try {
    const columns: string[] = result.cols.map((col: any, i: number) => typeof col?.name === "string" && col.name ? col.name : `col${i}`);
    const rows = result.rows.map((row: unknown) => {
      if (!Array.isArray(row) || row.length !== columns.length) throw new FilesStoreError("invalid_response", "Turso returned a malformed row.");
      const out: Record<string, string | number | null> = {};
      columns.forEach((name, i) => { out[name] = decodeSqlValue(row[i]); });
      return out;
    });
    const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
    return {
      columns, rows,
      affectedRowCount: count(result.affected_row_count) ?? 0,
      rowsRead: count(result.rows_read),
      rowsWritten: count(result.rows_written),
    };
  } catch (error) {
    return error instanceof FilesStoreError ? new FilesStoreError(error.kind, error.message, undefined, index)
      : new FilesStoreError("invalid_response", "Turso returned a malformed result.", undefined, index);
  }
}

export function createPipelineClient(options: { url: string; token: string; fetch?: FetchLike; timeoutMs?: number }): PipelineClient {
  const base = options.url.replace(/\/+$/, "");
  if (!/^https?:\/\/[^/?#]+$/i.test(base)) throw new FilesStoreError("invalid_response", "The Turso database URL is invalid.");
  const endpoint = `${base}/v2/pipeline`;
  const token = options.token;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const doFetch: FetchLike = options.fetch ?? ((url, init) => (globalThis.fetch as any)(url, init));

  const encodeStmt = (stmt: Stmt) => ({ sql: stmt.sql, args: (stmt.args ?? []).map(encodeSqlValue) });

  /** Sends the requests plus a close; returns the raw result of each request. */
  async function send(requests: unknown[]): Promise<any[]> {
    const body = JSON.stringify({ requests: [...requests, { type: "close" }] });
    const Controller = (globalThis as any).AbortController as typeof AbortController | undefined;
    const controller = Controller ? new Controller() : undefined;
    let timedOut = false;
    const timer = controller ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : undefined;
    let response: FetchResponseLike;
    let text: string;
    try {
      response = await doFetch(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body, redirect: "manual", ...(controller ? { signal: controller.signal } : {}),
      });
      text = await response.text();
    } catch (error: any) {
      if (timedOut) throw new FilesStoreError("timeout", `Turso request timed out after ${Math.round(timeoutMs / 1000)}s.`);
      throw new FilesStoreError("network", `Turso request failed: ${sanitize(error?.message ?? "network error", token)}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
    // Never forward the token to a redirect target.
    if (response.status >= 300 && response.status < 400)
      throw new FilesStoreError("http", `Turso returned a redirect (HTTP ${response.status}); redirects are refused.`, response.status);
    if (response.status === 401 || response.status === 403)
      throw new FilesStoreError("unauthorized", `Turso rejected the database token (HTTP ${response.status}).`, response.status);
    if (!response.ok) throw new FilesStoreError("http", `Turso returned HTTP ${response.status}.`, response.status);
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { throw new FilesStoreError("invalid_response", "Turso returned a non-JSON response."); }
    const results = parsed?.results;
    if (!Array.isArray(results) || results.length !== requests.length + 1)
      throw new FilesStoreError("invalid_response", "Turso returned an unexpected number of results.");
    return results.slice(0, requests.length);
  }

  async function run(stmts: Stmt[]): Promise<(StmtResult | FilesStoreError)[]> {
    if (!stmts.length) return [];
    const results = await send(stmts.map(stmt => ({ type: "execute", stmt: encodeStmt(stmt) })));
    return stmts.map((_stmt, index) => decodeResult(results[index], index, token));
  }

  async function transaction(stmts: Stmt[]): Promise<StmtResult[]> {
    if (!stmts.length) return [];
    // Step 0 is BEGIN, statement i is step i + 1, then COMMIT and ROLLBACK.
    const commit = stmts.length + 1;
    const steps = [
      { stmt: { sql: "BEGIN IMMEDIATE", args: [] } },
      ...stmts.map((stmt, i) => ({ stmt: encodeStmt(stmt), condition: { type: "ok", step: i } })),
      { stmt: { sql: "COMMIT", args: [] }, condition: { type: "ok", step: commit - 1 } },
      { stmt: { sql: "ROLLBACK", args: [] }, condition: { type: "not", cond: { type: "ok", step: commit } } },
    ];
    const [raw] = await send([{ type: "batch", batch: { steps } }]);
    if (raw?.type === "error") throw new FilesStoreError("sql", `Turso batch failed: ${sanitize(raw.error?.message ?? "error", token)}`);
    const result = raw?.type === "ok" && raw.response?.type === "batch" ? raw.response.result : null;
    const stepResults = result?.step_results, stepErrors = result?.step_errors;
    if (!Array.isArray(stepResults) || !Array.isArray(stepErrors) || stepResults.length !== steps.length || stepErrors.length !== steps.length)
      throw new FilesStoreError("invalid_response", "Turso returned a malformed batch result.");
    const failed = stepErrors.findIndex((error: unknown) => error);
    if (failed === 0) throw new FilesStoreError("sql", `Turso could not start a transaction: ${sanitize(stepErrors[0]?.message ?? "error", token)}`);
    if (failed > 0 && failed <= stmts.length) throw statementError(stepErrors[failed], failed - 1, token);
    if (!stepResults[commit]) throw new FilesStoreError("sql", "Turso did not commit the transaction; nothing was applied.");
    return stmts.map((_stmt, i) => {
      const decoded = decodeExecuteResult(stepResults[i + 1], i);
      if (decoded instanceof FilesStoreError) throw decoded;
      return decoded;
    });
  }

  return {
    async execute(stmts) {
      const settled = await run(stmts);
      const failure = settled.find((item): item is FilesStoreError => item instanceof FilesStoreError);
      if (failure) throw failure;
      return settled as StmtResult[];
    },
    executeSettled: run,
    executeTransaction: transaction,
  };
}
