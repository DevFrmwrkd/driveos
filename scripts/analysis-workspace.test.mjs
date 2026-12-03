import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { getConvexSize } from "convex/values";

const repository = process.env.DRIVEOS_TEST_BACKEND_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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

test("catalog limits fail before publication and preserve previous results", async () => {
  const f = fixture(65);
  const old = f.add("duplicateClusters", { tenantId: f.tenantId, hashKey: "old", type: "exact", status: "open", fileIds: [], fileCount: 2 });
  let work = await f.start({ maxFiles: 64 });
  await assert.rejects(async () => { while (work.phase === "collect") work = await f.step("collectDuplicatePage", work); }, /explicit analysis limit of 64/);
  assert.deepEqual(f.table("duplicateClusters"), [old]);
  assert.equal(f.rows.get(f.state._id).resultBuildRunId, undefined);
  assert.equal(f.table("files").length, 65);
});

async function publishAll(f, extra) {
  let work = await f.start(extra);
  for (const [phase, name] of [["collect", "collectDuplicatePage"], ["publish", "publishDuplicatePage"], ["prune", "pruneDuplicatePage"]])
    while (work.phase === phase) work = await f.step(name, work);
  assert.equal(work.phase, "done");
  return work;
}
const copy = (f, patch) => f.add("files", { tenantId: f.tenantId, name: "copy", path: "/qa/copy", sizeBytes: 10, modifiedAtFile: 1,
  source: "local", storageTier: "hot", riskLevel: "green", isRaw: false, isFinal: false, ...patch });

test("empty files and malformed hashes stay ungrouped without failing the real duplicates", async () => {
  // QA reproduction: 1,025 empty files share the empty-content hash next to one 50 GB pair.
  const f = fixture();
  for (let index = 0; index < 1025; index++) copy(f, { name: `empty-${index}`, path: `/qa/empty/${index}`, sizeBytes: 0, quickHash: "d41d8cd98f00b204e9800998ecf8427e", fullHash: "d41d8cd98f00b204e9800998ecf8427e" });
  const pair = [copy(f, { path: "/qa/a/master.mov", sizeBytes: 50 * 1024 ** 3, fullHash: "master" }), copy(f, { path: "/qa/b/master.mov", sizeBytes: 50 * 1024 ** 3, fullHash: "master" })];
  for (const path of ["/qa/bad/1", "/qa/bad/2"]) copy(f, { path, fullHash: "x".repeat(513) });
  const old = f.add("duplicateClusters", { tenantId: f.tenantId, hashKey: "d41d8cd98f00b204e9800998ecf8427e", type: "exact", status: "open", fileIds: [], fileCount: 1025 });
  const work = await publishAll(f);
  const clusters = f.table("duplicateClusters");
  assert.deepEqual(clusters.map(cluster => cluster.hashKey), ["master"], "The previous empty-file group is pruned");
  assert.ok(!clusters.some(cluster => cluster._id === old._id));
  assert.deepEqual([...clusters[0].fileIds].sort(), pair.map(file => file._id).sort());
  assert.equal(clusters[0].wastedBytes, 50 * 1024 ** 3);
  assert.equal(f.state.resultBuildRunId, undefined);
  assert.equal(f.state.duplicateResultGeneration, work.generation);
});

test("an oversized group lists its most trusted copies and keeps the recommended keep copy", async () => {
  const f = fixture(), copies = [];
  // The cold-archive copy arrives early and must survive every later replacement.
  for (let index = 0; index < 600; index++) copies.push(copy(f, { path: `/qa/same/${index}`, modifiedAtFile: index + 1, fullHash: "same",
    ...(index === 5 ? { storageTier: "cold" } : {}) }));
  await publishAll(f);
  const [cluster] = f.table("duplicateClusters");
  assert.equal(cluster.fileIds.length, duplicates.MAX_DUPLICATE_MEMBERS);
  assert.equal(cluster.fileCount, cluster.fileIds.length, "Cleanup keeps counts in step with the listed copies");
  assert.equal(cluster.recommendedKeepFileId, copies[5]._id);
  const expected = [copies[5], ...copies.slice(600 - (duplicates.MAX_DUPLICATE_MEMBERS - 1))].map(file => file._id);
  assert.deepEqual([...cluster.fileIds].sort(), expected.sort());
  assert.equal(cluster.totalBytes, 10 * cluster.fileCount);
  assert.equal(cluster.wastedBytes, 10 * (cluster.fileCount - 1));
  assert.match(cluster.explanation, new RegExp(`lists the ${duplicates.MAX_DUPLICATE_MEMBERS} most trusted copies; ${600 - duplicates.MAX_DUPLICATE_MEMBERS} more`));
});

test("a page touching 64 full duplicate groups stays inside the page write budget", () => {
  // Real Convex IDs are 32 characters; the hash is at its accepted maximum.
  const member = { id: "k".repeat(32), score: 180.123456789, projectId: "p".repeat(32) };
  const aggregate = { type: "exact", hash: "h".repeat(512), count: 1_000_000, members: Array.from({ length: duplicates.MAX_DUPLICATE_MEMBERS }, () => member) };
  assert.ok(64 * getConvexSize(aggregate) <= duplicates.DUPLICATE_PAGE_WRITE_BYTES, `${64 * getConvexSize(aggregate)} bytes`);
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
