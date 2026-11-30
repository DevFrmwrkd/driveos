import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import ts from "typescript";
import { prepareIndexOnlyBackend } from "./prepare-index-only-backend.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pinnedBaseline = JSON.parse(fs.readFileSync(path.join(repository, "rollouts/catalog-index-only/manifest.json"), "utf8")).baseCommit;
assert.match(pinnedBaseline, /^[a-f0-9]{40}$/);
const changedBackendFiles = new Set(["convex/schema.ts", "convex/scans.ts", "convex/tenants.ts"]);
const nodeRequire = createRequire(import.meta.url);
const git = args => execFileSync("git", args, { cwd: repository });
const baselineBytes = filename => git(["show", `${pinnedBaseline}:${filename}`]);
const reference = parts => new Proxy(() => {}, {
  get: (_target, name) => name === Symbol.toPrimitive ? () => parts.join(".") : reference([...parts, name]),
});

function runtime(root, overrides = new Map()) {
  const modules = new Map();
  function load(filename) {
    filename = path.resolve(filename);
    if (modules.has(filename)) return modules.get(filename);
    const exports = {}; modules.set(filename, exports);
    const relative = path.relative(root, filename).split(path.sep).join("/");
    const source = overrides.get(relative) ?? fs.readFileSync(filename, "utf8");
    const code = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const require = name => {
      if (name === "./_generated/server") return Object.fromEntries([
        "query", "mutation", "action", "internalQuery", "internalMutation", "internalAction",
      ].map(key => [key, definition => definition]));
      if (name === "./_generated/api") return { internal: reference([]) };
      if (name === "@convex-dev/auth/server") return { authTables: {} };
      if (name === "@driveos/shared") return load(path.join(root, "packages/shared/src/index.ts"));
      if (name.startsWith(".")) return load(path.resolve(path.dirname(filename), `${name.replace(/\.js$/, "")}.ts`));
      return nodeRequire(name);
    };
    // The real prepared handlers and access.ts run below. Only Convex's server
    // registration boundary is replaced so handlers can use an in-memory DB.
    new Function("require", "exports", code)(require, exports);
    return exports;
  }
  const schema = JSON.parse(load(path.join(root, "convex/schema.ts")).default.export());
  return {
    schema,
    indexes: new Map(schema.tables.map(table => [table.tableName,
      new Map(table.indexes.map(index => [index.indexDescriptor, index.fields]))])),
    files: load(path.join(root, "convex/files.ts")),
    scans: load(path.join(root, "convex/scans.ts")),
    tenants: load(path.join(root, "convex/tenants.ts")),
  };
}

// Index names, prefix equality rules, index sorting and tenant authentication
// come from the prepared schema/handlers, rather than accepting any mock index.
function fixture(backend) {
  let sequence = 0;
  const tables = new Map(), documents = new Map(), reads = [], scheduled = [], writes = [];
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
    insert: async (table, data) => { const row = add(table, data); writes.push({ action: "insert", table, id: row._id }); return row._id; },
    patch: async (id, patch) => {
      const row = documents.get(id); assert.ok(row);
      writes.push({ action: "patch", id, patch: structuredClone(patch) });
      for (const [key, next] of Object.entries(patch)) if (next === undefined) delete row[key]; else row[key] = structuredClone(next);
    },
    query(table) {
      const predicates = [];
      let fields = ["_creationTime"], direction = 1;
      const selected = () => (tables.get(table) ?? []).filter(row => predicates.every(predicate => predicate(row)))
        .sort((a, b) => direction * fields.reduce((order, field) => order || compare(a[field], b[field]), 0));
      const chain = {
        withIndex(name, configure) {
          const declared = backend.indexes.get(table)?.get(name);
          assert.ok(declared, `Unknown prepared ${table} index ${name}`);
          fields = [...declared, "_creationTime"];
          const read = { table, index: name, equalities: [] }; reads.push(read);
          const q = { eq(field, expected) {
            assert.equal(field, fields[read.equalities.length], "Index equality must follow prefix field order");
            read.equalities.push([field, expected]); predicates.push(row => row[field] === expected); return q;
          } };
          configure(q); return chain;
        },
        order(next) { direction = next === "desc" ? -1 : 1; return chain; },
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
  const tenantId = "tenant-own";
  const member = add("teamMembers", { tenantId, email: "operator@driveos.test", role: "admin", name: "Operator" });
  const user = add("users", { tenantId, email: member.email, teamMemberId: member._id });
  const ctx = { userId: user._id, db, auth: { getUserIdentity: async () => ctx.userId ? { subject: `${ctx.userId}|test-session` } : null }, scheduler: {
    runAfter: async (delay, ref, args) => { scheduled.push({ delay, ref: String(ref), args: structuredClone(args) }); return "_scheduled_functions:1"; },
  } };
  return { ctx, tenantId, member, user, add, reads, scheduled, writes, rows: table => tables.get(table) ?? [] };
}

let temporaryRoot, artifact, prepared, baseline;
before(() => {
  temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-index-only-"));
  const outputDirectory = path.join(temporaryRoot, "prepared");
  const result = prepareIndexOnlyBackend({ repository, outputDirectory });
  assert.equal(result.deploymentReady, false);
  assert.equal(result.backendBaselineVerified, false);
  artifact = fs.realpathSync(result.outputDirectory);
  assert.equal(artifact, fs.realpathSync(outputDirectory));
  prepared = runtime(artifact);
  baseline = runtime(artifact, new Map([...changedBackendFiles].map(filename => [filename, baselineBytes(filename).toString("utf8")])));
});
after(() => {
  if (!temporaryRoot || !fs.existsSync(temporaryRoot)) return;
  const resolved = fs.realpathSync(temporaryRoot), intendedParent = fs.realpathSync(os.tmpdir());
  assert.equal(path.dirname(resolved), intendedParent);
  assert.ok(path.basename(resolved).startsWith("driveos-index-only-"));
  fs.rmSync(resolved, { recursive: true, force: true });
});

test("prepared release changes exactly three pinned backend files and preserves agent/security code", () => {
  const tracked = git(["ls-tree", "-r", "--name-only", pinnedBaseline, "--", "convex", "packages/shared", "package.json", "package-lock.json",
    "apps/agent/package.json", "apps/desktop/package.json", "apps/web/package.json"])
    .toString("utf8").trim().split(/\r?\n/);
  const changed = [];
  for (const filename of tracked) {
    const actual = fs.readFileSync(path.join(artifact, filename));
    if (!actual.equals(baselineBytes(filename))) changed.push(filename);
  }
  assert.deepEqual(changed.sort(), [...changedBackendFiles].sort());
  for (const filename of ["convex/files.ts", "convex/drives.ts", "convex/http.ts", "convex/access.ts"])
    assert.deepEqual(fs.readFileSync(path.join(artifact, filename)), baselineBytes(filename), filename);
  const forbidden = new Set([".env", ".env.local", ".env.production", ".convex", "node_modules", ".git"]);
  const inspect = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      assert.ok(!forbidden.has(entry.name) && !entry.name.startsWith(".env."), `Unexpected runtime/private file: ${entry.name}`);
      assert.equal(entry.isSymbolicLink(), false, `Unexpected linked runtime file: ${entry.name}`);
      if (entry.isDirectory()) inspect(path.join(directory, entry.name));
    }
  };
  inspect(artifact);
});

test("prepared schema removes only the two files indexes, preserving document fields and other tables", () => {
  assert.equal(baseline.indexes.get("files").size, 7);
  assert.deepEqual(Object.fromEntries(prepared.indexes.get("files")), {
    by_project_active: ["projectId", "deletedAt"],
    by_drive_path: ["driveId", "path"],
    by_drive_catalog_owner: ["driveId", "tenantId", "machineId"],
    by_drive_active: ["driveId", "deletedAt"],
    by_tenant_active: ["tenantId", "deletedAt"],
  });
  const expected = structuredClone(baseline.schema);
  expected.tables.find(table => table.tableName === "files").indexes = expected.tables.find(table => table.tableName === "files").indexes
    .filter(index => !["by_tenant", "by_project"].includes(index.indexDescriptor));
  assert.deepEqual(prepared.schema, expected);
  assert.deepEqual(prepared.indexes.get("cloudFiles").get("by_project"), ["projectId"]);
});

test("prepared file-list branches preserve baseline active filtering, creation order, limits and tenant guards", async () => {
  const run = async backend => {
    const f = fixture(backend), { tenantId } = f;
    const project = f.add("projects", { tenantId }), drive = f.add("drives", { tenantId });
    const otherProject = f.add("projects", { tenantId }), otherDrive = f.add("drives", { tenantId });
    const foreignProject = f.add("projects", { tenantId: "tenant-foreign" }), foreignDrive = f.add("drives", { tenantId: "tenant-foreign" });
    const shared = { tenantId, projectId: project._id, driveId: drive._id, classification: "CACHE", riskLevel: "green" };
    f.add("files", { ...shared, deletedAt: 1 });
    f.add("files", { ...shared, deletedAt: 0 });
    const first = f.add("files", shared);
    const second = f.add("files", { ...shared, projectId: otherProject._id, driveId: otherDrive._id, classification: "PROXY", riskLevel: "yellow" });
    const third = f.add("files", shared);
    f.add("files", { ...shared, tenantId: "tenant-foreign", projectId: foreignProject._id, driveId: foreignDrive._id });
    f.add("files", { ...shared, tenantId: undefined, projectId: undefined, driveId: undefined });
    const before = structuredClone(f.rows("files")), outputs = [];
    for (const [args, expected] of [[{}, [first, second, third]], [{ projectId: project._id }, [first, third]],
      [{ driveId: drive._id }, [first, third]], [{ classification: "CACHE" }, [first, third]], [{ riskLevel: "yellow" }, [second]]]) {
      const ids = (await backend.files.list.handler(f.ctx, args)).map(row => row._id);
      assert.deepEqual(ids, expected.map(row => row._id)); outputs.push(ids);
      assert.deepEqual((await backend.files.list.handler(f.ctx, { ...args, limit: 1 })).map(row => row._id), ids.slice(0, 1));
    }
    assert.deepEqual(await backend.files.list.handler(f.ctx, { projectId: foreignProject._id }), []);
    assert.deepEqual(await backend.files.list.handler(f.ctx, { driveId: foreignDrive._id }), []);
    assert.deepEqual(f.rows("files"), before); assert.deepEqual(f.writes, []);
    return outputs;
  };
  assert.deepEqual(await run(prepared), await run(baseline));
});

test("prepared analysis existence retains deleted-only catalogs and actual authorization checks", async () => {
  for (const catalog of ["active", "deleted", "deleted-zero", "empty", "foreign", "missing-tenant"]) {
    const outcomes = [];
    for (const backend of [baseline, prepared]) {
      const f = fixture(backend);
      if (catalog !== "empty") f.add("files", {
        tenantId: catalog === "foreign" ? "tenant-foreign" : catalog === "missing-tenant" ? undefined : f.tenantId,
        ...(catalog === "deleted" ? { deletedAt: 123 } : catalog === "deleted-zero" ? { deletedAt: 0 } : {}),
      });
      const before = structuredClone(f.rows("files"));
      const result = await backend.scans.requestAnalysis.handler(f.ctx, {});
      assert.equal(result.scheduled, catalog === "active" || catalog === "deleted" || catalog === "deleted-zero", catalog);
      assert.equal(f.scheduled.length, result.scheduled ? 1 : 0);
      assert.deepEqual(f.rows("files"), before);
      const read = f.reads.find(entry => entry.table === "files");
      assert.deepEqual(read.equalities, [["tenantId", f.tenantId]]);
      assert.equal(read.index, backend === prepared ? "by_tenant_active" : "by_tenant");
      outcomes.push(result);
    }
    assert.deepEqual(outcomes[0], outcomes[1]);
  }
  const f = fixture(prepared); f.add("files", { tenantId: f.tenantId });
  f.member.role = "viewer";
  assert.equal((await prepared.files.list.handler(f.ctx, {})).length, 1);
  await assert.rejects(prepared.scans.requestAnalysis.handler(f.ctx, {}), /requires one of/);
  delete f.user.tenantId;
  assert.equal((await prepared.files.list.handler(f.ctx, {})).length, 1, "Authoritative legacy membership still works");
  f.user.tenantId = "tenant-foreign";
  await assert.rejects(prepared.files.list.handler(f.ctx, {}), /not linked/);
  f.ctx.userId = null;
  await assert.rejects(prepared.files.list.handler(f.ctx, {}), /not linked/);
  await assert.rejects(prepared.scans.requestAnalysis.handler(f.ctx, {}), /not linked/);
  assert.equal(f.scheduled.length, 0);
});

test("prepared analysis pagination returns the same active tenant files across page boundaries", async () => {
  const run = async backend => {
    const f = fixture(backend);
    const first = f.add("files", { tenantId: f.tenantId, path: "/first.mov", sizeBytes: 10 });
    f.add("files", { tenantId: f.tenantId, deletedAt: 1, path: "/removed.mov" });
    f.add("files", { tenantId: "tenant-foreign", path: "/foreign.mov" });
    const second = f.add("files", { tenantId: f.tenantId, path: "/second.mov", sizeBytes: 20 });
    const one = await backend.files.pageForAnalysis.handler(f.ctx, { tenantId: f.tenantId, cursor: null, numItems: 1 });
    const two = await backend.files.pageForAnalysis.handler(f.ctx, { tenantId: f.tenantId, cursor: one.continueCursor, numItems: 1 });
    assert.equal(one.isDone, false); assert.equal(two.isDone, true);
    assert.deepEqual([one.files[0]._id, two.files[0]._id], [first._id, second._id]);
    assert.deepEqual(f.writes, []);
    return [one, two];
  };
  assert.deepEqual(await run(prepared), await run(baseline));
});

test("prepared legacy backfill covers active and deleted rows in bounded batches without changing other fields", async () => {
  const run = async backend => {
    const f = fixture(backend);
    const legacy = [f.add("files", { path: "/active-a.mov", observationRevision: 7 }),
      f.add("files", { path: "/deleted-a.mov", deletedAt: 300, fullHash: "old-hash" }),
      f.add("files", { path: "/deleted-b.mov", deletedAt: 100 }),
      f.add("files", { path: "/active-b.mov" }), f.add("files", { path: "/deleted-c.mov", deletedAt: 200 })];
    const assigned = f.add("files", { tenantId: "tenant-existing", path: "/assigned.mov" });
    const before = structuredClone(f.rows("files")), results = [];
    for (let page = 0; page < 3; page++) results.push(await backend.tenants.backfillTablePage.handler(f.ctx, {
      table: "files", tenantId: f.tenantId, batch: 2,
    }));
    assert.deepEqual(results, [{ patched: 2, done: false }, { patched: 2, done: false }, { patched: 1, done: true }]);
    for (const original of before) assert.deepEqual(f.rows("files").find(row => row._id === original._id),
      original._id === assigned._id ? original : { ...original, tenantId: f.tenantId });
    assert.equal(f.writes.length, legacy.length);
    assert.ok(f.writes.every(write => write.action === "patch" && Object.keys(write.patch).join() === "tenantId"));
    assert.ok(f.reads.every(read => read.index === (backend === prepared ? "by_tenant_active" : "by_tenant")));
    assert.ok(f.reads.every(read => read.equalities.length === 1 && read.equalities[0][0] === "tenantId" && read.equalities[0][1] === undefined));
    return { results, rows: f.rows("files") };
  };
  // Batches may visit tombstones in composite-index order; the bounded final
  // set, existing assignments, IDs and all non-tenant fields stay identical.
  assert.deepEqual(await run(prepared), await run(baseline));
});

test("prepared non-files backfill continues using each unchanged tenant index", async () => {
  for (const [table, declared] of prepared.indexes) {
    if (!declared.has("by_tenant")) continue;
    const f = fixture(prepared), legacy = f.add(table, {}), assigned = f.add(table, { tenantId: "tenant-existing" });
    const before = structuredClone(assigned);
    assert.deepEqual(await prepared.tenants.backfillTablePage.handler(f.ctx, { table, tenantId: f.tenantId, batch: 2 }), { patched: 1, done: true });
    assert.equal(legacy.tenantId, f.tenantId); assert.deepEqual(assigned, before);
    assert.deepEqual(f.reads, [{ table, index: "by_tenant", equalities: [["tenantId", undefined]] }]);
  }
});

test("preparation rejects an existing output directory without modifying its files", () => {
  const existing = path.join(temporaryRoot, "existing-output");
  fs.mkdirSync(existing);
  const marker = path.join(existing, "keep.txt");
  fs.writeFileSync(marker, "Keep this existing directory intact.\n");
  assert.throws(() => prepareIndexOnlyBackend({ repository, outputDirectory: existing }), /exist|fresh/i);
  assert.equal(fs.readFileSync(marker, "utf8"), "Keep this existing directory intact.\n");
  assert.deepEqual(fs.readdirSync(existing), ["keep.txt"]);
});

test("the preparation CLI rejects deployment flags before creating an artifact", () => {
  const output = path.join(temporaryRoot, "rejected-deploy");
  const result = spawnSync(process.execPath, [path.join(repository, "scripts/prepare-index-only-backend.mjs"),
    "--output", output, "--deploy"], { cwd: repository, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Usage|argument|prepare/i);
  assert.equal(fs.existsSync(output), false);
});

function assertCliCandidate(checkout, outputDirectory) {
  const result = spawnSync(process.execPath, [path.join(checkout, "scripts/prepare-index-only-backend.mjs"),
    "--output", outputDirectory], { cwd: temporaryRoot, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const reported = JSON.parse(result.stdout);
  assert.equal(reported.outputDirectory, path.resolve(outputDirectory));
  assert.equal(reported.baseCommit, pinnedBaseline);
  assert.equal(reported.deploymentReady, false);
  assert.equal(reported.backendBaselineVerified, false);
  assert.deepEqual(reported.changedFiles, [...changedBackendFiles].sort());
  const release = JSON.parse(fs.readFileSync(path.join(outputDirectory, "index-only-release.json"), "utf8"));
  const expected = JSON.parse(fs.readFileSync(path.join(artifact, "index-only-release.json"), "utf8"));
  assert.deepEqual(release, expected);
  for (const source of release.sources)
    assert.deepEqual(fs.readFileSync(path.join(outputDirectory, source.path)), fs.readFileSync(path.join(artifact, source.path)), source.path);
  assert.equal(runtime(outputDirectory).indexes.get("files").size, 5);
}

test("the direct preparation CLI creates the verified five-index release", () => {
  assertCliCandidate(repository, path.join(temporaryRoot, "cli-direct"));
});

test("the preparation CLI works through a junction or directory symlink", () => {
  const checkout = path.join(temporaryRoot, "checkout-alias");
  fs.symlinkSync(repository, checkout, process.platform === "win32" ? "junction" : "dir");
  assertCliCandidate(checkout, path.join(temporaryRoot, "cli-aliased"));
});

test("importing the preparer preserves API usage without invoking its CLI", () => {
  const entry = path.join(temporaryRoot, "import-preparer.mjs"), output = path.join(temporaryRoot, "import-output");
  const moduleUrl = pathToFileURL(path.join(repository, "scripts/prepare-index-only-backend.mjs")).href;
  fs.writeFileSync(entry, `import { prepareIndexOnlyBackend } from ${JSON.stringify(moduleUrl)};\n` +
    'if (typeof prepareIndexOnlyBackend !== "function") throw new Error("Missing preparation API");\nconsole.log("API import succeeded");\n');
  const result = spawnSync(process.execPath, [entry, "--output", output], { cwd: temporaryRoot, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "API import succeeded");
  assert.equal(fs.existsSync(output), false);
});

test("preparing beneath another Git checkout does not patch that parent checkout", () => {
  const parent = path.join(temporaryRoot, "another-checkout");
  fs.mkdirSync(parent);
  execFileSync("git", ["init", "--quiet", parent], { cwd: temporaryRoot });
  const originals = new Map([...changedBackendFiles].map(filename => [filename, baselineBytes(filename)]));
  for (const [filename, bytes] of originals) {
    const target = path.join(parent, filename);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, bytes);
  }
  const privateMarker = path.join(parent, ".env.local");
  fs.writeFileSync(privateMarker, "PARENT_PRIVATE_FIXTURE=must-not-be-copied\n");
  const outputParent = path.join(parent, "artifacts"); fs.mkdirSync(outputParent);
  const outputDirectory = path.join(outputParent, "prepared");
  const result = prepareIndexOnlyBackend({ repository, outputDirectory });
  assert.equal(result.deploymentReady, false);
  for (const [filename, bytes] of originals) assert.deepEqual(fs.readFileSync(path.join(parent, filename)), bytes, filename);
  assert.equal(fs.readFileSync(privateMarker, "utf8"), "PARENT_PRIVATE_FIXTURE=must-not-be-copied\n");
  assert.equal(fs.existsSync(path.join(outputDirectory, ".env.local")), false);
  assert.equal(runtime(outputDirectory).indexes.get("files").size, 5);
});
