import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { getConvexSize } from "convex/values";

// Run actual recommendation/workspace handlers and protection rules. The fake
// database enforces bounded pagination, index ordering and mutation rollback.
const repository = process.env.DRIVEOS_TEST_BACKEND_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url), modules = new Map();
const internal = new Proxy({}, { get: (_, module) => new Proxy({}, { get: (_, name) => `${String(module)}:${String(name)}` }) });
function load(filename) {
  filename = path.resolve(filename);
  if (modules.has(filename)) return modules.get(filename);
  const exports = {}; modules.set(filename, exports);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const require = name => {
    if (name.endsWith("/_generated/server")) return Object.fromEntries(["mutation", "query", "internalMutation", "internalQuery", "internalAction"].map(kind => [kind, value => value]));
    if (name.endsWith("/_generated/api")) return { internal };
    if (name === "./access") return { requireMember: async ctx => ({ tenantId: ctx.tenantId }),
      inTenant: (row, tenantId) => row?.tenantId === tenantId ? row : null };
    if (name.startsWith(".")) return load(path.resolve(path.dirname(filename), `${name}.ts`));
    return nodeRequire(name);
  };
  new Function("require", "exports", code)(require, exports);
  return exports;
}
const handlers = { recommendations: load(path.join(repository, "convex/recommendations.ts")),
  analysisWorkspace: load(path.join(repository, "convex/analysisWorkspace.ts")) };
const hash = "b".repeat(64);
const indexFields = {
  by_tenant: ["tenantId", "_creationTime"], by_tenant_active: ["tenantId", "deletedAt", "_creationTime"],
  by_tenant_status: ["tenantId", "status", "_creationTime"],
  by_tenant_status_wasted: ["tenantId", "status", "wastedBytes", "_creationTime"],
  by_workspace_kind_key: ["workspaceId", "kind", "key", "_creationTime"],
  by_tenant_purpose_status: ["tenantId", "purpose", "status", "_creationTime"],
};

function fixture() {
  let tables = new Map(), sequence = 0, currentMutation = "";
  const jobs = new Map(), scheduled = [], mutationArgs = [], pages = [], maximumEntries = [], transactionReads = [];
  const getRows = table => tables.get(table) ?? [];
  const row = id => getRows(id.split(":")[0]).find(row => row._id === id);
  const add = (table, values) => {
    const document = { ...structuredClone(values), _id: `${table}:${++sequence}`, _creationTime: sequence };
    if (!tables.has(table)) tables.set(table, []);
    tables.get(table).push(document); return document;
  };
  let filePointReads = 0, maxDuplicateFilePointReads = 0, projectPointReads = 0, readBytes = 0;
  const chargeRead = documents => {
    if (!currentMutation) return;
    for (const document of documents) if (document) readBytes += getConvexSize(document);
    assert.ok(readBytes <= 16 * 1024 * 1024, `Transaction read limit exceeded in ${currentMutation}: ${readBytes} bytes`);
  };
  const db = {
    normalizeId: (table, id) => typeof id === "string" && id.startsWith(`${table}:`) ? id : null,
    get: async id => {
      if (id.startsWith("files:")) filePointReads++;
      if (id.startsWith("projects:")) projectPointReads++;
      const document = row(id) ?? null; chargeRead([document]); return structuredClone(document);
    },
    insert: async (table, value) => { if (table === "analysisEntries") maximumEntries.push(getConvexSize(value)); return add(table, value)._id; },
    patch: async (id, patch) => {
      const document = row(id); assert.ok(document, `Missing fixture row ${id}`);
      for (const [key, value] of Object.entries(patch)) { if (value === undefined) delete document[key]; else document[key] = structuredClone(value); }
      if (id.startsWith("analysisEntries:")) maximumEntries.push(getConvexSize(document));
    },
    delete: async id => { const table = id.split(":")[0]; tables.set(table, getRows(table).filter(entry => entry._id !== id)); },
    system: { get: async id => structuredClone(jobs.get(id) ?? null) },
    query(table) {
      const filters = []; let fields = ["_creationTime"], descending = false;
      const sorted = () => [...getRows(table)].filter(row => filters.every(filter => filter(row))).sort((a, b) => {
        for (const key of fields) {
          const x = a[key], y = b[key];
          if (x === y) continue;
          const order = x === undefined ? -1 : y === undefined ? 1 : x < y ? -1 : 1;
          return descending ? -order : order;
        }
        return 0;
      });
      const chain = {
        withIndex(name, configure) {
          fields = indexFields[name] ?? fields;
          const index = {};
          for (const op of ["eq", "lt", "lte", "gt", "gte"]) index[op] = (field, expected) => {
            filters.push(row => op === "eq" ? row[field] === expected : op === "lt" ? row[field] < expected
              : op === "lte" ? row[field] <= expected : op === "gt" ? row[field] > expected : row[field] >= expected);
            return index;
          };
          if (configure) configure(index); return chain;
        },
        order: direction => { descending = direction === "desc"; return chain; },
        take: async count => { const result = sorted().slice(0, count); chargeRead(result); return structuredClone(result); },
        first: async () => (await chain.take(1))[0] ?? null,
        collect: async () => {
          assert.ok(!["files", "projects", "duplicateClusters"].includes(table), `Unbounded collection of ${table}`);
          return chain.take(Infinity);
        },
        paginate: async options => {
          assert.ok(Number.isInteger(options.numItems) && options.numItems > 0 && options.numItems <= 64);
          assert.ok(options.maximumBytesRead > 0 && options.maximumBytesRead <= 256 * 1024);
          const rows = sorted(), offset = Number(options.cursor ?? 0), result = [];
          let bytes = 0;
          for (const document of rows.slice(offset, offset + options.numItems)) {
            if (result.length && bytes + getConvexSize(document) > options.maximumBytesRead) break;
            result.push(document); bytes += getConvexSize(document);
          }
          pages.push({ table, count: result.length, bytes, maximumRowsRead: options.maximumRowsRead });
          chargeRead(result);
          return { page: structuredClone(result), isDone: offset + result.length >= rows.length, continueCursor: String(offset + result.length) };
        },
      };
      return chain;
    },
  };
  const ctx = { tenantId: "tenant-a", db, scheduler: { runAfter: async (delay, reference, args) => {
    const id = `_scheduled_functions:${scheduled.length + 1}`;
    scheduled.push({ id, delay, reference, args }); jobs.set(id, { state: { kind: "pending" } }); return id;
  } } };
  const dispatch = async (reference, args) => {
    const [module, name] = reference.split(":");
    assert.ok(handlers[module]?.[name], `Unknown actual handler ${reference}`);
    return handlers[module][name].handler(ctx, args);
  };
  ctx.runMutation = async (reference, args) => {
    mutationArgs.push({ reference, bytes: getConvexSize(args), keys: Object.keys(args) });
    const before = structuredClone(tables), previousMutation = currentMutation;
    currentMutation = reference; filePointReads = 0; projectPointReads = 0; readBytes = 0;
    try { return await dispatch(reference, args); }
    catch (error) { tables = before; throw error; }
    finally {
      transactionReads.push({ reference, bytes: readBytes, projectPointReads });
      if (reference === "recommendations:collectDuplicateRecommendationPage") maxDuplicateFilePointReads = Math.max(maxDuplicateFilePointReads, filePointReads);
      currentMutation = previousMutation;
    }
  };
  ctx.runQuery = async () => { throw new Error("The analysis action must not transfer catalog arrays."); };
  const state = add("analysisState", { tenantId: ctx.tenantId, catalogGeneration: 1, analyzedGeneration: 1,
    dirtyCount: 0, scheduled: false, lastRunAt: 0 });
  const file = (patch = {}) => add("files", { tenantId: ctx.tenantId, path: `/synthetic/other/file-${sequence}.mp4`, name: `file-${sequence}.mp4`,
    source: "local", sizeBytes: 10, classification: "OTHER", isRaw: false, isFinal: false, isProjectFile: false,
    riskLevel: "green", storageTier: "hot", modifiedAtFile: 100, ...patch });
  const project = (patch = {}) => add("projects", { tenantId: ctx.tenantId, name: `QA ${sequence}`, status: "active", tier: "warm", storageHealthScore: 50,
    cleanupRules: { cacheDelete: true, proxyDelete: true, rawKeep: true, finalKeep: true, licenseKeep: true }, ...patch });
  const old = () => add("recommendations", { tenantId: ctx.tenantId, type: "existing", status: "open", title: "Previous successful output",
    affectedFileIds: [], affectedBytes: 123, createdAt: 1, updatedAt: 1, riskLevel: "green", confidence: 1, explanation: "Keep on failure." });
  const generate = args => handlers.recommendations.generateRecommendations.handler(ctx, { tenantId: ctx.tenantId, ...args });
  const start = async () => {
    const work = await ctx.runMutation("analysisWorkspace:startWorkspace", { tenantId: ctx.tenantId, purpose: "recommendations" });
    const status = await ctx.runMutation("recommendations:initRecommendationWorkspace", { workspaceId: work._id, sequence: work.sequence });
    return { work, status };
  };
  const ready = async () => {
    const started = await start(); let status = started.status;
    for (const [phase, name] of [["collect", "collectRecommendationPage"], ["projects", "stageRecommendationProjects"], ["duplicates", "collectDuplicateRecommendationPage"]]) {
      while (status.phase === phase) status = await ctx.runMutation(`recommendations:${name}`, { workspaceId: started.work._id, sequence: status.sequence });
    }
    assert.equal(status.phase, "ready"); return { work: started.work, status };
  };
  return { ctx, add, row, rows: getRows, stateId: state._id, file, project, old, generate, start, ready, pages, mutationArgs, transactionReads,
    get maxEntryBytes() { return Math.max(0, ...maximumEntries); }, get maxDuplicateFilePointReads() { return maxDuplicateFilePointReads; } };
}

test("recommendations stream beyond their selection cap without transferring catalog arrays", async () => {
  const f = fixture();
  for (let i = 0; i < 4097; i++) f.file({ classification: "CACHE", path: `/synthetic/cache/${i}.cfa`, name: `${i}.cfa`, sizeBytes: i + 1 });
  f.file({ classification: "CACHE", deletedAt: 1 }); f.file({ classification: "CACHE", tenantId: "tenant-b" });
  const result = await f.generate();
  assert.equal(result.count, 1);
  const rec = f.rows("recommendations")[0];
  assert.equal(rec.affectedFileIds.length, 4000);
  assert.equal(rec.affectedBytes, 4000 * 4001 / 2);
  assert.match(rec.explanation, /remaining files/i);
  assert.equal(f.pages.filter(p => p.table === "files").reduce((n, p) => n + p.count, 0), 4097);
  assert.ok(f.pages.filter(p => p.table === "files").every(p => p.count <= handlers.recommendations.RECOMMENDATION_FILE_PAGE_ROWS));
  assert.ok(f.mutationArgs.every(call => call.bytes < 1024));
  assert.ok(f.maxEntryBytes < 192 * 1024);
  assert.equal(f.row(f.stateId).resultBuildRunId, undefined);
});

test("duplicate recommendations revalidate every member and deduplicate selections", async () => {
  const f = fixture(), keep = f.file({ fullHash: hash }), valid = f.file({ fullHash: hash, sizeBytes: 111 });
  const invalid = [f.file({ fullHash: "c".repeat(64) }), f.file({ quickHash: hash }), f.file({ fullHash: hash, deletedAt: 2 }),
    f.file({ fullHash: hash, tenantId: "tenant-b" }), f.file({ fullHash: hash, path: "/synthetic/RAW/protected.mp4" }),
    f.file({ fullHash: hash, pendingCleanupJobId: "cleanupJobs:busy" }), f.file({ fullHash: hash, source: "cloud" })];
  const cluster = values => f.add("duplicateClusters", { tenantId: f.ctx.tenantId, status: "open", type: "exact", hashKey: hash,
    recommendedKeepFileId: keep._id, fileIds: [keep._id, valid._id, ...invalid.map(x => x._id), "bad-id"], wastedBytes: 10, ...values });
  cluster({}); cluster({ wastedBytes: 9 });
  const pendingKeep = f.file({ fullHash: hash, pendingCleanupJobId: "cleanupJobs:keep" });
  const unselected = f.file({ fullHash: hash });
  cluster({ recommendedKeepFileId: pendingKeep._id, fileIds: [pendingKeep._id, unselected._id] });
  const result = await f.generate();
  assert.equal(result.count, 1);
  const rec = f.rows("recommendations")[0];
  assert.equal(rec.type, "remove_duplicate"); assert.deepEqual(rec.affectedFileIds, [valid._id]); assert.equal(rec.affectedBytes, 111);
  assert.ok(f.maxDuplicateFilePointReads <= 33);
});

test("a giant exact cluster keeps the existing global selection cap and exact selected bytes", async () => {
  const f = fixture(), keep = f.file({ fullHash: hash });
  const copies = [];
  for (let i = 0; i < 4100; i++) copies.push(f.file({ fullHash: hash, sizeBytes: i + 1 })._id);
  f.add("duplicateClusters", { tenantId: f.ctx.tenantId, status: "open", type: "exact", hashKey: hash,
    recommendedKeepFileId: keep._id, fileIds: [keep._id, ...copies], wastedBytes: 100 });
  await f.generate();
  const rec = f.rows("recommendations")[0];
  assert.equal(rec.affectedFileIds.length, 4000);
  assert.deepEqual(rec.affectedFileIds, copies.slice(0, 4000));
  assert.equal(rec.affectedBytes, 4000 * 4001 / 2);
  assert.ok(f.maxDuplicateFilePointReads <= 33);
  assert.ok(f.maxEntryBytes < 192 * 1024);
});

test("project recommendations preserve rules, cloud counts and orphan scoping", async () => {
  const f = fixture();
  const delivered = f.project({ status: "delivered", tier: "hot", storageHealthScore: 90 });
  const disabled = f.project({ status: "delivered", cleanupRules: { proxyDelete: false, cacheDelete: false } });
  const local = f.project(), backedUp = f.project(), foreign = f.project({ tenantId: "tenant-b", status: "delivered", tier: "hot" });
  f.file({ projectId: delivered._id, classification: "PROXY", sizeBytes: 30 });
  f.file({ projectId: delivered._id, classification: "OTHER", sizeBytes: 70 });
  f.file({ projectId: disabled._id, classification: "PROXY" });
  f.file({ projectId: disabled._id, classification: "CACHE" });
  f.file({ projectId: local._id, classification: "EXPORT_FINAL", sizeBytes: 80 });
  f.file({ projectId: backedUp._id, classification: "EXPORT_FINAL" });
  f.file({ projectId: backedUp._id, classification: "EXPORT_FINAL", source: "cloud" });
  f.file({ projectId: "projects:missing", classification: "OTHER" });
  f.file({ projectId: foreign._id, classification: "OTHER" });
  await f.generate();
  const rows = f.rows("recommendations");
  assert.deepEqual(rows.map(x => x.type).sort(), ["archive_project", "copy_to_cloud", "delete_proxies", "move_to_warm"].sort());
  assert.equal(rows.find(x => x.type === "delete_proxies").affectedBytes, 30);
  assert.equal(rows.find(x => x.type === "move_to_warm").affectedBytes, 100);
  assert.equal(rows.find(x => x.type === "archive_project").affectedBytes, 100);
  assert.equal(rows.find(x => x.type === "copy_to_cloud").projectId, local._id);
});

test("collection limits leave previous outputs intact and publication unopened", async () => {
  const f = fixture(), previous = f.old();
  for (let i = 0; i < 3; i++) f.file({ classification: "CACHE" });
  await assert.rejects(f.generate({ maxFiles: 2 }), /explicit analysis limit of 2/);
  assert.deepEqual(f.rows("recommendations").map(x => x._id), [previous._id]);
  assert.equal(f.row(f.stateId).resultBuildRunId, undefined);
});

test("staging-budget failure cannot clear previously published recommendations", async () => {
  const f = fixture(), previous = f.old(); f.file({ classification: "CACHE" });
  const { work, status } = await f.start();
  await f.ctx.db.patch(work._id, { stageBytes: handlers.analysisWorkspace.MAX_ANALYSIS_STAGE_BYTES - 1 });
  await assert.rejects(f.ctx.runMutation("recommendations:collectRecommendationPage", { workspaceId: work._id, sequence: status.sequence }), /staging budget/);
  assert.deepEqual(f.rows("recommendations").map(x => x._id), [previous._id]);
  assert.equal(f.row(f.stateId).resultBuildRunId, undefined);
});

test("publication reserves cursor budget before hiding or replacing previous output", async () => {
  const f = fixture(), previous = f.old(); f.file({ classification: "CACHE" });
  const { work, status } = await f.ready();
  await f.ctx.db.patch(work._id, { stageBytes: handlers.analysisWorkspace.MAX_ANALYSIS_STAGE_BYTES - 1 });
  await assert.rejects(f.ctx.runMutation("recommendations:beginRecommendationPublication", { workspaceId: work._id, sequence: status.sequence }), /publication headroom/);
  assert.deepEqual(f.rows("recommendations").map(x => x._id), [previous._id]);
  assert.equal(f.row(f.stateId).resultBuildRunId, undefined);
});

test("page replay is idempotent and a changed generation rejects the next checkpoint", async () => {
  const f = fixture(), previous = f.old();
  for (let i = 0; i < 70; i++) f.file({ classification: "CACHE" });
  const { work, status } = await f.start();
  const args = { workspaceId: work._id, sequence: status.sequence };
  const first = await f.ctx.runMutation("recommendations:collectRecommendationPage", args);
  assert.equal(first.filesRead, handlers.recommendations.RECOMMENDATION_FILE_PAGE_ROWS);
  assert.deepEqual(await f.ctx.runMutation("recommendations:collectRecommendationPage", args), first);
  const aggregate = f.rows("analysisEntries").find(x => x.kind === "rec-aggregate" && x.key === "cache");
  assert.equal(aggregate.value.count, handlers.recommendations.RECOMMENDATION_FILE_PAGE_ROWS);
  await f.ctx.db.patch(f.stateId, { catalogGeneration: 2 });
  await assert.rejects(f.ctx.runMutation("recommendations:collectRecommendationPage", { workspaceId: work._id, sequence: first.sequence }), /catalog changed/i);
  assert.deepEqual(f.rows("recommendations").map(x => x._id), [previous._id]);
});

test("oversized duplicate lookup metadata is skipped without failing recommendations", async () => {
  const f = fixture(), previous = f.old(), keep = f.file({ fullHash: hash });
  const padding = { metadata: { padding: "x".repeat(70 * 1024) } };
  const heavy = f.file({ fullHash: hash, ...padding }), after = f.file({ fullHash: hash, sizeBytes: 7 });
  f.add("duplicateClusters", { tenantId: f.ctx.tenantId, status: "open", type: "exact", hashKey: hash,
    recommendedKeepFileId: keep._id, fileIds: [keep._id, heavy._id, after._id], wastedBytes: 10 });
  // An oversized keep copy skips its whole group.
  const otherHash = "e".repeat(64), heavyKeep = f.file({ fullHash: otherHash, ...padding }), orphan = f.file({ fullHash: otherHash });
  f.add("duplicateClusters", { tenantId: f.ctx.tenantId, status: "open", type: "exact", hashKey: otherHash,
    recommendedKeepFileId: heavyKeep._id, fileIds: [heavyKeep._id, orphan._id], wastedBytes: 5 });
  assert.equal((await f.generate()).count, 1);
  const rows = f.rows("recommendations");
  assert.ok(!rows.some(x => x._id === previous._id));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, "remove_duplicate");
  assert.deepEqual(rows[0].affectedFileIds, [after._id]);
  assert.equal(rows[0].affectedBytes, 7);
  assert.equal(f.row(f.stateId).resultBuildRunId, undefined);
});

test("unchanged-generation publication stays hidden and replay cannot double-insert", async () => {
  const f = fixture(), previous = f.old();
  f.file({ classification: "CACHE" });
  const { work, status } = await f.ready();
  assert.equal((await handlers.recommendations.list.handler(f.ctx, {}))[0]._id, previous._id);
  const building = await f.ctx.runMutation("recommendations:beginRecommendationPublication", { workspaceId: work._id, sequence: status.sequence });
  assert.deepEqual(await handlers.recommendations.list.handler(f.ctx, {}), []);
  assert.equal(f.row(previous._id)._id, previous._id, "Only collection/staging have finished; previous output is still intact.");
  const inserting = await f.ctx.runMutation("recommendations:publishRecommendationBatch", { workspaceId: work._id, sequence: building.sequence });
  const args = { workspaceId: work._id, sequence: inserting.sequence };
  const done = await f.ctx.runMutation("recommendations:publishRecommendationBatch", args);
  assert.equal(done.phase, "done");
  assert.deepEqual(await f.ctx.runMutation("recommendations:publishRecommendationBatch", args), done);
  assert.equal(f.rows("recommendations").length, 1);
  assert.equal((await handlers.recommendations.list.handler(f.ctx, {})).length, 1);
});

test("more than 1,000 projects cap project suggestions instead of failing and log the limit", async () => {
  const f = fixture(), previous = f.old(), projects = [];
  for (let i = 0; i < handlers.recommendations.MAX_REC_PROJECTS + 1; i++) projects.push(f.project({ status: "delivered", tier: "hot" }));
  const result = await f.generate();
  assert.equal(result.count, handlers.recommendations.MAX_REC_PROJECTS);
  const rows = f.rows("recommendations");
  assert.ok(!rows.some(x => x._id === previous._id));
  assert.ok(rows.every(x => x.type === "move_to_warm"));
  assert.deepEqual(new Set(rows.map(x => x.projectId)), new Set(projects.slice(0, -1).map(x => x._id)));
  const [audit] = f.rows("auditLogs");
  assert.equal(audit.action, "analysis_limited");
  assert.match(audit.message, /cover the first 1,000 projects/);
  assert.equal(f.row(f.stateId).resultBuildRunId, undefined);
});

test("exactly 1,000 projects are all analyzed without a limit entry", async () => {
  const f = fixture();
  for (let i = 0; i < handlers.recommendations.MAX_REC_PROJECTS; i++) f.project({ status: "delivered", tier: "hot" });
  assert.equal((await f.generate()).count, handlers.recommendations.MAX_REC_PROJECTS);
  assert.deepEqual(f.rows("auditLogs"), []);
});

test("an oversized project and its files are skipped without failing recommendations", async () => {
  const f = fixture();
  const heavy = f.project({ status: "delivered", tier: "hot", notes: "x".repeat(17 * 1024) });
  const normal = f.project({ status: "delivered", tier: "hot" });
  f.file({ projectId: heavy._id, classification: "CACHE", sizeBytes: 5 });
  const cache = f.file({ projectId: normal._id, classification: "CACHE", sizeBytes: 9 });
  await f.generate();
  const rows = f.rows("recommendations");
  assert.deepEqual(rows.find(x => x.type === "delete_cache").affectedFileIds, [cache._id]);
  assert.deepEqual(rows.filter(x => x.type === "move_to_warm").map(x => x.projectId), [normal._id]);
  assert.match(f.rows("auditLogs")[0].message, /1 project\(s\) with oversized metadata were skipped/);
  assert.equal(f.row(f.stateId).resultBuildRunId, undefined);
});

test("distinct maximum-size projects stay within each transaction read budget without losing file progress", async () => {
  const f = fixture();
  const oversizedProjects = 24;
  for (let index = 0; index < oversizedProjects; index++) {
    const project = f.project({ status: "delivered", tier: "hot", notes: "x".repeat(900 * 1024) });
    assert.ok(getConvexSize(project) < 1024 * 1024, "The regression uses valid project document sizes.");
    f.file({ projectId: project._id, classification: "CACHE", sizeBytes: 5 });
  }
  const normal = f.project({ status: "delivered", tier: "hot" });
  const cache = f.file({ projectId: normal._id, classification: "CACHE", sizeBytes: 9 });
  const { work, status: initial } = await f.start();
  let status = initial;
  const processed = [];
  while (status.phase === "collect") {
    const previous = status.filesRead;
    const args = { workspaceId: work._id, sequence: status.sequence };
    status = await f.ctx.runMutation("recommendations:collectRecommendationPage", args);
    processed.push(status.filesRead - previous);
    assert.deepEqual(await f.ctx.runMutation("recommendations:collectRecommendationPage", args), status);
    assert.equal(f.row(work._id).cursor, status.phase === "collect" ? null : "25");
  }
  assert.deepEqual(processed, [8, 8, 8, 1]);
  assert.equal(status.filesRead, oversizedProjects + 1, "Skipped project metadata must not skip catalogue progress.");
  const collected = f.pages.filter(page => page.table === "files");
  assert.deepEqual(collected.map(page => page.count), [25, 25, 25, 25]);
  assert.ok(collected.every(page => page.maximumRowsRead === 64));
  const mutations = f.transactionReads.filter(call => call.reference === "recommendations:collectRecommendationPage");
  assert.equal(Math.max(...mutations.map(call => call.projectPointReads)), 8);
  assert.ok(f.transactionReads.every(call => call.bytes <= 16 * 1024 * 1024));
  while (status.phase === "projects") status = await f.ctx.runMutation("recommendations:stageRecommendationProjects", { workspaceId: work._id, sequence: status.sequence });
  const output = f.rows("analysisEntries").filter(entry => entry.kind === "rec-output").map(entry => entry.value);
  assert.deepEqual(output.find(rec => rec.type === "delete_cache").affectedFileIds, [cache._id]);
  assert.deepEqual(output.filter(rec => rec.type === "move_to_warm").map(rec => rec.projectId), [normal._id]);
  assert.match(f.rows("auditLogs")[0].message, /24 project\(s\) with oversized metadata were skipped/);
});

test("shared-project and unassigned catalogue pages process 64 files in one checkpoint", async () => {
  for (const sharedProject of [false, true]) {
    const f = fixture(), project = sharedProject ? f.project() : null;
    for (let index = 0; index < 65; index++) f.file({ classification: "CACHE", ...(project ? { projectId: project._id } : {}) });
    const { work, status } = await f.start();
    const first = await f.ctx.runMutation("recommendations:collectRecommendationPage", { workspaceId: work._id, sequence: status.sequence });
    assert.equal(first.filesRead, 64);
    assert.equal(f.row(work._id).cursor, "64");
    assert.equal(f.rows("analysisEntries").find(row => row.kind === "control").value.filePageOffset, 0);
    assert.equal(f.transactionReads.at(-1).projectPointReads, sharedProject ? 1 : 0);
  }
});

test("mid-page budget and generation failures preserve the committed prefix", async () => {
  for (const failure of ["budget", "generation"]) {
    const f = fixture(), previous = f.old();
    for (let index = 0; index < 10; index++) {
      const project = f.project();
      f.file({ classification: "CACHE", projectId: project._id });
    }
    const { work, status } = await f.start();
    const first = await f.ctx.runMutation("recommendations:collectRecommendationPage", { workspaceId: work._id, sequence: status.sequence });
    assert.equal(first.filesRead, 8);
    assert.equal(f.row(work._id).cursor, null);
    const control = () => f.rows("analysisEntries").find(row => row.kind === "control").value;
    assert.equal(control().filePageOffset, 8);
    if (failure === "budget") await f.ctx.db.patch(work._id, { maxFiles: 9 });
    else await f.ctx.db.patch(f.stateId, { catalogGeneration: 2 });
    await assert.rejects(f.ctx.runMutation("recommendations:collectRecommendationPage", { workspaceId: work._id, sequence: first.sequence }), failure === "budget" ? /explicit analysis limit of 9/ : /catalog changed/i);
    assert.equal(f.row(work._id).filesRead, 8);
    assert.equal(control().filePageOffset, 8);
    assert.equal(f.rows("analysisEntries").find(row => row.kind === "rec-aggregate" && row.key === "cache").value.count, 8);
    assert.deepEqual(f.rows("recommendations").map(row => row._id), [previous._id]);
  }
});

test("legacy eight-row checkpoints resume without a file-page offset", async () => {
  const f = fixture();
  for (let index = 0; index < 72; index++) f.file({ classification: "CACHE" });
  const { work, status } = await f.start();
  await f.ctx.db.patch(work._id, { cursor: "8", filesRead: 8 });
  const liveWork = f.row(work._id), originalIds = f.rows("files").slice(0, 8).map(row => row._id);
  await handlers.analysisWorkspace.putEntry(f.ctx, liveWork, "rec-aggregate", "cache", { count: 8, totalBytes: 80, selectedCount: 8, selectedBytes: 80 });
  await handlers.analysisWorkspace.putEntry(f.ctx, liveWork, "rec-ids", "cache:0", originalIds);
  const control = f.rows("analysisEntries").find(row => row.kind === "control");
  const value = { ...control.value }; delete value.filePageOffset;
  await f.ctx.db.patch(control._id, { value });
  const next = await f.ctx.runMutation("recommendations:collectRecommendationPage", { workspaceId: work._id, sequence: status.sequence });
  assert.equal(next.filesRead, 72);
  assert.equal(next.phase, "projects");
  assert.equal(f.row(work._id).cursor, "72");
  assert.equal(f.rows("analysisEntries").find(row => row.kind === "rec-aggregate" && row.key === "cache").value.count, 72);
  const ids = f.rows("analysisEntries").find(row => row.kind === "rec-ids" && row.key === "cache:0").value;
  assert.equal(ids.length, 72);
  assert.equal(new Set(ids).size, 72);
  assert.deepEqual(ids.slice(0, 8), originalIds);
});
