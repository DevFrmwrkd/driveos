import {
  createPipelineClient, FILES_MIRROR_PROTOCOL, FilesStoreError, isTursoDatabaseUrl, upsertFileRowsStatements, validateFileRow,
  type FetchLike, type FileRow,
} from "@driveos/shared";

// Writes the catalog rows the backend accepted into this workspace's Turso
// database (dual mode). Convex stays authoritative: a failed write never fails
// a scan. The backend is told once per pass, and its next reconcile copies the
// missing rows.
//
// The database token lives only in this object's memory. It is never logged,
// saved to config/state/caches, or written to the offline sync log.

export type MirrorFailureReason = "timeout" | "network" | "http_error" | "unauthorized" | "conflict" | "invalid_response";
export type MirrorPost = (endpoint: "filesStoreCredentials" | "filesMirrorStatus", payload: unknown) => Promise<{ status: number; body: any }>;

export interface FilesMirrorOptions {
  /** POSTs to the backend's /api/<endpoint>. Must not write the offline sync log. */
  post: MirrorPost;
  fetch?: FetchLike;
  now?: () => number;
  log?: (message: string) => void;
  /** Test-only: also accept http://127.0.0.1:<port>. Never set from config or env. */
  allowLoopbackForTests?: boolean;
}

interface Credentials { url: string; token: string; expiresAt: number }

const REFRESH_MARGIN_MS = 5 * 60_000;
const NOT_DUAL_RETRY_MS = 10 * 60_000;
const WRITE_TIMEOUT_MS = 15_000;
const MAX_ROWS_PER_WRITE = 100;

function failureReason(error: unknown): MirrorFailureReason {
  if (!(error instanceof FilesStoreError)) return "invalid_response";
  switch (error.kind) {
    case "timeout": return "timeout";
    case "network": return "network";
    case "unauthorized": return "unauthorized";
    case "constraint": return "conflict";
    case "http": return "http_error";
    default: return "invalid_response";
  }
}

export class FilesMirror {
  private credentials: Credentials | null = null;
  private retryAfter = 0;
  private failed: MirrorFailureReason | null = null;
  private unmirrored = 0;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: FilesMirrorOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (message => console.warn(message));
  }

  /** While true, upload calls send X-DriveOS-Files-Mirror-Protocol: FILES_MIRROR_PROTOCOL. */
  get active(): boolean {
    return this.credentials !== null && this.failed === null && this.credentials.expiresAt > this.now();
  }

  /** Starts a scan or watch flush: clears the previous pass's failure state. */
  beginPass() {
    this.failed = null;
    this.unmirrored = 0;
  }

  /** Fetches credentials, or refreshes them when less than 5 minutes remain. Never throws. */
  async prepare(): Promise<void> {
    const now = this.now();
    if (this.credentials && this.credentials.expiresAt - now > REFRESH_MARGIN_MS) return;
    if (!this.credentials && now < this.retryAfter) return;
    await this.fetchCredentials();
  }

  private validUrl(url: unknown): url is string {
    if (typeof url !== "string") return false;
    if (isTursoDatabaseUrl(url)) return true;
    return Boolean(this.options.allowLoopbackForTests) && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url);
  }

  /** "dual" when credentials are held; "convex" only when FILES_BACKEND is convex. */
  private async fetchCredentials(): Promise<"dual" | "convex" | "unavailable"> {
    this.credentials = null;
    try {
      const { status, body } = await this.options.post("filesStoreCredentials", {});
      const db = body?.database;
      // A backend that does not name this protocol would not return rows for
      // it (an older backend rejects the header): mirror nothing.
      if (status === 200 && body?.mode === "dual" && body?.mirrorProtocol === FILES_MIRROR_PROTOCOL && db && this.validUrl(db.url) &&
        typeof db.token === "string" && db.token.length >= 16 && db.token.length <= 8192 && !/\s/.test(db.token) &&
        typeof db.expiresAt === "number" && Number.isFinite(db.expiresAt) && db.expiresAt > this.now()) {
        this.credentials = { url: db.url, token: db.token, expiresAt: db.expiresAt };
        return "dual";
      }
      // An older backend (404 or no mirrorProtocol), convex mode, or a database
      // that is not ready yet: mirror nothing and ask again later.
      const seconds = Number(body?.retryAfterSeconds);
      this.retryAfter = this.now() + (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, NOT_DUAL_RETRY_MS) : NOT_DUAL_RETRY_MS);
      return status === 200 && body?.mode === "convex" && body?.reason === "backend_convex" ? "convex" : "unavailable";
    } catch {
      this.retryAfter = this.now() + NOT_DUAL_RETRY_MS;
      return "unavailable";
    }
  }

  private stop(reason: MirrorFailureReason, rows: number) {
    if (!this.failed) {
      this.failed = reason;
      this.log(`[Files Mirror] Turso write stopped (${reason}); the backend will reconcile the remaining rows.`);
    }
    this.unmirrored += rows;
  }

  private async execute(rows: FileRow[]) {
    const credentials = this.credentials!;
    const client = createPipelineClient({ url: credentials.url, token: credentials.token, fetch: this.options.fetch, timeoutMs: WRITE_TIMEOUT_MS });
    await client.execute(upsertFileRowsStatements(rows, MAX_ROWS_PER_WRITE));
  }

  /** Writes the rows returned in an upload response's `mirror` field. Never throws. */
  async write(mirror: unknown): Promise<void> {
    const raw = (mirror as { rows?: unknown } | undefined)?.rows;
    if (!Array.isArray(raw) || raw.length === 0) return;
    if (this.failed) { this.unmirrored += raw.length; return; }
    if (raw.length > MAX_ROWS_PER_WRITE) return this.stop("invalid_response", raw.length);
    let rows: FileRow[];
    try { rows = raw.map(row => validateFileRow(row)); } catch { return this.stop("invalid_response", raw.length); }
    if (!this.credentials || this.credentials.expiresAt - this.now() < REFRESH_MARGIN_MS) {
      const mode = await this.fetchCredentials();
      if (mode === "convex") return; // The backend switched back to convex: no mirror needed.
      if (mode !== "dual") return this.stop("unauthorized", rows.length);
    }
    let refreshed = false, retried = false;
    for (;;) {
      try {
        await this.execute(rows);
        return;
      } catch (error) {
        if (error instanceof FilesStoreError && error.kind === "unauthorized" && !refreshed) {
          refreshed = true;
          const mode = await this.fetchCredentials();
          if (mode === "convex") return; // The backend switched back to convex: no mirror needed.
          if (mode !== "dual") return this.stop("unauthorized", rows.length);
          continue;
        }
        if (error instanceof FilesStoreError && error.kind === "network" && !retried) { retried = true; continue; }
        return this.stop(failureReason(error), rows.length);
      }
    }
  }

  /** Reports a failed pass to the backend once, then resets. Never throws. */
  async finishPass(): Promise<void> {
    const reason = this.failed, rows = this.unmirrored;
    this.beginPass();
    if (!reason || rows < 1) return;
    try {
      await this.options.post("filesMirrorStatus", { unmirroredRows: Math.min(rows, 10_000_000), reason });
    } catch { /* The backend reconciles on its own schedule; never fail the scan. */ }
  }
}
