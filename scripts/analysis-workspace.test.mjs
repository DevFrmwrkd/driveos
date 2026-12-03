import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url);
const modules = new Map();
const internal = new Proxy({}, { get: (_target, table) => new Proxy({}, { get: (_object, name) => `${String(table)}:${String(name)}` }) });
function load(filename) {
  filename = path.resolve(filename);
  if (modules.has(filename)) return modules.get(filename);
  const exports = {};
  modules.set(filename, exports);
  const source = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const require = name => {
    if (name === "./_generated/server") return Object.fromEntries(["query", "mutation", "internalQuery", "internalMutation", "internalAction"].map(name => [name, value => value]));
    if (name === "./_generated/api") return { internal };
    if (name === "./access") return { requireMember: async ctx => ({ tenantId: ctx.tenantId }), inTenant: (doc, tenant) => doc?.tenantId === tenant ? doc : null };
    if (name === "./jobUtils") return { protectedFile: () => false };
    return name.startsWith(".") ? load(path.resolve(path.dirname(filename), `${name}.ts`)) : nodeRequire(name);
  };
  new Function("require", "exports", source)(require, exports);
  return exports;
}
const workspace = load(path.join(repository, "convex/analysisWorkspace.ts"));
const duplicates = load(path.join(repository, "convex/duplicates.ts"));

function fixture(fileCount = 0, owned = false) {
  const tenantId = "qa-tenant";
  const rows = new Map(), next = new Map(), reads = [], scheduled = [], writes = [];
  const state = { _id: "analysisState:000000001", tenantId, catalogGeneration: 4, analyzedGeneration: 4,
    dirtyCount: 0, scheduled: owned, lastRunAt: 0,
    ...(owned ? { analysisRunId: 7, analysisFunctionId: "_scheduled_functions:owner" } : {}) };
  rows.set(state._id, state);
  if (owned) rows.set("_scheduled_functions:owner", { _id: "_scheduled_functions:owner", state: { kind: "inProgress" } });
  function add(table, value) {
    const id = `${table}:${String((next.get(table) ?? 0) + 1).padStart(9, "0")}`;
    next.set(table, (next.get(table) ?? 0) + 1);
    const row = { ...structuredClone(value), _id: id }; rows.set(id, row); return row;
  }
  for (let index = 0; index < fileCount; index++) add("files", { tenantId, name: `qa-${index}`, path: `/qa/${index}`,
    sizeBytes: 10, modifiedAtFile: index, source: "local", storageTier: "hot", riskLevel: "green", fullHash: "same", isRaw: false, isFinal: false });
  const db = {
    normalizeId: (table, id) => typeof id === "string" && id.startsWith(`${table}:`) ? id : null,
    get: async id => structuredClone(rows.get(id) ?? null),
    system: { get: async id => structuredClone(rows.get(id) ?? null) },
    insert: async (table, value) => { const row = add(table, value); writes.push(["insert", table]); return row._id; },
    patch: async (id, patch) => { Object.assign(rows.get(id), structuredClone(patch)); writes.push(["patch", id.split(":")[0]]); },
    delete: async id => { rows.delete(id); writes.push(["delete", id.split(":")[0]]); },
    query(table) {
      const filters = [];
      const chain = {
        withIndex(name, configure) { const index = { eq(field, value) { filters.push(row => row[field] === value); return index; } }; configure(index); reads.push({ table, index: name }); return chain; },
        async take(count) { return structuredClone([...rows.values()].filter(row => row._id.startsWith(`${table}:`) && filters.every(filter => filter(row))).sort((a, b) => a._id.localeCompare(b._id)).slice(0, count)); },
        async first() { return (await chain.take(1))[0] ?? null; },
        async paginate(options) {
          reads.push({ table, options });
          // Stable identity cursor: deleting already processed rows must not skip later rows.
          const found = (await chain.take(Infinity)).filter(row => !options.cursor || row._id > options.cursor);
          const page = found.slice(0, options.numItems);
          return { page, isDone: found.length <= page.length, continueCursor: page.at(-1)?._id ?? options.cursor ?? "" };
        },
      };
      return chain;
    },
  };
  const ctx = { tenantId, db, scheduler: { runAfter: async (...args) => { scheduled.push(args); return `_scheduled_functions:${scheduled.length}`; } } };
  const handlers = { analysisWorkspace: workspace, duplicates };
  ctx.runMutation = async (reference, args) => {
    const [table, name] = reference.split(":"), before = structuredClone([...rows]);
    try { return await handlers[table][name].handler(ctx, args); }
    catch (error) { rows.clear(); for (const entry of before) rows.set(...entry); throw error; }
  };
  const start = extra => ctx.runMutation("analysisWorkspace:startWorkspace", { tenantId, purpose: "duplicates", ...(owned ? { analysisRunId: 7, generation: 4 } : {}), ...extra });
  const step = (name, work) => ctx.runMutation(`duplicates:${name}`, { workspaceId: work._id, sequence: work.sequence });
  return { tenantId, ctx, rows, add, state, reads, writes, scheduled, start, step,
    table: name => [...rows.values()].filter(row => row._id.startsWith(`${name}:`)) };
}

test("bounded duplicate collection checkpoints compact members without changing published results", async () => {
  const f = fixture(130);
  const previous = f.add("duplicateClusters", { tenantId: f.tenantId, hashKey: "old", type: "exact", status: "open", fileIds: [], fileCount: 2 });
  let work = await f.start();
  work = await f.step("collectDuplicatePage", work);
  assert.equal(work.filesRead, 64);
  assert.equal(work.sequence, 1);
  assert.deepEqual(await f.step("collectDuplicatePage", { ...work, sequence: 0 }), work, "Replayed sequence does not append members twice");
  assert.deepEqual(f.table("duplicateClusters"), [previous]);
  assert.equal(f.state.resultBuildRunId, undefined);
  const members = f.table("analysisEntries")[0].value.members;
  assert.equal(members.length, 64);
  assert.deepEqual(Object.keys(members[0]).sort(), ["id", "score"]);
  while (work.phase === "collect") work = await f.step("collectDuplicatePage", work);
  assert.equal(work.filesRead, 130);
  assert.ok(f.reads.filter(read => read.table === "files" && read.options).every(read => read.options.numItems <= 64 && read.options.maximumBytesRead <= 256 * 1024));
  while (work.phase === "publish") work = await f.step("publishDuplicatePage", work);
  assert.equal(f.state.resultBuildRunId, work._id, "An unchanged generation is hidden during publication");
  while (work.phase === "prune") work = await f.step("pruneDuplicatePage", work);
  assert.equal(f.state.resultBuildRunId, undefined);
  const cluster = f.table("duplicateClusters")[0];
  assert.equal(cluster.fileCount, 130);
  assert.equal(cluster.recommendedKeepFileId, f.table("files").at(-1)._id, "A late higher-trust copy remains eligible to keep");
  assert.equal(cluster.wastedBytes, 1290);
});

test("oversized groups and catalog limits fail before publication and preserve previous results", async () => {
  for (const [files, maximum, error] of [[1025, 2000, /1024-member/], [65, 64, /explicit analysis limit of 64/]]) {
    const f = fixture(files);
    const old = f.add("duplicateClusters", { tenantId: f.tenantId, hashKey: "old", type: "exact", status: "open", fileIds: [], fileCount: 2 });
    let work = await f.start({ maxFiles: maximum });
    await assert.rejects(async () => { while (work.phase === "collect") work = await f.step("collectDuplicatePage", work); }, error);
    assert.deepEqual(f.table("duplicateClusters"), [old]);
    assert.equal(f.rows.get(f.state._id).resultBuildRunId, undefined);
    assert.equal(f.table("files").length, files);
  }
});

test("owned steps reject canceled, failed, completed, missing and replaced scheduled parents", async () => {
  for (const kind of ["canceled", "failed", "success", "missing", "replaced"]) {
    const f = fixture(2, true), work = await f.start();
    if (kind === "missing") f.rows.delete("_scheduled_functions:owner");
    else if (kind === "replaced") f.state.analysisFunctionId = "_scheduled_functions:new-owner";
    else f.rows.get("_scheduled_functions:owner").state.kind = kind;
    await assert.rejects(f.step("collectDuplicatePage", work), /superseded or canceled/);
    assert.equal(f.table("analysisEntries").length, 0);
  }
});

test("catalog change or superseded run rejects every publication phase", async () => {
  for (const phase of ["publish", "prune"]) {
    const f = fixture(2, true);
    let work = await f.start();
    work = await f.step("collectDuplicatePage", work);
    if (phase === "prune") work = await f.step("publishDuplicatePage", work);
    const before = structuredClone(f.table("duplicateClusters"));
    f.state.catalogGeneration++;
    await assert.rejects(f.step(phase === "publish" ? "publishDuplicatePage" : "pruneDuplicatePage", work), /catalog changed/);
    assert.deepEqual(f.table("duplicateClusters"), before);
  }
});

test("exact and likely hash collisions remain separate and ambiguous legacy buckets fail closed", async () => {
  const f = fixture(4);
  for (const row of f.table("files").slice(2)) { delete row.fullHash; row.quickHash = "same"; }
  await duplicates.runDuplicateDetection.handler(f.ctx, { tenantId: f.tenantId });
  assert.deepEqual(f.table("duplicateClusters").map(row => row.type).sort(), ["exact", "likely"]);
  assert.ok(f.table("duplicateClusters").every(row => row.fileCount === 2));
  const cluster = f.table("duplicateClusters")[0];
  f.add("duplicateClusters", { ...cluster, _id: undefined });
  await assert.rejects(duplicates.upsertClusters.handler(f.ctx, { tenantId: f.tenantId, timestamp: 1, clusters: [cluster] }), /Ambiguous/);
});

test("cleanup is bounded, marks scratch inactive first and never deletes catalog or published rows", async () => {
  const f = fixture(130);
  for (const [index, row] of f.table("files").entries()) row.fullHash = `hash-${index}`;
  let work = await f.start();
  while (work.phase === "collect") work = await f.step("collectDuplicatePage", work);
  const before = structuredClone(f.table("files"));
  const cleanup = () => workspace.discardWorkspace.handler(f.ctx, { workspaceId: work._id });
  assert.equal((await cleanup()).done, false);
  assert.equal(f.rows.get(work._id).status, "discarding");
  await assert.rejects(f.step("publishDuplicatePage", work), /no longer active/);
  while (!(await cleanup()).done) {}
  assert.deepEqual(f.table("files"), before);
  assert.equal(f.table("analysisEntries").length, 0);
  assert.equal(f.table("analysisWorkspaces").length, 0);
  assert.ok(f.reads.filter(read => read.table === "analysisEntries" && read.options).every(read => read.options.numItems <= 64 && read.options.maximumBytesRead <= 256 * 1024));
});

test("staging bytes count replacements and reject overflow before writing", async () => {
  const f = fixture(), work = await f.start();
  await workspace.putEntry(f.ctx, work, "control", "one", { value: "small" });
  const oldBytes = work.stageBytes;
  await workspace.putEntry(f.ctx, work, "control", "one", { value: "longer text" });
  assert.equal(work.entryCount, 1);
  assert.ok(work.stageBytes > oldBytes);
  work.stageBytes = workspace.MAX_ANALYSIS_STAGE_BYTES;
  await assert.rejects(workspace.putEntry(f.ctx, work, "control", "two", { value: "small" }), /staging budget/);
  assert.equal(f.table("analysisEntries").length, 1);
  assert.ok(workspace.MAX_ANALYSIS_ENTRIES >= 250000);
});

test("standalone result builders cannot release each other's publication fence", async () => {
  const f = fixture(2);
  let work = await f.start();
  work = await f.step("collectDuplicatePage", work);
  work = await f.step("publishDuplicatePage", work);
  assert.equal(f.rows.get(f.state._id).resultBuildRunId, work._id);
  const startRecommendations = () => f.ctx.runMutation("analysisWorkspace:startWorkspace", { tenantId: f.tenantId, purpose: "recommendations" });
  await assert.rejects(startRecommendations(), /Another standalone analysis workspace/);
  await assert.rejects(f.start(), /Another standalone analysis workspace/);
  assert.equal(f.table("analysisWorkspaces").length, 1);
  assert.equal(f.rows.get(f.state._id).resultBuildRunId, work._id);
  while (work.phase === "prune") work = await f.step("pruneDuplicatePage", work);
  await workspace.discardWorkspace.handler(f.ctx, { workspaceId: work._id });
  const next = await startRecommendations();
  assert.equal(next.purpose, "recommendations");
  assert.equal(f.rows.get(f.state._id).resultBuildRunId, undefined);
});

test("an all-unique catalog finishes duplicate publication with one empty candidate page", async () => {
  const f = fixture(257);
  for (const [index, row] of f.table("files").entries()) row.fullHash = `unique-${index}`;
  let work = await f.start();
  while (work.phase === "collect") work = await f.step("collectDuplicatePage", work);
  assert.equal(f.table("analysisEntries").filter(entry => entry.kind === "duplicate").length, 257);
  assert.equal(f.table("analysisEntries").filter(entry => entry.kind === "duplicate-candidate").length, 0);
  work = await f.step("publishDuplicatePage", work);
  assert.equal(work.phase, "prune");
  assert.equal(work.resultCount, 0);
  const publicationReads = f.reads.filter(read => read.table === "analysisEntries" && read.options);
  assert.equal(publicationReads.length, 1);
  assert.equal(publicationReads[0].options.numItems, 4);
  assert.equal(f.table("duplicateClusters").length, 0);
});

test("standalone publication cannot release a failed full-analysis fence", async () => {
  for (const owned of [false, true]) {
    const f = fixture(2, owned);
    f.state.resultBuildRunId = "analysisWorkspaces:failed-full-build";
    const old = f.add("duplicateClusters", { tenantId: f.tenantId, hashKey: "old", type: "exact", status: "open", fileIds: [], fileCount: 2 });
    let work = await f.start();
    work = await f.step("collectDuplicatePage", work);
    if (owned) {
      work = await f.step("publishDuplicatePage", work);
      assert.equal(f.rows.get(f.state._id).resultBuildRunId, work._id, "The owning full analysis may repair both result types");
    } else {
      await assert.rejects(f.step("publishDuplicatePage", work), /require a full analysis/);
      assert.equal(f.rows.get(f.state._id).resultBuildRunId, "analysisWorkspaces:failed-full-build");
      assert.deepEqual(f.table("duplicateClusters"), [old]);
    }
  }
});
