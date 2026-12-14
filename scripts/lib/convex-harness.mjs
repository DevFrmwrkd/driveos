// Runs real Convex modules (transpiled from convex/*.ts) against an in-memory
// database. Function references from `internal` resolve to the loaded
// handlers, so actions, HTTP handlers and schedulers run end to end.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const nodeRequire = createRequire(import.meta.url);
const ref = parts => new Proxy(() => {}, { get: (_t, key) => key === Symbol.toPrimitive ? () => parts.join(".") : key === "toString" ? () => parts.join(".") : ref([...parts, key]) });
export const internalRefs = ref([]);

export function createLoader({ overrides = new Map(), stubs = {} } = {}) {
  const modules = new Map();
  function load(filename) {
    filename = path.resolve(filename);
    if (modules.has(filename)) return modules.get(filename);
    const exports = {}; modules.set(filename, exports);
    const relative = path.relative(root, filename).split(path.sep).join("/");
    const source = overrides.get(relative) ?? fs.readFileSync(filename, "utf8");
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const require = name => {
      if (stubs[name]) return stubs[name];
      if (name === "./_generated/server") return Object.fromEntries(["query", "mutation", "action", "internalQuery", "internalMutation", "internalAction", "httpAction"].map(k => [k, d => d]));
      if (name === "./_generated/api") return { internal: internalRefs, api: internalRefs, components: {} };
      if (name.startsWith(".")) return load(path.resolve(path.dirname(filename), `${name.replace(/\.js$/, "")}.ts`));
      return nodeRequire(name);
    };
    new Function("require", "exports", code)(require, exports);
    return exports;
  }
  return { load, module: name => stubs[`./${name}`] ?? load(path.join(root, "convex", `${name}.ts`)) };
}

// Ids look like real Convex ids (lowercase alphanumerics, 32 characters).
export function createDb() {
  let serial = 0;
  const docs = new Map(), idTable = new Map(), tables = new Map(), log = [];
  const prefixes = new Map();
  const idFor = table => {
    if (!prefixes.has(table)) prefixes.set(table, table.replace(/[^a-z]/gi, "").toLowerCase().slice(0, 4).padEnd(4, "x"));
    return `${prefixes.get(table)}${String(++serial).padStart(28, "0")}`;
  };
  const rows = table => tables.get(table) ?? [];
  function add(table, value) {
    const row = { ...structuredClone(value), _id: idFor(table), _creationTime: serial };
    docs.set(row._id, row); idTable.set(row._id, table);
    if (!tables.has(table)) tables.set(table, []);
    tables.get(table).push(row);
    return row;
  }
  const db = {
    normalizeId: (table, id) => typeof id === "string" && idTable.get(id) === table ? id : null,
    async get(id) { log.push(["get", idTable.get(id) ?? "?", id]); return structuredClone(docs.get(id) ?? null); },
    async insert(table, value) { const row = add(table, value); log.push(["insert", table, row._id, structuredClone(value)]); return row._id; },
    async patch(id, patch) {
      const row = docs.get(id); assert.ok(row, `patch of missing ${id}`);
      log.push(["patch", idTable.get(id), id, structuredClone(patch)]);
      for (const [key, value] of Object.entries(patch)) if (value === undefined) delete row[key]; else row[key] = structuredClone(value);
    },
    async delete(id) {
      const row = docs.get(id); assert.ok(row, `delete of missing ${id}`);
      log.push(["delete", idTable.get(id), id]);
      docs.delete(id); const table = idTable.get(id); tables.set(table, rows(table).filter(other => other._id !== id));
    },
    query(table) {
      log.push(["query", table]);
      const filters = []; let desc = false;
      const selected = () => {
        const list = rows(table).filter(row => filters.every(fn => fn(row))).sort((a, b) => a._creationTime - b._creationTime);
        return desc ? list.reverse() : list;
      };
      const chain = {
        withIndex(_index, build) {
          if (build) {
            const q = {
              eq(key, value) { filters.push(row => row[key] === value); return q; },
              gt(key, value) { filters.push(row => row[key] !== undefined && row[key] > value); return q; },
              gte(key, value) { filters.push(row => row[key] !== undefined && row[key] >= value); return q; },
              lt(key, value) { filters.push(row => row[key] !== undefined && row[key] < value); return q; },
              lte(key, value) { filters.push(row => row[key] !== undefined && row[key] <= value); return q; },
            };
            build(q);
          }
          return chain;
        },
        filter(build) {
          const value = (x, row) => typeof x === "function" ? x(row) : x;
          const q = {
            field: f => row => f.split(".").reduce((v, part) => v?.[part], row),
            eq: (a, b) => row => value(a, row) === value(b, row),
            neq: (a, b) => row => value(a, row) !== value(b, row),
            and: (...conds) => row => conds.every(c => value(c, row)),
            or: (...conds) => row => conds.some(c => value(c, row)),
          };
          filters.push(build(q));
          return chain;
        },
        order(direction) { desc = direction === "desc"; return chain; },
        async first() { return structuredClone(selected()[0] ?? null); },
        async take(count) { return structuredClone(selected().slice(0, count)); },
        async collect() { return structuredClone(selected()); },
        async paginate({ cursor, numItems }) {
          const after = cursor ? Number(cursor) : desc ? Infinity : -Infinity;
          const list = selected().filter(row => desc ? row._creationTime < after : row._creationTime > after);
          const page = list.slice(0, numItems);
          const isDone = page.length >= list.length;
          return { page: structuredClone(page), isDone, continueCursor: page.length ? String(page[page.length - 1]._creationTime) : (cursor ?? "") };
        },
      };
      return chain;
    },
  };
  return { db, docs, add, rows: table => structuredClone(rows(table)), log, raw: id => docs.get(id) };
}

// ctx for queries, mutations, actions and HTTP actions. Scheduled calls are
// queued; drain() runs them (optionally only some function names).
export function createCtx(store, loader) {
  const scheduled = [];
  const resolve = reference => {
    const name = String(reference);
    const [moduleName, exportName] = name.split(".");
    const fn = loader.module(moduleName)[exportName];
    assert.ok(fn?.handler, `unknown function ${name}`);
    return { name, fn };
  };
  const ctx = {
    db: store.db,
    auth: { getUserIdentity: async () => ctx.identity ?? null },
    identity: null,
    scheduler: { runAfter: async (delay, reference, args) => { scheduled.push({ delay, name: String(reference), args: structuredClone(args) }); return `sched${scheduled.length}`; } },
    runQuery: async (reference, args) => structuredClone(await resolve(reference).fn.handler(ctx, structuredClone(args))),
    runMutation: async (reference, args) => structuredClone(await resolve(reference).fn.handler(ctx, structuredClone(args))),
    runAction: async (reference, args) => await resolve(reference).fn.handler(ctx, structuredClone(args)),
  };
  async function drain({ only, max = 500 } = {}) {
    const ran = [];
    for (let i = 0; i < max; i++) {
      const index = scheduled.findIndex(call => !only || only.includes(call.name));
      if (index < 0) return ran;
      const [call] = scheduled.splice(index, 1);
      ran.push({ name: call.name, result: await resolve(call.name).fn.handler(ctx, call.args) });
    }
    throw new Error("scheduler did not settle");
  }
  return { ctx, scheduled, drain };
}

export function withEnv(values) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) { previous[key] = process.env[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  return () => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; };
}

export const TURSO_ENV = {
  FILES_BACKEND: "dual", TURSO_ORG: "frmwrkd", TURSO_API_TOKEN: "synthetic-platform-api-token", TURSO_GROUP: "default",
  TURSO_DB_PREFIX: "driveos-test", TURSO_MAX_DATABASES: "10", TURSO_AGENT_TOKEN_MINUTES: undefined,
};

// A small catalog: two workspaces, machines, drives and files.
export function seedCatalog(store, { tenants = ["alpha", "beta"], filesPerDrive = 4 } = {}) {
  const out = {};
  let n = 0;
  for (const slug of tenants) {
    const tenant = store.add("tenants", { name: slug, slug, createdAt: 1 });
    const machine = store.add("machines", { tenantId: tenant._id, name: `${slug}-bay`, ownerId: "o", agentVersion: "1.2.6", platform: "win32", lastSeenAt: 1, status: "online", createdAt: 1 });
    const drive = store.add("drives", { tenantId: tenant._id, label: `${slug}-drive`, volumeId: `win32:${slug}`, machineId: machine._id, ownerId: "o",
      capacityBytes: 1, freeBytes: 1, usedBytes: 1, mountPath: `D:/${slug}`, tier: "hot", status: "online", lastSeenAt: 1, firstSeenAt: 1 });
    const files = [];
    for (let i = 0; i < filesPerDrive; i++) {
      n++;
      files.push(store.add("files", { tenantId: tenant._id, driveId: drive._id, machineId: machine._id, source: "local", path: `D:/${slug}/clip-${i}.mov`,
        name: `clip-${i}.mov`, extension: "mov", sizeBytes: 2_000_000 + (i % 2) * 10, createdAtFile: 1_733_000_000_000.5 + n, modifiedAtFile: 1_733_000_000_123.25 + n,
        lastSeenAt: 1_733_000_000_000, observationRevision: 1, quickHash: `q-${slug}-${i % 2}`, ...(i === 0 ? { fullHash: `f-${slug}` } : {}),
        classification: "RAW", riskLevel: "red", storageTier: "hot", isGenerated: false, isRaw: true, isFinal: false, isProjectFile: false,
        ...(i === filesPerDrive - 1 ? { deletedAt: 1_733_100_000_000, metadata: { synthetic: true, tags: ["b", "a"] } } : {}) }));
    }
    out[slug] = { tenant, machine, drive, files };
  }
  return out;
}
