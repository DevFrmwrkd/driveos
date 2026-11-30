import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url), modules = new Map();
const reference = parts => new Proxy(() => {}, { get: (_target, name) => name === Symbol.toPrimitive ? () => parts.join(".") : reference([...parts, name]) });
function load(filename) {
  filename = path.resolve(filename);
  if (modules.has(filename)) return modules.get(filename);
  const exports = {}; modules.set(filename, exports);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const require = name => {
    if (name === "./_generated/server") return Object.fromEntries(["query", "mutation", "internalQuery", "internalMutation", "internalAction"].map(key => [key, definition => definition]));
    if (name === "./_generated/api") return { internal: reference([]) };
    if (name === "@convex-dev/auth/server") return { authTables: {} };
    if (name === "./access") return {
      requireMember: async ctx => ({ tenantId: ctx.tenantId }),
      requireRole: async ctx => ({ tenantId: ctx.tenantId }),
      inTenant: (row, tenantId) => row?.tenantId === tenantId ? row : null,
    };
    if (name.startsWith(".")) return load(path.resolve(path.dirname(filename), `${name}.ts`));
    return nodeRequire(name);
  };
  new Function("require", "exports", code)(require, exports);
  return exports;
}

const schema = load(path.join(repository, "convex/schema.ts")).default;
const indexes = new Map(JSON.parse(schema.export()).tables.map(table => [table.tableName,
  new Map(table.indexes.map(index => [index.indexDescriptor, index.fields]))]));
const files = load(path.join(repository, "convex/files.ts"));
const scans = load(path.join(repository, "convex/scans.ts"));
const tenants = load(path.join(repository, "convex/tenants.ts"));

// Enforce the real schema's index availability, prefix field order and sorting.
// Ordinary equality-only mocks would miss callers of a removed index.
function fixture() {
  let sequence = 0;
  const tables = new Map(), documents = new Map(), reads = [], scheduled = [];
  const add = (table, data) => {
    const row = { ...structuredClone(data), _id: `${table}:${++sequence}`, _creationTime: sequence };
    if (!tables.has(table)) tables.set(table, []);
    tables.get(table).push(row); documents.set(row._id, row); return row;
  };
  const compare = (a, b) => a === b ? 0 : a === undefined ? -1 : b === undefined ? 1 : a < b ? -1 : 1;
  const value = (expression, row) => typeof expression === "function" ? expression(row) : expression;
  const filters = { field: field => row => row[field], eq: (a, b) => row => value(a, row) === value(b, row) };
  const db = {
    normalizeId: (table, id) => typeof id === "string" && id.startsWith(`${table}:`) ? id : null,
    get: async id => structuredClone(documents.get(id) ?? null),
    system: { get: async () => null },
    insert: async (table, data) => add(table, data)._id,
    patch: async (id, patch) => {
      const row = documents.get(id); assert.ok(row);
      for (const [key, next] of Object.entries(patch)) if (next === undefined) delete row[key]; else row[key] = structuredClone(next);
    },
    query(table) {
      const predicates = [];
      let fields = ["_creationTime"];
      const selected = () => (tables.get(table) ?? []).filter(row => predicates.every(predicate => predicate(row)))
        .sort((a, b) => fields.reduce((order, field) => order || compare(a[field], b[field]), 0));
      const chain = {
        withIndex(name, configure) {
          const declared = indexes.get(table)?.get(name);
          assert.ok(declared, `Unknown ${table} index ${name}`);
          fields = [...declared, "_creationTime"];
          const read = { table, index: name, equalities: [] }; reads.push(read);
          const q = { eq(field, expected) {
            assert.equal(field, fields[read.equalities.length], "Index equality must follow prefix field order");
            read.equalities.push([field, expected]); predicates.push(row => row[field] === expected); return q;
          } };
          configure(q); return chain;
        },
        filter(configure) { predicates.push(configure(filters)); return chain; },
        async take(count) { return structuredClone(selected().slice(0, count)); },
        async first() { return (await chain.take(1))[0] ?? null; },
        async paginate({ cursor, numItems }) {
          const rows = selected(), offset = Number(cursor ?? 0), end = offset + numItems;
          return { page: structuredClone(rows.slice(offset, end)), isDone: end >= rows.length, continueCursor: String(end) };
        },
      }; return chain;
    },
  };
  const ctx = { tenantId: "tenant-own", db, scheduler: {
    runAfter: async (delay, ref, args) => { scheduled.push({ delay, ref: String(ref), args: structuredClone(args) }); return "_scheduled_functions:1"; },
  } };
  return { ctx, add, reads, scheduled, rows: table => tables.get(table) ?? [] };
}

test("files keeps exactly the five indexes required by catalog reads and ownership checks", () => {
  assert.deepEqual(Object.fromEntries(indexes.get("files")), {
    by_project_active: ["projectId", "deletedAt"],
    by_drive_path: ["driveId", "path"],
    by_drive_catalog_owner: ["driveId", "tenantId", "machineId"],
    by_drive_active: ["driveId", "deletedAt"],
    by_tenant_active: ["tenantId", "deletedAt"],
  });
  assert.deepEqual(indexes.get("cloudFiles").get("by_project"), ["projectId"]);
});

test("all five file-list branches retain active filtering, result order and limits", async () => {
  const f = fixture(), tenantId = f.ctx.tenantId;
  const project = f.add("projects", { tenantId }), drive = f.add("drives", { tenantId });
  const otherProject = f.add("projects", { tenantId }), otherDrive = f.add("drives", { tenantId });
  const foreignProject = f.add("projects", { tenantId: "tenant-foreign" });
  const foreignDrive = f.add("drives", { tenantId: "tenant-foreign" });
  const shared = { tenantId, projectId: project._id, driveId: drive._id, classification: "CACHE", riskLevel: "green" };
  f.add("files", { ...shared, deletedAt: 1 });
  const first = f.add("files", shared);
  const second = f.add("files", { ...shared, projectId: otherProject._id, driveId: otherDrive._id, classification: "PROXY", riskLevel: "yellow" });
  const third = f.add("files", shared);
  f.add("files", { ...shared, tenantId: "tenant-foreign", projectId: foreignProject._id, driveId: foreignDrive._id });
  for (const [args, expected] of [
    [{}, [first, second, third]],
    [{ projectId: project._id }, [first, third]],
    [{ driveId: drive._id }, [first, third]],
    [{ classification: "CACHE" }, [first, third]],
    [{ riskLevel: "yellow" }, [second]],
  ]) {
    assert.deepEqual((await files.list.handler(f.ctx, args)).map(row => row._id), expected.map(row => row._id));
    assert.deepEqual((await files.list.handler(f.ctx, { ...args, limit: 1 })).map(row => row._id), expected.slice(0, 1).map(row => row._id));
  }
  assert.deepEqual(await files.list.handler(f.ctx, { projectId: foreignProject._id }), []);
  assert.deepEqual(await files.list.handler(f.ctx, { driveId: foreignDrive._id }), []);
});

test("analysis pages continue across active tenant files without returning tombstones", async () => {
  const f = fixture(), tenantId = f.ctx.tenantId;
  const first = f.add("files", { tenantId, path: "/first.mov", sizeBytes: 10 });
  f.add("files", { tenantId, deletedAt: 1, path: "/removed.mov" });
  f.add("files", { tenantId: "tenant-foreign", path: "/foreign.mov" });
  const second = f.add("files", { tenantId, path: "/second.mov", sizeBytes: 20 });
  const page = await files.pageForAnalysis.handler(f.ctx, { tenantId, cursor: null, numItems: 1 });
  assert.equal(page.isDone, false); assert.deepEqual(page.files.map(row => row._id), [first._id]);
  const next = await files.pageForAnalysis.handler(f.ctx, { tenantId, cursor: page.continueCursor, numItems: 1 });
  assert.equal(next.isDone, true); assert.deepEqual(next.files.map(row => row._id), [second._id]);
});

test("analysis existence preserves active and deleted-only catalogs and ignores other tenants", async () => {
  for (const catalog of ["active", "deleted", "empty", "foreign"]) {
    const f = fixture();
    if (catalog !== "empty") f.add("files", {
      tenantId: catalog === "foreign" ? "tenant-foreign" : f.ctx.tenantId,
      ...(catalog === "deleted" ? { deletedAt: 123 } : {}),
    });
    const result = await scans.requestAnalysis.handler(f.ctx, {});
    assert.equal(result.scheduled, catalog === "active" || catalog === "deleted", catalog);
    assert.equal(f.scheduled.length, result.scheduled ? 1 : 0);
    const read = f.reads.find(entry => entry.table === "files");
    assert.deepEqual(read, { table: "files", index: "by_tenant_active", equalities: [["tenantId", f.ctx.tenantId]] });
  }
});

test("legacy files backfill includes active and deleted rows across bounded batches", async () => {
  const f = fixture();
  const legacy = [
    f.add("files", { path: "/active-a.mov" }),
    f.add("files", { path: "/deleted-a.mov", deletedAt: 300 }),
    f.add("files", { path: "/deleted-b.mov", deletedAt: 100 }),
    f.add("files", { path: "/active-b.mov" }),
    f.add("files", { path: "/deleted-c.mov", deletedAt: 200 }),
  ];
  const assigned = f.add("files", { tenantId: "tenant-existing", path: "/assigned.mov" });
  const before = structuredClone(assigned), results = [];
  for (let page = 0; page < 3; page++) results.push(await tenants.backfillTablePage.handler(f.ctx, {
    table: "files", tenantId: f.ctx.tenantId, batch: 2,
  }));
  assert.deepEqual(results, [{ patched: 2, done: false }, { patched: 2, done: false }, { patched: 1, done: true }]);
  assert.ok(legacy.every(row => row.tenantId === f.ctx.tenantId));
  assert.deepEqual(assigned, before);
  assert.deepEqual(legacy.map(row => row.deletedAt), [undefined, 300, 100, undefined, 200]);
  assert.ok(f.reads.every(read => read.index === "by_tenant_active"));
  assert.ok(f.reads.every(read => read.equalities.length === 1 && read.equalities[0][0] === "tenantId" && read.equalities[0][1] === undefined));
});

test("non-files backfill retains each table's existing tenant index", async () => {
  for (const [table, declared] of indexes) {
    if (!declared.has("by_tenant")) continue;
    const f = fixture(), legacy = f.add(table, {}), assigned = f.add(table, { tenantId: "tenant-existing" });
    assert.deepEqual(await tenants.backfillTablePage.handler(f.ctx, { table, tenantId: f.ctx.tenantId, batch: 2 }), { patched: 1, done: true });
    assert.equal(legacy.tenantId, f.ctx.tenantId); assert.equal(assigned.tenantId, "tenant-existing");
    assert.deepEqual(f.reads, [{ table, index: "by_tenant", equalities: [["tenantId", undefined]] }]);
  }
});
