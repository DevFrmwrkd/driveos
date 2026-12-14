// Test double for Turso: the Hrana /v2/pipeline protocol executed on
// node:sqlite, plus a fake Platform API (create, get, list, mint, rotate,
// usage). One `fetch` serves both, keyed by URL, like the real services.
//
// Requires node:sqlite (Node >= 22.13).
let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  throw new Error("The Turso file-store tests require Node >= 22.13 (node:sqlite).");
}

export const FAKE_ORG = "frmwrkd";
const API = "https://api.turso.tech";

function b64url(text) { return Buffer.from(text, "utf8").toString("base64url"); }
export function decodeFakeJwt(token) {
  const [, payload] = String(token).split(".");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

function toHrana(value) {
  if (value === null || value === undefined) return { type: "null" };
  if (typeof value === "bigint") return { type: "integer", value: value.toString() };
  if (typeof value === "number") return Number.isInteger(value) ? { type: "integer", value: String(value) } : { type: "float", value };
  if (typeof value === "string") return { type: "text", value };
  if (value instanceof Uint8Array) return { type: "blob", base64: Buffer.from(value).toString("base64") };
  throw new Error(`Unsupported SQLite value ${typeof value}`);
}
/**
 * Turso's parse of a Hrana float argument, which is lossy: the JSON number's
 * digits are read as a u64 and rounded to a double, then multiplied or divided
 * by the double nearest 10^k. Some 17-digit values become the neighbouring
 * double (1797221013210.6707 is stored as 1797221013210.671). This model
 * predicted Turso's result for all 3,009 values probed on dev (PR 85).
 */
export function tursoFloatArg(value) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(JSON.stringify(value));
  if (!match) return value;
  const [, sign, whole, fraction = "", exponentText = "0"] = match;
  const digits = BigInt(whole + fraction);
  if (digits > 18446744073709551615n) return value; // beyond u64 Turso takes another path, not modelled
  const exponent = Number(exponentText) - fraction.length;
  if (Math.abs(exponent) > 308) return value;
  const significand = Number(digits);
  const parsed = exponent >= 0 ? significand * Number(`1e${exponent}`) : significand / Number(`1e${-exponent}`);
  return sign ? -parsed : parsed;
}
function fromHrana(value) {
  switch (value?.type) {
    case "null": return null;
    case "integer": { const n = BigInt(value.value); return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n; }
    case "float": return tursoFloatArg(value.value);
    case "text": return value.value;
    default: throw new Error(`Unsupported Hrana value ${value?.type}`);
  }
}

function response(status, body) {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, text: async () => text, json: async () => JSON.parse(text) };
}

export function createFakeTurso({ org = FAKE_ORG, now = () => Date.now() } = {}) {
  const databases = new Map(); // name -> { name, group, hostname, sqlite, generation, usage }
  const calls = [];
  const faults = []; // { match(url, init) => bool, respond() => response }
  let mintedTokens = 0;

  function execute(db, stmt) {
    const sql = stmt.sql;
    const args = (stmt.args ?? []).map(fromHrana);
    const prepared = db.sqlite.prepare(sql);
    const returnsRows = /^\s*(SELECT|WITH|PRAGMA|VALUES)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
    if (returnsRows) {
      const rows = prepared.all(...args);
      const columns = rows.length ? Object.keys(rows[0]) : [];
      db.usage.rowsRead += rows.length;
      return { cols: columns.map(name => ({ name, decltype: null })), rows: rows.map(row => columns.map(column => toHrana(row[column]))),
        affected_row_count: 0, last_insert_rowid: null, rows_read: rows.length, rows_written: 0 };
    }
    const result = prepared.run(...args);
    const changes = Number(result.changes);
    db.usage.rowsWritten += changes;
    return { cols: [], rows: [], affected_row_count: changes, last_insert_rowid: null, rows_read: 0, rows_written: changes };
  }

  // Hrana batch: each step runs only when its condition holds (ok / error /
  // not / and / or over earlier steps). A skipped step has neither a result
  // nor an error, exactly like sqld.
  function batch(db, { steps }) {
    const stepResults = [], stepErrors = [];
    const holds = cond => {
      if (!cond) return true;
      switch (cond.type) {
        case "ok": return Boolean(stepResults[cond.step]);
        case "error": return Boolean(stepErrors[cond.step]);
        case "not": return !holds(cond.cond);
        case "and": return cond.conds.every(holds);
        case "or": return cond.conds.some(holds);
        default: throw new Error(`unsupported condition ${cond.type}`);
      }
    };
    for (const step of steps) {
      if (!holds(step.condition)) { stepResults.push(null); stepErrors.push(null); continue; }
      try {
        if (db.failNext?.(step.stmt.sql)) { db.failNext = null; throw Object.assign(new Error("injected failure"), { code: "SQLITE_ERROR" }); }
        stepResults.push(execute(db, step.stmt)); stepErrors.push(null);
      } catch (error) {
        stepResults.push(null); stepErrors.push({ message: error.message, code: error.code ?? "SQLITE_ERROR" });
      }
    }
    db.batches = (db.batches ?? 0) + 1;
    return { step_results: stepResults, step_errors: stepErrors };
  }

  function tokenValid(db, header) {
    const match = /^Bearer (.+)$/.exec(header || "");
    if (!match) return false;
    try {
      const payload = decodeFakeJwt(match[1]);
      return payload.db === db.name && payload.gen === db.generation && payload.exp * 1000 > now() && match[1].endsWith(".fake-signature");
    } catch { return false; }
  }

  function pipeline(db, init) {
    if (!tokenValid(db, init.headers?.Authorization)) return response(401, { error: "Unauthorized" });
    const body = JSON.parse(init.body);
    const results = body.requests.map(request => {
      if (request.type === "close") return { type: "ok", response: { type: "close" } };
      if (request.type === "batch") return { type: "ok", response: { type: "batch", result: batch(db, request.batch) } };
      if (request.type !== "execute") return { type: "error", error: { message: `unsupported request ${request.type}` } };
      try {
        return { type: "ok", response: { type: "execute", result: execute(db, request.stmt) } };
      } catch (error) {
        return { type: "error", error: { message: error.message, code: error.code ?? "SQLITE_ERROR" } };
      }
    });
    return response(200, { baton: null, base_url: null, results });
  }

  function databaseJson(db) { return { Name: db.name, DbId: `id-${db.name}`, Hostname: db.hostname, group: db.group, regions: ["aws-eu-central-1"] }; }

  function platform(url, init) {
    const path = url.pathname;
    const prefix = `/v1/organizations/${org}/databases`;
    if (!path.startsWith(prefix)) return response(404, { error: "not found" });
    const rest = path.slice(prefix.length);
    if (rest === "" && init.method === "GET") {
      const group = url.searchParams.get("group");
      return response(200, { databases: [...databases.values()].filter(db => !group || db.group === group).map(databaseJson) });
    }
    if (rest === "" && init.method === "POST") {
      const { name, group } = JSON.parse(init.body);
      if (databases.has(name)) return response(409, { error: "database already exists" });
      const db = { name, group, hostname: `${name}-${org}.aws-eu-central-1.turso.io`, sqlite: new DatabaseSync(":memory:"), generation: 1,
        usage: { rowsRead: 0, rowsWritten: 0 } };
      databases.set(name, db);
      return response(200, { database: { DbId: `id-${name}`, Hostname: db.hostname, Name: name } });
    }
    const match = /^\/([a-z0-9-]+)(\/auth\/tokens|\/auth\/rotate|\/usage)?$/.exec(rest);
    const db = match && databases.get(match[1]);
    if (!db) return response(404, { error: "database not found" });
    if (!match[2] && init.method === "GET") return response(200, { database: databaseJson(db) });
    if (match[2] === "/auth/tokens" && init.method === "POST") {
      const expiration = url.searchParams.get("expiration") || "";
      const m = /^(\d+)([mh])$/.exec(expiration);
      if (!m) return response(400, { error: "invalid expiration" });
      const seconds = Number(m[1]) * (m[2] === "h" ? 3600 : 60);
      const iat = Math.floor(now() / 1000);
      mintedTokens++;
      const access = url.searchParams.get("authorization") === "read-only" ? "ro" : "rw";
      return response(200, { jwt: `fake.${b64url(JSON.stringify({ db: db.name, gen: db.generation, a: access, iat, exp: iat + seconds, n: mintedTokens }))}.fake-signature` });
    }
    if (match[2] === "/auth/rotate" && init.method === "POST") { db.generation++; return response(200, ""); }
    if (match[2] === "/usage" && init.method === "GET")
      return response(200, { database: { uuid: `id-${db.name}`, instances: [], usage: { rows_read: db.usage.rowsRead, rows_written: db.usage.rowsWritten, storage_bytes: 4096 } } });
    return response(405, { error: "method not allowed" });
  }

  async function fetch(input, init = {}) {
    const url = new URL(String(input));
    calls.push({ url: url.href, method: init.method, redirect: init.redirect, authorization: init.headers?.Authorization });
    for (const [index, fault] of faults.entries()) {
      if (fault.match(url, init)) {
        if (fault.once) faults.splice(index, 1);
        return fault.respond(url, init);
      }
    }
    if (url.origin === API) {
      if (!/^Bearer .+/.test(init.headers?.Authorization || "")) return response(401, { error: "missing api token" });
      return platform(url, init);
    }
    const db = [...databases.values()].find(candidate => candidate.hostname === url.hostname);
    if (db && url.pathname === "/v2/pipeline" && init.method === "POST") return pipeline(db, init);
    throw new TypeError(`fetch failed: getaddrinfo ENOTFOUND ${url.hostname}`);
  }

  return {
    org, fetch, calls, databases,
    database: name => databases.get(name),
    query(name, sql, ...args) { return databases.get(name).sqlite.prepare(sql).all(...args); },
    run(name, sql, ...args) { return databases.get(name).sqlite.prepare(sql).run(...args); },
    /** Makes the next batch step whose SQL matches `pattern` fail on database `name`. */
    failStatement(name, pattern) { databases.get(name).failNext = sql => pattern.test(sql); },
    /** Removes every fault. */
    clearFaults() { faults.length = 0; },
    /** Adds a fault: match(url, init) => boolean, respond(url, init) => fake response. */
    fault(match, respond, { once = true } = {}) { faults.push({ match, respond, once }); },
    response,
    /** A standalone database (not registered with the Platform API) for SQL-only tests. */
    standalone(name = "standalone") {
      const db = { name, group: "default", hostname: `${name}-${org}.turso.io`, sqlite: new DatabaseSync(":memory:"), generation: 1, usage: { rowsRead: 0, rowsWritten: 0 } };
      databases.set(name, db);
      const iat = Math.floor(now() / 1000);
      const token = `fake.${b64url(JSON.stringify({ db: name, gen: 1, a: "rw", iat, exp: iat + 3600 }))}.fake-signature`;
      return { url: `https://${db.hostname}`, token, sqlite: db.sqlite };
    },
  };
}
