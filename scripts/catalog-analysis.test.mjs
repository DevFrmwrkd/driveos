import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

// Exercise actual public readers and asynchronous analysis handlers against a
// small isolated catalog. No deployment, media files, or full-catalog fixture.
const repository = process.env.DRIVEOS_TEST_BACKEND_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url);
const modules = new Map();
const internal = {
  scans: Object.fromEntries(["captureAnalysisGeneration", "claimManualAnalysisRun", "runManualAnalysis", "finishManualAnalysis", "claimAnalysisRun", "recordAnalysisComplete", "restoreAnalysisAfterFailure", "runPostScanAnalysis"]
    .map(name => [name, name])),
  duplicates: Object.fromEntries(["runDuplicateDetection", "upsertClusters", "pageClusterKeys", "deleteClusters", "collectDuplicatePage", "publishDuplicatePage", "pruneDuplicatePage"].map(name => [name, name])),
  recommendations: Object.fromEntries(["generateRecommendations", "listProjectsForAnalysis", "listOpenExactClusters", "replaceOpenRecommendations", "initRecommendationWorkspace", "collectRecommendationPage", "stageRecommendationProjects", "collectDuplicateRecommendationPage", "beginRecommendationPublication", "publishRecommendationBatch"].map(name => [name, name])),
  analysisWorkspace: { startWorkspace: "startWorkspace", discardWorkspace: "discardWorkspace" },
  analysisRunner: { begin: "beginDurableAnalysis", advance: "advanceDurableAnalysis" },
  files: { pageForAnalysis: "pageForAnalysis" },
  settings: { forAnalysis: "forAnalysis" },
};
function load(filename, cache = modules) {
  filename = path.resolve(filename);
  if (cache.has(filename)) return cache.get(filename);
  const exports = {};
  cache.set(filename, exports);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const require = name => {
    if (name === "./_generated/server") return Object.fromEntries(["query", "mutation", "internalQuery", "internalMutation", "internalAction"].map(name => [name, definition => definition]));
    if (name === "./_generated/api") return { internal };
    if (name === "./access") return {
      requireMember: async ctx => ({ tenantId: ctx.tenantId }),
      requireRole: async ctx => ({ tenantId: ctx.tenantId }),
      inTenant: (doc, tenantId) => doc?.tenantId === tenantId ? doc : null,
    };
    if (name === "./jobUtils") return { protectedFile: () => false };
    if (name.startsWith(".")) return load(path.resolve(path.dirname(filename), `${name}.ts`), cache);
    return nodeRequire(name);
  };
  new Function("require", "exports", code)(require, exports);
  return exports;
}
function loadScans(enabled) {
  const previousAuto = process.env.DRIVEOS_AUTO_ANALYSIS;
  process.env.DRIVEOS_AUTO_ANALYSIS = String(enabled);
  try { return load(path.join(repository, "convex/scans.ts"), new Map()); }
  finally {
    if (previousAuto === undefined) delete process.env.DRIVEOS_AUTO_ANALYSIS;
    else process.env.DRIVEOS_AUTO_ANALYSIS = previousAuto;
  }
}
const scans = loadScans(true), scansOff = loadScans(false);
const duplicates = load(path.join(repository, "convex/duplicates.ts"));
const recommendations = load(path.join(repository, "convex/recommendations.ts"));
const files = load(path.join(repository, "convex/files.ts"));
const settings = load(path.join(repository, "convex/settings.ts"));
const projects = load(path.join(repository, "convex/projects.ts"));
const cleanup = load(path.join(repository, "convex/cleanup.ts"));
const analysisWorkspace = load(path.join(repository, "convex/analysisWorkspace.ts"));
const analysisRunner = load(path.join(repository, "convex/analysisRunner.ts"));
const { catalogAnalysisIsCurrent, duplicateResultsAreCurrent } = load(path.join(repository, "convex/catalogAnalysis.ts"));
const { publicationInProgress } = load(path.join(repository, "convex/catalogAnalysis.ts"));

function addBuild(f, patch) {
  const build = { _id: "analysisWorkspaces:build", tenantId: f.ctx.tenantId, purpose: "recommendations", status: "active", deadline: Date.now() + 60_000, ...patch };
  f.tables.analysisWorkspaces.push(build);
  f.documents.set(build._id, build);
  return build;
}

test("an unchanged catalog hides partial publication and blocks cached cleanup approval while its build is active", async () => {
  const f = fixture(3, 3);
  f.state.resultBuildRunId = addBuild(f)._id;
  assert.equal(catalogAnalysisIsCurrent(f.state), false);
  assert.deepEqual(await duplicates.list.handler(f.ctx, {}), []);
  assert.equal(await duplicates.getCluster.handler(f.ctx, { clusterId: f.cluster._id }), null);
  assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
  const before = structuredClone([...f.documents.values()]);
  await assert.rejects(cleanup.queueQuarantine.handler(f.ctx, { fileIds: [f.live._id] }), /being rebuilt/);
  assert.deepEqual([...f.documents.values()], before, "A cached client cannot approve partially rebuilt results");
});

test("a stopped build keeps partial results hidden without blocking cleanup approval", async () => {
  for (const build of [null, { deadline: Date.now() - 1 }, { status: "discarding" }]) {
    const f = fixture(3, 3);
    f.state.resultBuildRunId = build ? addBuild(f, build)._id : "analysisWorkspaces:discarded";
    assert.deepEqual(await duplicates.list.handler(f.ctx, {}), []);
    assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
    // Approval reaches per-file validation instead of waiting on a build that cannot finish.
    await assert.rejects(cleanup.queueQuarantine.handler(f.ctx, { fileIds: [f.deleted._id] }), /no longer available/);
  }
});

test("complete duplicate groups stay visible only for their own generation", () => {
  assert.equal(duplicateResultsAreCurrent({ catalogGeneration: 3, analyzedGeneration: 2, resultBuildRunId: "w", duplicateResultGeneration: 3 }), true);
  assert.equal(duplicateResultsAreCurrent({ catalogGeneration: 4, analyzedGeneration: 2, resultBuildRunId: "w", duplicateResultGeneration: 3 }), false);
  assert.equal(duplicateResultsAreCurrent({ catalogGeneration: 3, analyzedGeneration: 3, resultBuildRunId: "w" }), false);
  assert.equal(duplicateResultsAreCurrent({ catalogGeneration: 3, analyzedGeneration: 3 }), true);
});

test("only the matching owner completing the captured generation releases publication", async () => {
  const f = fixture(3, 3);
  Object.assign(f.state, { resultBuildRunId: "workspace:partial", analysisRunId: 4, analysisClaimed: true });
  await scans.finishManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId, success: true, catalogGeneration: 3, analysisRunId: 3 });
  assert.equal(f.state.resultBuildRunId, "workspace:partial");
  assert.equal(f.state.scheduled, true);
  await scans.finishManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId, success: true, catalogGeneration: 3, analysisRunId: 4 });
  assert.equal(f.state.resultBuildRunId, undefined);
  assert.equal(f.state.analysisStatus, "completed");
  assert.equal(catalogAnalysisIsCurrent(f.state), true);
});

test("failed or stale publication stays hidden until a complete rebuild", async () => {
  for (const success of [true, false]) {
    const f = fixture(4, 3);
    Object.assign(f.state, { resultBuildRunId: "workspace:partial", analysisRunId: 4, analysisClaimed: true });
    await scans.finishManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId, success, catalogGeneration: 3, analysisRunId: 4,
      ...(success ? {} : { error: "bounded fixture failure" }) });
    assert.equal(f.state.resultBuildRunId, "workspace:partial");
    assert.equal(catalogAnalysisIsCurrent(f.state), false);
    assert.deepEqual(await duplicates.list.handler(f.ctx, {}), []);
    assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
  }
});

test("collection failure before publication preserves a previously current result set", async () => {
  const f = fixture(3, 3);
  const before = structuredClone({ cluster: f.cluster, rec: f.rec });
  await scans.finishManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId, success: false, catalogGeneration: 3, error: "explicit analysis budget exceeded" });
  assert.equal(f.state.resultBuildRunId, undefined);
  assert.equal(catalogAnalysisIsCurrent(f.state), true);
  assert.deepEqual({ cluster: f.cluster, rec: f.rec }, before);
});

function fixture(generation = 1, analyzedGeneration = 0, handlers = scans) {
  const tenantId = "tenant-a";
  const state = { _id: "analysisState:1", tenantId, catalogGeneration: generation, analyzedGeneration, dirtyCount: 1, scheduled: true, lastRunAt: 0 };
  const live = { _id: "files:1", tenantId, name: "live.mov", path: "/review/live.mov", sizeBytes: 10, source: "local", classification: "CACHE", modifiedAtFile: 123, storageTier: "hot", riskLevel: "green" };
  const deleted = { ...live, _id: "files:2", path: "/review/removed.mov", deletedAt: 123 };
  const cluster = { _id: "duplicateClusters:1", tenantId, status: "open", fileIds: [live._id, deleted._id], recommendedKeepFileId: live._id, wastedBytes: 10 };
  const rec = { _id: "recommendations:1", tenantId, status: "open", affectedFileIds: [deleted._id], affectedBytes: 10 };
  const session = { _id: "scanSessions:1", tenantId, machineId: "machines:1", rootPath: "/review", status: "running", filesScanned: 0, bytesScanned: 0 };
  const tables = { analysisState: [state], files: [live, deleted], duplicateClusters: [cluster], recommendations: [rec], auditLogs: [], scanSessions: [session], projects: [], workspaceSettings: [], analysisWorkspaces: [], analysisEntries: [] };
  const documents = new Map(Object.values(tables).flat().map(row => [row._id, row]));
  const reads = [], scheduled = [], gcScheduled = [], continuations = [], canceled = [], phaseEvents = new Set();
  let f, runningMutationId;
  const serials = Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.length]));
  const jobs = new Map();
  const db = {
    normalizeId: (table, id) => id.startsWith(`${table}:`) ? id : null,
    get: async id => structuredClone(documents.get(id) ?? null),
    patch: async (id, patch) => Object.assign(documents.get(id), structuredClone(patch)),
    delete: async id => {
      const row = documents.get(id), table = id.split(":")[0];
      tables[table].splice(tables[table].indexOf(row), 1);
      documents.delete(id);
    },
    insert: async (table, row) => { const id = `${table}:${++serials[table]}`; const doc = { ...structuredClone(row), _id: id }; tables[table].push(doc); documents.set(id, doc); return id; },
    system: { get: async id => structuredClone(jobs.get(id) ?? null) },
    query(table) {
      reads.push(table);
      const filters = [];
      let indexFields = [], descending = false;
      const compare = (a, b) => {
        for (const key of [...indexFields, "_id"]) {
          if (a[key] === b[key]) continue;
          if (a[key] === undefined) return -1;
          if (b[key] === undefined) return 1;
          return a[key] < b[key] ? -1 : 1;
        }
        return 0;
      };
      const chain = {
        withIndex(_name, configure) {
          indexFields = _name === "by_workspace_kind_key" ? ["workspaceId", "kind", "key"] : [];
          const index = Object.fromEntries(Object.entries({ eq: (a,b) => a === b, gt: (a,b) => a > b, gte: (a,b) => a >= b, lt: (a,b) => a < b, lte: (a,b) => a <= b })
            .map(([operator, check]) => [operator, (field, value) => { filters.push(row => check(row[field], value)); return index; }]));
          configure(index); return chain;
        },
        order: value => { descending = value === "desc"; return chain; },
        take: async count => structuredClone((tables[table] ?? []).filter(row => filters.every(filter => filter(row))).sort((a,b) => compare(a,b) * (descending ? -1 : 1)).slice(0, count)),
        first: async () => (await chain.take(1))[0] ?? null,
        collect: async () => chain.take(Infinity),
        paginate: async ({ cursor, numItems }) => {
          const last = cursor ? JSON.parse(cursor) : null;
          const rows = (await chain.take(Infinity)).filter(row => !last || compare(row, last) * (descending ? -1 : 1) > 0);
          const page = rows.slice(0, numItems);
          return { page, isDone: page.length >= rows.length, continueCursor: page.length ? JSON.stringify(page.at(-1)) : cursor || "" };
        },
      };
      return chain;
    },
  };
  const ctx = { tenantId, db, scheduler: {
    runAfter: async (delay, reference, args) => {
      const id = `_scheduled_functions:${jobs.size + 1}`;
      (reference === "discardWorkspace" ? gcScheduled : reference === "advanceDurableAnalysis" ? continuations : scheduled).push([delay, reference, structuredClone(args), id]);
      jobs.set(id, { _id: id, name: `scans:${reference}`, args: [structuredClone(args)], scheduledTime: Date.now() + delay, state: { kind: "pending" } });
      return id;
    },
    cancel: async id => {
      canceled.push(id);
      assert.notEqual(id, runningMutationId, "ScheduledFunctionCancelingItself: a running mutation stays pending and cannot cancel itself");
      jobs.get(id).state = { kind: "canceled" };
    },
  } };
  const dispatch = async (reference, args) => {
    const definition = reference === "beginDurableAnalysis" ? analysisRunner.begin : reference === "advanceDurableAnalysis" ? analysisRunner.advance
      : handlers[reference] || analysisWorkspace[reference] || duplicates[reference] || recommendations[reference] || files[reference] || settings[reference];
    assert.ok(definition, `Unknown analysis function ${reference}`);
    // Tests observe logical phase boundaries, rather than assuming a whole
    // catalog is processed synchronously in one nested action.
    const phase = reference === "collectDuplicatePage" ? "runDuplicateDetection"
      : reference === "initRecommendationWorkspace" ? "generateRecommendations" : null;
    const event = `${args.workspaceId}:${phase}`;
    if (phase && !phaseEvents.has(event)) {
      phaseEvents.add(event);
      const active = tables.analysisState[0];
      await f.onPhase?.(phase, { tenantId, analysisRunId: active.analysisRunId,
        generation: active.analysisCheckpoint.generation, maxFiles: active.analysisCheckpoint.maxFiles });
    }
    return definition.handler(ctx, args);
  };
  ctx.runQuery = dispatch;
  ctx.runMutation = dispatch;
  ctx.runAction = async () => {};
  async function runJob(entry) {
    const [, reference, args, id] = entry, job = jobs.get(id);
    const previousMutation = runningMutationId;
    if (reference === "advanceDurableAnalysis") {
      // Convex exposes a scheduled mutation as pending until its transaction
      // commits; only actions have an inProgress state.
      runningMutationId = id;
      job.state = { kind: "pending" };
    } else job.state = { kind: "inProgress" };
    try { const result = await dispatch(reference, args); if (job.state.kind !== "canceled") job.state = { kind: "success" }; return result; }
    catch (error) { job.state = { kind: "failed" }; throw error; }
    finally { runningMutationId = previousMutation; }
  }
  async function drain() {
    let steps = 0;
    for (const entry of continuations) {
      if (jobs.get(entry[3]).state.kind !== "pending") continue;
      if (++steps > 10000) throw new Error("Unbounded fixture continuation chain");
      const result = await runJob(entry);
      if (result?.failed) { f.lastFailure = result.error; return result; }
    }
  }
  return f = { ctx, state, cluster, rec, live, deleted, session, tables, documents, reads, scheduled, gcScheduled, continuations, canceled, jobs, drain, runJob,
    setHandlers: next => { handlers = next; },
    async runScheduled(index) {
      await runJob(scheduled[index]);
      await drain();
    },
  };
}

function useActualAnalysisConsumers(f, handlers = scansOff) {
  const actions = [], catalogReads = [];
  Object.assign(f.live, { classification: "CACHE", modifiedAtFile: 123, storageTier: "hot", riskLevel: "green" });
  const mutate = f.ctx.runMutation;
  f.ctx.runMutation = async (reference, args) => {
    if (["collectDuplicatePage", "collectRecommendationPage"].includes(reference)) catalogReads.push(Date.now());
    return mutate(reference, args);
  };
  f.onPhase = async (reference, args) => {
    actions.push([reference, args, Date.now()]);
  };
  return { actions, catalogReads };
}

test("a recommendations failure after duplicate publication keeps rebuilt groups visible and approval available", async t => {
  const time = clock(t), f = fixture(3, 3, scansOff);
  Object.assign(f.state, { scheduled: false, dirtyCount: 0 });
  const pair = ["/a/master.mov", "/b/master.mov"].map((filePath, index) => {
    const file = { _id: `files:pair-${index}`, tenantId: f.ctx.tenantId, name: "master.mov", path: filePath, sizeBytes: 50 * 1024 ** 3,
      source: "local", fullHash: "f".repeat(64), modifiedAtFile: 1, storageTier: "hot", riskLevel: "green", classification: "OTHER", isRaw: false, isFinal: false };
    f.tables.files.push(file); f.documents.set(file._id, file); return file;
  });
  useActualAnalysisConsumers(f);
  const mutate = f.ctx.runMutation;
  f.ctx.runMutation = async (reference, args) => {
    if (reference === "collectRecommendationPage") throw new Error("Analysis exceeded its bounded runtime.");
    return mutate(reference, args);
  };
  assert.equal((await scansOff.requestAnalysis.handler(f.ctx, {})).scheduled, true);
  await f.runScheduled(0);
    assert.match(f.lastFailure, /bounded runtime/);
  const status = await scansOff.analysisStatus.handler(f.ctx, {});
  assert.equal(status.status, "failed");
  assert.match(status.error, /bounded runtime/);
  assert.match(status.error, /Duplicate Center shows the rebuilt duplicate groups\. Cleanup suggestions stay hidden until analysis runs again\./);
  assert.ok(f.state.resultBuildRunId, "Previous recommendations are not shown next to the rebuilt groups");
  assert.deepEqual((await duplicates.list.handler(f.ctx, {})).map(group => [...group.fileIds].sort()), [pair.map(file => file._id)]);
  assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
  await assert.rejects(cleanup.queueQuarantine.handler(f.ctx, { fileIds: [f.deleted._id] }), /no longer available/);

  // The next complete analysis clears the fence and publishes both result sets.
  f.ctx.runMutation = mutate;
  time.set(time.now + 5 * MINUTE);
  assert.equal((await scansOff.requestAnalysis.handler(f.ctx, {})).scheduled, true);
  await f.runScheduled(1);
  assert.equal(f.state.resultBuildRunId, undefined);
  assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "completed");
  assert.equal((await duplicates.list.handler(f.ctx, {})).length, 1);
  assert.ok((await recommendations.list.handler(f.ctx, {})).some(rec => rec.type === "remove_duplicate"));
});

test("a failed duplicate rewrite hides its partial groups and says so", async t => {
  clock(t);
  const f = fixture(3, 3, scansOff);
  Object.assign(f.state, { scheduled: false, dirtyCount: 0 });
  useActualAnalysisConsumers(f);
  const mutate = f.ctx.runMutation;
  f.ctx.runMutation = async (reference, args) => {
    if (reference === "pruneDuplicatePage") throw new Error("Analysis exceeded its bounded runtime.");
    return mutate(reference, args);
  };
  await scansOff.requestAnalysis.handler(f.ctx, {});
  await f.runScheduled(0);
    assert.match(f.lastFailure, /bounded runtime/);
  assert.match((await scansOff.analysisStatus.handler(f.ctx, {})).error, /Partly rebuilt duplicate and cleanup results stay hidden until analysis runs again\./);
  assert.deepEqual(await duplicates.list.handler(f.ctx, {}), []);
  assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
});

function addProject(f, patch = {}) {
  const project = { _id: "projects:1", tenantId: f.ctx.tenantId, ownerId: "qa", name: "QA Project",
    status: "active", tier: "warm", storageHealthScore: 50, cleanupRules: { ...settings.DEFAULT_CLEANUP_RULES }, ...patch };
  f.tables.projects.push(project);
  f.documents.set(project._id, project);
  return project;
}

test("legacy analysis remains readable until a catalog generation invalidates it", () => {
  assert.equal(catalogAnalysisIsCurrent(null), true);
  assert.equal(catalogAnalysisIsCurrent({}), true);
  assert.equal(catalogAnalysisIsCurrent({ catalogGeneration: 1 }), false);
  assert.equal(catalogAnalysisIsCurrent({ catalogGeneration: 2, analyzedGeneration: 2 }), true);
});

test("deleted catalog generations hide cached duplicate and recommendation aggregates without file fan-out", async () => {
  const f = fixture();
  assert.deepEqual(await duplicates.list.handler(f.ctx, {}), []);
  assert.equal(await duplicates.getCluster.handler(f.ctx, { clusterId: f.cluster._id }), null);
  assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
  assert.equal(await recommendations.get.handler(f.ctx, { recommendationId: f.rec._id }), null);
  assert.deepEqual(f.reads, ["analysisState", "analysisState", "analysisState", "analysisState"]);
});

test("fresh cached analysis is readable and cluster details exclude tombstoned files", async () => {
  const f = fixture(1, 1);
  assert.equal((await duplicates.list.handler(f.ctx, {})).length, 1);
  const detail = await duplicates.getCluster.handler(f.ctx, { clusterId: f.cluster._id });
  assert.deepEqual(detail.files.map(file => file._id), [f.live._id]);
  assert.equal((await recommendations.list.handler(f.ctx, {})).length, 1);
  assert.equal((await recommendations.get.handler(f.ctx, { recommendationId: f.rec._id }))._id, f.rec._id);
});

test("duplicate locations expose scoped reveal metadata without extra catalogue reads or foreign files", async () => {
  const f = fixture(1, 1);
  f.live.machineId = "machines:owner";
  f.live.driveId = "drives:owner";
  const foreign = { ...f.live, _id: "files:foreign", tenantId: "tenant-b", path: "/private/foreign.mov" };
  f.documents.set(foreign._id, foreign);
  f.cluster.fileIds.push(foreign._id);
  const before = structuredClone([...f.documents.values()]);
  const result = await duplicates.list.handler(f.ctx, {});
  assert.deepEqual(result[0].locations.map(({ fileId, tenantId, machineId, source, path: filePath }) => ({ fileId, tenantId, machineId, source, path: filePath })), [
    { fileId: f.live._id, tenantId: f.ctx.tenantId, machineId: "machines:owner", source: "local", path: "/review/live.mov" },
  ]);
  // PR C (fail closed): one indexed registry read decides the workspace's file mode in every mode.
  assert.deepEqual(f.reads, ["analysisState", "duplicateClusters", "filesStoreDatabases"]);
  assert.deepEqual([...f.documents.values()], before);
  assert.doesNotMatch(JSON.stringify(result), /foreign.mov|authToken|tokenHash/);
});

test("manual analysis publishes only the generation captured before its asynchronous work", async () => {
  for (const changeDuringAnalysis of [false, true]) {
    const f = fixture();
    f.onPhase = async reference => {
      if (reference === "runDuplicateDetection" && changeDuringAnalysis) {
        f.state.catalogGeneration++;
        f.state.dirtyCount++;
      }
    };
    await scans.runManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId });
    await f.drain();
    assert.equal(f.state.scheduled, changeDuringAnalysis);
    assert.equal(f.state.analyzedGeneration, changeDuringAnalysis ? 0 : 1);
    assert.equal(f.state.dirtyCount, changeDuringAnalysis ? 2 : 0);
    assert.equal(catalogAnalysisIsCurrent(f.state), !changeDuringAnalysis);
  }
});

test("failed or legacy analysis completion cannot clear a deletion invalidation", async () => {
  const f = fixture(2, 0);
  f.onPhase = async () => { throw new Error("analysis fixture failure"); };
  await scans.runManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId }); await f.drain();
  assert.match(f.lastFailure, /fixture failure/);
  assert.equal(f.state.dirtyCount, 1);
  assert.equal(catalogAnalysisIsCurrent(f.state), false);
  await scans.finishManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId, success: true });
  await scans.recordAnalysisComplete.handler(f.ctx, { tenantId: f.ctx.tenantId });
  assert.equal(f.state.analyzedGeneration, 0);
  assert.equal(f.state.dirtyCount, 1);
});

test("automatic analysis captures its claimed generation and blocks overlapping manual requests", async () => {
  for (const changeDuringAnalysis of [false, true]) {
    const f = fixture(3, 0);
    f.onPhase = async reference => {
      assert.equal(f.state.scheduled, true);
      const manual = await scans.requestAnalysis.handler(f.ctx, {});
      assert.equal(manual.scheduled, false);
      assert.match(manual.message, /already queued or running/);
      if (reference === "runDuplicateDetection" && changeDuringAnalysis) {
        f.state.catalogGeneration++;
        f.state.dirtyCount++;
      }
    };
    await scans.runPostScanAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId });
    await f.drain();
    assert.equal(f.state.scheduled, changeDuringAnalysis);
    assert.equal(f.state.analyzedGeneration, changeDuringAnalysis ? 0 : 3);
    assert.equal(f.state.dirtyCount, changeDuringAnalysis ? 2 : 0);
    assert.equal(catalogAnalysisIsCurrent(f.state), !changeDuringAnalysis);
  }
});

test("automatic failure restores claimed dirty work and schedules one bounded retry", async () => {
  const f = fixture();
  f.onPhase = async () => { f.state.dirtyCount++; throw new Error("auto fixture failure"); };
  await scans.runPostScanAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId }); await f.drain();
  assert.match(f.lastFailure, /fixture failure/);
  assert.equal(f.state.dirtyCount, 2);
  assert.equal(f.state.scheduled, true);
  assert.equal(f.scheduled.length, 1);
  assert.equal(catalogAnalysisIsCurrent(f.state), false);
});

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
function clock(t) {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  return { get now() { return now; }, set(value) { now = value; } };
}
async function completeScan(f, handlers = scans) {
  await handlers.complete.handler(f.ctx, { sessionId: f.session._id, status: "completed", errorsCount: 0, tenantId: f.ctx.tenantId });
}

test("a scan completing during analysis gets one follow-up that publishes without another scan", async t => {
  const time = clock(t), f = fixture(3, 0);
  f.state.scheduled = false;
  await completeScan(f);
  assert.equal(f.scheduled.length, 1);
  assert.equal(f.scheduled[0][0], 5 * MINUTE);
  time.set(time.now + f.scheduled[0][0]);
  const firstStartedAt = time.now;
  f.onPhase = async reference => {
    if (reference !== "runDuplicateDetection") return;
    f.state.catalogGeneration++;
    f.state.dirtyCount++;
    await completeScan(f);
    await completeScan(f);
    assert.equal(f.scheduled.length, 1);
  };
  await f.runScheduled(0);
  assert.equal(f.state.scheduled, true);
  assert.equal(f.state.analysisClaimed, false);
  assert.equal(f.state.dirtyCount, 2);
  assert.equal(catalogAnalysisIsCurrent(f.state), false);
  assert.equal(f.scheduled.length, 2);
  const followUp = f.jobs.get(f.state.analysisFunctionId);
  assert.equal(followUp.scheduledTime, firstStartedAt + DAY);
  assert.equal([...f.jobs.values()].filter(job => job.state.kind === "pending" && job.name !== "scans:discardWorkspace").length, 1);
  time.set(followUp.scheduledTime);
  f.onPhase = async () => {};
  await f.runScheduled(1);
  assert.equal(f.state.analyzedGeneration, 4);
  assert.equal(f.state.dirtyCount, 0);
  assert.equal(f.state.scheduled, false);
  assert.equal(f.scheduled.length, 2);
  assert.equal(catalogAnalysisIsCurrent(f.state), true);
  assert.equal((await recommendations.list.handler(f.ctx, {})).length, 1);
});

test("an early automatic worker preserves the daily floor with one replacement timer", async t => {
  const time = clock(t), f = fixture();
  f.state.scheduled = false;
  f.state.lastRunAt = time.now;
  await completeScan(f);
  let actions = 0;
  f.onPhase = async () => { actions++; };
  await f.runScheduled(0); // Simulate an older timer firing before the floor.
  assert.equal(actions, 0);
  assert.equal(f.scheduled.length, 2);
  assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, time.now + DAY);
  assert.equal([...f.jobs.values()].filter(job => job.state.kind === "pending").length, 1);
  time.set(time.now + DAY);
  await f.runScheduled(1);
  assert.equal(actions, 2);
  assert.equal(f.state.scheduled, false);
});

test("manual failures retain dirty work and only opt-in workspaces queue automatic retry", async t => {
  const time = clock(t);
  for (const [handlers, automatic] of [[scans, true], [scansOff, false]]) {
    const f = fixture(2, 0, handlers);
    f.state.scheduled = false;
    await handlers.requestAnalysis.handler(f.ctx, {});
    f.onPhase = async () => { throw new Error("manual retry fixture"); };
    await f.runScheduled(0);
    assert.match(f.lastFailure, /manual retry fixture/);
    assert.equal(f.state.dirtyCount, 1);
    assert.equal(f.state.scheduled, automatic);
    assert.equal(f.state.analysisClaimed, false);
    assert.equal(f.scheduled.length, automatic ? 2 : 1);
    if (automatic) assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, time.now + DAY);
    else {
      time.set(time.now + 5 * MINUTE);
      assert.equal((await handlers.requestAnalysis.handler(f.ctx, {})).scheduled, true);
    }
  }
});

test("disabling automatic analysis cancels pending work and permits a fenced manual request", async t => {
  clock(t);
  const f = fixture();
  f.state.scheduled = false;
  await completeScan(f);
  const old = f.scheduled[0], oldFunction = f.state.analysisFunctionId;
  f.setHandlers(scansOff);
  assert.equal((await scansOff.requestAnalysis.handler(f.ctx, {})).scheduled, true);
  assert.equal(f.jobs.get(oldFunction).state.kind, "canceled");
  const current = f.state.analysisRunId;
  await scansOff.runPostScanAnalysis.handler(f.ctx, old[2]);
  await scansOff.runManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId });
  await scansOff.finishManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId, success: true, catalogGeneration: 1 });
  await scansOff.recordAnalysisComplete.handler(f.ctx, { tenantId: f.ctx.tenantId, catalogGeneration: 1, analysisRunId: old[2].analysisRunId });
  assert.equal(f.state.analysisRunId, current);
  assert.equal(f.state.scheduled, true);
  await f.runScheduled(1);
  assert.equal(f.state.scheduled, false);
  assert.equal(f.state.dirtyCount, 0);
});

test("an automatic worker disabled before claim releases its flag without discarding dirty work", async t => {
  clock(t);
  const f = fixture();
  f.state.scheduled = false;
  await completeScan(f);
  f.setHandlers(scansOff);
  await f.runScheduled(0);
  assert.equal(f.state.scheduled, false);
  assert.equal(f.state.analysisFunctionId, undefined);
  assert.equal(f.state.dirtyCount, 1);
  assert.equal(f.scheduled.length, 1);
  assert.equal((await scansOff.requestAnalysis.handler(f.ctx, {})).scheduled, true);
});

test("canceled pending manual work can be replaced and its stale completion cannot release the replacement", async t => {
  clock(t);
  const f = fixture();
  f.state.scheduled = false;
  await scans.requestAnalysis.handler(f.ctx, {});
  const old = f.scheduled[0];
  await f.ctx.scheduler.cancel(old[3]);
  assert.equal((await scans.requestAnalysis.handler(f.ctx, {})).scheduled, true);
  assert.notEqual(f.state.analysisRunId, old[2].analysisRunId);
  const current = structuredClone(f.state);
  await scans.finishManualAnalysis.handler(f.ctx, { ...old[2], success: true, catalogGeneration: 1 });
  await scans.restoreAnalysisAfterFailure.handler(f.ctx, { ...old[2], claimedDirtyCount: 100 });
  assert.deepEqual(f.state, current);
  assert.equal(await scans.captureAnalysisGeneration.handler(f.ctx, { tenantId: f.ctx.tenantId }), null);
});

test("a hard-failed claimed worker is recovered even after it consumed its dirty count", async t => {
  const time = clock(t), f = fixture(2, 1);
  f.state.scheduled = false;
  await completeScan(f);
  const job = f.jobs.get(f.state.analysisFunctionId);
  Object.assign(f.state, { analysisClaimed: true, dirtyCount: 0, lastRunAt: time.now });
  job.state = { kind: "failed" };
  await completeScan(f);
  assert.equal(f.state.dirtyCount, 1);
  assert.equal(f.state.scheduled, true);
  assert.equal(f.state.analysisClaimed, false);
  assert.equal(f.scheduled.length, 2);
  assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, time.now + DAY);
});

test("canceling an active owner cannot overlap another run, and an orphan remains repairable", async t => {
  const time = clock(t), f = fixture();
  f.state.scheduled = false;
  await scans.requestAnalysis.handler(f.ctx, {});
  const old = f.scheduled[0];
  await scans.claimManualAnalysisRun.handler(f.ctx, old[2]);
  await f.ctx.scheduler.cancel(old[3]);
  assert.equal((await scans.requestAnalysis.handler(f.ctx, {})).scheduled, false);
  time.set(time.now + 61 * MINUTE);
  assert.equal((await scans.requestAnalysis.handler(f.ctx, {})).scheduled, true);
  const current = structuredClone(f.state);
  await scans.finishManualAnalysis.handler(f.ctx, { ...old[2], success: true, catalogGeneration: 1 });
  assert.deepEqual(f.state, current);
});

function successfulSession(f, id = f.session._id) {
  const session = { ...f.session, _id: id, status: "completed", completedAt: Date.now(), analysisRequested: undefined };
  if (id === f.session._id) Object.assign(f.session, session);
  else f.tables.scanSessions.push(session);
  f.documents.set(id, id === f.session._id ? f.session : session);
  return id === f.session._id ? f.session : session;
}
function requestScanAnalysis(f, session = f.session, handlers = scansOff) {
  return handlers.requestScanAnalysis.handler(f.ctx, {
    tenantId: f.ctx.tenantId, machineId: "machines:1", sessionId: session._id,
  });
}

test("explicit completed scans analyze empty and unchanged catalogs with automatic analysis disabled", async t => {
  clock(t);
  for (const empty of [false, true]) {
    const f = fixture(0, 0, scansOff);
    f.state.scheduled = false;
    f.state.dirtyCount = 0;
    if (empty) f.tables.files.length = 0;
    successfulSession(f);
    assert.equal((await requestScanAnalysis(f)).scheduled, true);
    assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "queued");
    const calls = [];
    f.onPhase = async (reference, args) => {
      calls.push(reference);
      assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "running");
      assert.equal(args.maxFiles, 250000);
    };
    await f.runScheduled(0);
    assert.deepEqual(calls, ["runDuplicateDetection", "generateRecommendations"]);
    const status = await scansOff.analysisStatus.handler(f.ctx, {});
    assert.equal(status.status, "completed");
    assert.equal(status.catalogCurrent, true);
    assert.equal(status.error, null);
    assert.equal(status.completedAt, Date.now());
    assert.equal(f.state.scheduled, false);
    assert.equal(f.state.scanAnalysisResolvedVersion, 1);
    assert.equal((await requestScanAnalysis(f)).status, "completed");
    // A delayed receipt retry must not arm another run after catalog changes.
    f.state.catalogGeneration++;
    assert.equal((await requestScanAnalysis(f)).status, "stale");
    assert.equal(f.scheduled.length, 1);
  }
});

test("repeated unchanged scans reuse recent actual analysis without catalog reads or fabricated worker timestamps", async t => {
  const time = clock(t), f = fixture(12, 12, scansOff);
  Object.assign(f.state, { scheduled: false, dirtyCount: 0 });
  const { actions, catalogReads } = useActualAnalysisConsumers(f);
  successfulSession(f);
  await requestScanAnalysis(f);
  time.set(time.now + 1000);
  await f.runScheduled(0);
  const first = await scansOff.analysisStatus.handler(f.ctx, {});
  assert.equal(actions.length, 2);
  assert.equal(catalogReads.length, 2);
  assert.equal(first.validatedAt, first.completedAt);

  time.set(time.now + 1000);
  const secondSession = successfulSession(f, "scanSessions:2");
  const runId = f.state.analysisRunId;
  assert.equal((await scansOff.requestAnalysis.handler(f.ctx, {})).scheduled, false);
  const reused = await requestScanAnalysis(f, secondSession);
  assert.equal(reused.scheduled, false);
  assert.equal(reused.status, "completed");
  assert.match(reused.message, /reused/);
  const second = await scansOff.analysisStatus.handler(f.ctx, {});
  assert.equal(second.lastRunAt, first.lastRunAt);
  assert.equal(second.completedAt, first.completedAt);
  assert.equal(second.validatedAt, secondSession.completedAt);
  assert.equal(f.state.analysisRunId, runId);
  assert.equal(f.state.scanAnalysisResolvedVersion, 2);
  assert.equal(secondSession.analysisRequested, true);
  assert.equal(f.scheduled.length, 1);
  assert.equal(actions.length, 2);
  assert.equal(catalogReads.length, 2);
  assert.equal((await recommendations.list.handler(f.ctx, {})).length, 1);

  // Reuse must not slide the freshness window indefinitely.
  time.set(first.completedAt + 5 * MINUTE);
  const thirdSession = successfulSession(f, "scanSessions:3");
  assert.equal((await requestScanAnalysis(f, thirdSession)).scheduled, true);
  assert.equal(f.scheduled.length, 2);
  assert.equal(f.scheduled[1][0], 1000);
  // Replayed receipts never arm work even if a later catalog edit invalidates it.
  f.state.catalogGeneration++;
  assert.equal((await requestScanAnalysis(f, secondSession)).status, "queued");
  assert.equal(f.scheduled.length, 2);
});

test("changed scans coalesce during the cooldown and automatically analyze the latest generation", async t => {
  const time = clock(t), f = fixture(1, 0, scansOff);
  f.state.scheduled = false;
  const { actions, catalogReads } = useActualAnalysisConsumers(f);
  successfulSession(f);
  await requestScanAnalysis(f);
  time.set(time.now + 1000);
  await f.runScheduled(0);
  const firstStartedAt = f.state.lastRunAt;

  time.set(time.now + 1000);
  f.state.catalogGeneration++;
  f.state.dirtyCount++;
  assert.equal((await requestScanAnalysis(f, successfulSession(f, "scanSessions:2"))).scheduled, true);
  const pending = f.jobs.get(f.state.analysisFunctionId);
  assert.equal(pending.scheduledTime, firstStartedAt + 5 * MINUTE);
  assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "queued");
  assert.equal(catalogAnalysisIsCurrent(f.state), false);
  assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
  assert.equal(actions.length, 2);

  f.state.catalogGeneration++;
  f.state.dirtyCount++;
  assert.equal((await requestScanAnalysis(f, successfulSession(f, "scanSessions:3"))).scheduled, false);
  assert.equal(f.scheduled.length, 2);
  assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, pending.scheduledTime);
  time.set(pending.scheduledTime);
  await f.runScheduled(1);
  assert.equal(actions.length, 4);
  assert.equal(catalogReads.length, 4);
  assert.equal(f.state.analyzedGeneration, 3);
  assert.equal(f.state.scanAnalysisResolvedVersion, 3);
  assert.equal(f.state.scheduled, false);
  assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "completed");
});

test("new scan retries after failed analysis wait for the tenant cooldown even when the catalog was unchanged", async t => {
  const time = clock(t);
  for (const analyzedGeneration of [0, 1]) {
    const f = fixture(1, analyzedGeneration, scansOff);
    f.state.scheduled = false;
    successfulSession(f);
    await requestScanAnalysis(f);
    time.set(time.now + 1000);
    f.onPhase = async () => { throw new Error("fixture analysis failure"); };
    await f.runScheduled(0);
    assert.match(f.lastFailure, /fixture analysis failure/);
    const failedAt = f.state.lastRunAt;
    assert.equal(f.state.analysisStatus, "failed");
    assert.equal((await requestScanAnalysis(f)).status, "failed");
    assert.equal(f.scheduled.length, 1);

    time.set(time.now + 1000);
    const retry = successfulSession(f, "scanSessions:2");
    assert.equal((await requestScanAnalysis(f, retry)).scheduled, true);
    const pending = f.jobs.get(f.state.analysisFunctionId);
    assert.equal(pending.scheduledTime, failedAt + 5 * MINUTE);
    assert.equal((await requestScanAnalysis(f, retry)).scheduled, false);
    assert.equal(f.scheduled.length, 2);
    f.onPhase = async () => {};
    time.set(pending.scheduledTime);
    await f.runScheduled(1);
    assert.equal(f.state.analysisStatus, "completed");
    assert.equal(f.state.scanAnalysisResolvedVersion, 2);
  }
});

test("project delivery invalidates recent results and an unchanged scan queues fresh proxy recommendations", async t => {
  const time = clock(t), f = fixture(1, 0, scansOff);
  f.state.scheduled = false;
  useActualAnalysisConsumers(f);
  const project = addProject(f);
  Object.assign(f.live, { classification: "PROXY", projectId: project._id, path: "/review/04_PROXIES/proxy.mov" });
  successfulSession(f);
  await requestScanAnalysis(f);
  time.set(time.now + 1000);
  await f.runScheduled(0);
  assert.equal((await recommendations.list.handler(f.ctx, {})).length, 0);
  const firstStartedAt = f.state.lastRunAt;

  await projects.updateStatus.handler(f.ctx, { projectId: project._id, status: "delivered" });
  assert.equal(f.state.catalogGeneration, 2);
  assert.equal(catalogAnalysisIsCurrent(f.state), false);
  assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "stale");
  // An identical status write does not invalidate the same inputs twice.
  await projects.updateStatus.handler(f.ctx, { projectId: project._id, status: "delivered" });
  assert.equal(f.state.catalogGeneration, 2);

  time.set(time.now + 1000);
  assert.equal((await requestScanAnalysis(f, successfulSession(f, "scanSessions:2"))).scheduled, true);
  assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, firstStartedAt + 5 * MINUTE);
  time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
  await f.runScheduled(1);
  assert.equal(f.state.analyzedGeneration, 2);
  assert.ok((await recommendations.list.handler(f.ctx, {})).some(rec => rec.type === "delete_proxies"));
});

test("cleanup rule changes invalidate cached suggestions while retention and identical rules preserve them", async t => {
  const time = clock(t), f = fixture(1, 0, scansOff);
  f.state.scheduled = false;
  useActualAnalysisConsumers(f);
  successfulSession(f);
  await requestScanAnalysis(f);
  time.set(time.now + 1000);
  await f.runScheduled(0);
  assert.ok((await recommendations.list.handler(f.ctx, {})).some(rec => rec.type === "delete_cache"));
  const firstStartedAt = f.state.lastRunAt;

  await settings.update.handler(f.ctx, { retentionDays: 21 });
  await settings.update.handler(f.ctx, { cleanupRules: { ...settings.DEFAULT_CLEANUP_RULES } });
  assert.equal(f.state.catalogGeneration, 1);
  assert.equal(catalogAnalysisIsCurrent(f.state), true);
  await settings.update.handler(f.ctx, { cleanupRules: { ...settings.DEFAULT_CLEANUP_RULES, cacheDelete: false } });
  assert.equal(f.state.catalogGeneration, 2);
  assert.equal(catalogAnalysisIsCurrent(f.state), false);
  assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);

  time.set(time.now + 1000);
  assert.equal((await requestScanAnalysis(f, successfulSession(f, "scanSessions:2"))).scheduled, true);
  assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, firstStartedAt + 5 * MINUTE);
  time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
  await f.runScheduled(1);
  assert.equal(f.state.analyzedGeneration, 2);
  assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
  await settings.update.handler(f.ctx, { cleanupRules: { ...settings.DEFAULT_CLEANUP_RULES, cacheDelete: false, proxyDelete: false } });
  assert.equal(f.state.catalogGeneration, 3);
});

test("project creation and health changes fence analysis without invalidating unrelated statistics", async () => {
  for (const missingState of [false, true]) {
    const f = fixture(8, 8, scansOff);
    Object.assign(f.state, { dirtyCount: 0, scheduled: false });
    if (missingState) {
      f.tables.analysisState.length = 0;
      f.documents.delete(f.state._id);
    }
    const projectId = await projects.create.handler(f.ctx, {
      name: "New project", client: "QA", ownerId: "qa", status: "delivered", tier: "hot",
    });
    const state = f.tables.analysisState[0];
    assert.equal(state.catalogGeneration, missingState ? 1 : 9);
    assert.equal(state.dirtyCount, 1);
    assert.equal(catalogAnalysisIsCurrent(state), false);
    assert.ok(f.documents.has(projectId));
    assert.equal(f.reads.includes("files"), false);
  }

  const f = fixture(8, 8, scansOff), project = addProject(f, { status: "delivered" });
  Object.assign(f.state, { dirtyCount: 0, scheduled: false });
  const stats = { projectId: project._id, totalBytes: 100, duplicateBytes: 20, safeCleanupBytes: 30, riskyBytes: 5, storageHealthScore: 50 };
  await projects.updateStats.handler(f.ctx, stats);
  assert.equal(f.state.catalogGeneration, 8);
  await projects.updateStats.handler(f.ctx, { ...stats, storageHealthScore: 80 });
  assert.equal(f.state.catalogGeneration, 9);
  assert.equal(f.state.dirtyCount, 1);
});

test("in-flight analysis cannot publish over project or cleanup rule changes and follows up after cooldown", async t => {
  const time = clock(t);
  for (const change of ["project", "rules"]) {
    const f = fixture(5, 4, scansOff);
    f.state.scheduled = false;
    const project = addProject(f);
    successfulSession(f);
    await requestScanAnalysis(f);
    time.set(time.now + 1000);
    f.onPhase = async reference => {
      if (reference !== "generateRecommendations") return;
      if (change === "project") await projects.updateStatus.handler(f.ctx, { projectId: project._id, status: "delivered" });
      else await settings.update.handler(f.ctx, { cleanupRules: { ...settings.DEFAULT_CLEANUP_RULES, proxyDelete: false } });
    };
    await f.runScheduled(0);
    assert.equal(f.state.catalogGeneration, 6);
    assert.equal(f.state.analyzedGeneration, 4);
    assert.equal(catalogAnalysisIsCurrent(f.state), false);
    assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
    assert.equal(f.state.scanAnalysisFollowUps, 0);
    assert.equal(f.scheduled.length, 2);
    assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, f.state.lastRunAt + 5 * MINUTE);
    f.onPhase = async () => {};
    time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
    await f.runScheduled(1);
    assert.equal(f.state.analyzedGeneration, 6);
    assert.equal(f.state.scheduled, false);
    assert.equal(f.scheduled.length, 2);
  }
});

test("scan analysis rejects unknown, foreign, other-machine and unfinished scan receipts", async () => {
  for (const patch of [{ _id: "scanSessions:missing" }, { tenantId: "tenant-other" }, { machineId: "machines:other" },
    { status: "failed" }, { status: "partial" }, { status: "running" }]) {
    const f = fixture(1, 0, scansOff);
    f.state.scheduled = false;
    successfulSession(f);
    const args = { sessionId: f.session._id, tenantId: f.ctx.tenantId, machineId: "machines:1" };
    if (patch._id) args.sessionId = patch._id;
    else Object.assign(f.session, patch);
    await assert.rejects(scansOff.requestScanAnalysis.handler(f.ctx, args), /Unknown scan|successfully completed/);
    assert.equal(f.session.analysisRequested, undefined);
    assert.equal(f.scheduled.length, 0);
  }
});

test("concurrent completed roots share one pending or current-generation running analyzer", async t => {
  clock(t);
  for (const active of [false, true]) {
    const f = fixture(2, 0, scansOff);
    f.state.scheduled = false;
    successfulSession(f);
    const other = successfulSession(f, "scanSessions:2");
    assert.equal((await requestScanAnalysis(f)).scheduled, true);
    if (!active) assert.equal((await requestScanAnalysis(f, other)).scheduled, false);
    else f.onPhase = async reference => {
      if (reference === "runDuplicateDetection") assert.equal((await requestScanAnalysis(f, other)).status, "running");
    };
    await f.runScheduled(0);
    assert.equal(f.state.scanAnalysisRequestVersion, 2);
    assert.equal(f.state.scanAnalysisResolvedVersion, 2);
    assert.equal(f.state.scheduled, false);
    assert.equal(f.scheduled.length, 1);
  }
});

test("catalog changes during explicit analysis get one bounded follow-up without another scan", async t => {
  const time = clock(t);
  const f = fixture(3, 0, scansOff);
  f.state.scheduled = false;
  successfulSession(f);
  await requestScanAnalysis(f);
  f.onPhase = async reference => {
    if (reference !== "runDuplicateDetection") return;
    f.state.catalogGeneration++;
    f.state.dirtyCount++;
    const other = successfulSession(f, "scanSessions:2");
    assert.equal((await requestScanAnalysis(f, other)).scheduled, false);
  };
  await f.runScheduled(0);
  assert.equal(f.scheduled.length, 2);
  assert.equal(f.scheduled[1][1], "runManualAnalysis");
  assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, f.state.lastRunAt + 5 * MINUTE);
  assert.equal(f.state.scanAnalysisFollowUps, 0);
  assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "queued");
  assert.equal(catalogAnalysisIsCurrent(f.state), false);
  f.onPhase = async () => {};
  time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
  await f.runScheduled(1);
  assert.equal(f.state.analyzedGeneration, 4);
  assert.equal(f.state.scanAnalysisResolvedVersion, 2);
  assert.equal(f.state.scheduled, false);
  assert.equal(f.scheduled.length, 2);
});

test("continuous catalog churn stops explicit follow-ups with a visible generation failure", async t => {
  clock(t);
  for (const handlers of [scansOff, scans]) {
    const f = fixture(1, 0, handlers);
    f.state.scheduled = false;
    successfulSession(f);
    await requestScanAnalysis(f, f.session, handlers);
    f.onPhase = async reference => { if (reference === "runDuplicateDetection") { f.state.catalogGeneration++; f.state.dirtyCount++; } };
    await f.runScheduled(0);
    await f.runScheduled(1);
    assert.equal(f.scheduled.length, 2);
    assert.equal(f.state.scheduled, false);
    const status = await handlers.analysisStatus.handler(f.ctx, {});
    assert.equal(status.status, "failed");
    assert.equal(status.catalogCurrent, false);
    assert.match(status.error, /catalog changed/i);
    assert.equal((await requestScanAnalysis(f, f.session, handlers)).status, "failed");
    assert.equal(f.scheduled.length, 2);
  }
});

test("oversized explicit analysis fails visibly without unbounded automatic retries", async t => {
  clock(t);
  for (const handlers of [scansOff, scans]) {
    const f = fixture(1, 0, handlers);
    f.state.scheduled = false;
    successfulSession(f);
    await requestScanAnalysis(f, f.session, handlers);
    const mutation = f.ctx.runMutation;
    f.ctx.runMutation = async (reference, args) => {
      const result = await mutation(reference, args);
      if (reference === "startWorkspace") {
        f.documents.get(result._id).filesRead = 250000;
        result.filesRead = 250000;
      }
      return result;
    };
    f.onPhase = async (_reference, args) => {
      assert.equal(args.maxFiles, 250000);
      return;
    };
    await f.runScheduled(0);
    assert.match(f.lastFailure, /exceeds the explicit analysis limit/);
    const status = await handlers.analysisStatus.handler(f.ctx, {});
    assert.equal(status.status, "failed");
    assert.match(status.error, /250000/);
    assert.equal(f.state.scheduled, false);
    assert.equal(f.scheduled.length, 1);
    assert.equal(f.state.scanAnalysisResolvedVersion, 1);
    assert.equal(catalogAnalysisIsCurrent(f.state), false);
    assert.equal((await requestScanAnalysis(f, f.session, handlers)).status, "failed");
    assert.equal(f.scheduled.length, 1);
  }
});

test("explicit scan analysis replaces a pending daily timer and fences its stale completion", async t => {
  const time = clock(t), f = fixture(1, 0, scans);
  f.state.scheduled = false;
  f.state.lastRunAt = time.now;
  await completeScan(f);
  const old = f.scheduled[0];
  successfulSession(f);
  assert.equal((await requestScanAnalysis(f, f.session, scans)).scheduled, true);
  assert.equal(f.jobs.get(old[3]).state.kind, "canceled");
  assert.equal(f.scheduled[1][1], "runManualAnalysis");
  const state = structuredClone(f.state);
  await scans.recordAnalysisComplete.handler(f.ctx, { ...old[2], catalogGeneration: 1 });
  assert.deepEqual(f.state, state);
  const calls = [];
  f.onPhase = async (reference, args) => { calls.push(reference); assert.equal(args.maxFiles, 250000); };
  await f.runScheduled(1);
  assert.equal(f.state.scheduled, false);
  assert.deepEqual(calls, ["runDuplicateDetection", "generateRecommendations"]);
  assert.equal(f.scheduled.length, 2);
});

test("analysis status exposes stopped and missing scheduler owners without mutating state", async t => {
  clock(t);
  for (const kind of ["failed", "canceled", "success", "missing"]) {
    const f = fixture(1, 0, scansOff);
    f.state.scheduled = false;
    successfulSession(f);
    await requestScanAnalysis(f);
    if (kind === "missing") f.jobs.delete(f.state.analysisFunctionId);
    else f.jobs.get(f.state.analysisFunctionId).state = { kind };
    const before = structuredClone(f.state);
    const status = await scansOff.analysisStatus.handler(f.ctx, {});
    assert.equal(status.status, "failed");
    assert.equal(status.catalogCurrent, false);
    assert.match(status.error, /worker stopped/);
    assert.deepEqual(f.state, before);
  }
});

test("a first empty scan creates its bounded analysis state without requiring existing catalog rows", async t => {
  clock(t);
  const f = fixture(0, 0, scansOff);
  f.tables.analysisState.length = 0;
  f.documents.delete(f.state._id);
  f.tables.files.length = 0;
  successfulSession(f);
  assert.equal((await requestScanAnalysis(f)).status, "queued");
  await f.runScheduled(0);
  const status = await scansOff.analysisStatus.handler(f.ctx, {});
  assert.equal(status.status, "completed");
  assert.equal(status.catalogCurrent, true);
  assert.equal(f.scheduled.length, 1);
});

test("releasing a disabled legacy automatic owner preserves a pending explicit scan intent", async t => {
  clock(t);
  const f = fixture(1, 0, scansOff);
  Object.assign(f.state, { scanAnalysisRequestVersion: 1, scanAnalysisFollowUps: 1 });
  assert.equal((await scansOff.claimAnalysisRun.handler(f.ctx, { tenantId: f.ctx.tenantId })).shouldRun, false);
  assert.equal(f.scheduled.length, 1);
  assert.equal(f.scheduled[0][1], "runManualAnalysis");
  await f.runScheduled(0);
  assert.equal(f.state.scheduled, false);
  assert.equal(f.state.scanAnalysisResolvedVersion, 1);
});

// Restore-triggered analysis: the trusted helper called by a confirmed restore.
const requestRestoreAnalysis = (f, handlers = scansOff) => handlers.requestRestoreAnalysis(f.ctx, f.ctx.tenantId);
const pendingJobs = f => [...f.jobs.values()].filter(job => job.state.kind === "pending" && job.name !== "scans:discardWorkspace");

test("restore analysis creates absent or legacy state and analyzes after the cooldown with automatic analysis on or off", async t => {
  const time = clock(t);
  for (const handlers of [scansOff, scans]) for (const legacy of [false, true]) {
    const f = fixture(0, 0, handlers);
    if (legacy) {
      Object.assign(f.state, { scheduled: false, dirtyCount: 0, lastRunAt: time.now - MINUTE });
      delete f.state.catalogGeneration;
      delete f.state.analyzedGeneration;
    } else {
      f.tables.analysisState.length = 0;
      f.documents.delete(f.state._id);
    }
    await requestRestoreAnalysis(f, handlers);
    const state = f.tables.analysisState[0];
    assert.equal(state.catalogGeneration, 1);
    assert.equal(state.dirtyCount, 1);
    assert.equal(state.restoreAnalysisRequestVersion, 1);
    assert.equal(state.restoreAnalysisFollowUps, 1);
    assert.equal(state.analysisMode, "restore");
    assert.equal(state.analysisRunId, 1);
    assert.equal(f.scheduled.length, 1);
    assert.equal(f.scheduled[0][1], "runManualAnalysis");
    assert.deepEqual(f.scheduled[0][2], { tenantId: f.ctx.tenantId, analysisRunId: 1 });
    const job = f.jobs.get(state.analysisFunctionId);
    assert.equal(job.scheduledTime, legacy ? time.now + 4 * MINUTE : time.now + 1000);
    const queued = await handlers.analysisStatus.handler(f.ctx, {});
    assert.equal(queued.status, "queued");
    assert.equal(queued.catalogCurrent, false);
    assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
    time.set(job.scheduledTime);
    const calls = [];
    f.onPhase = async (reference, args) => { calls.push(reference); assert.equal(args.maxFiles, 250000); };
    await f.runScheduled(0);
    assert.deepEqual(calls, ["runDuplicateDetection", "generateRecommendations"]);
    assert.equal(state.analyzedGeneration, 1);
    assert.equal(state.restoreAnalysisResolvedVersion, 1);
    assert.equal(state.scheduled, false);
    assert.equal(f.scheduled.length, 1, "A published restore analysis queues no automatic retry.");
    const completed = await handlers.analysisStatus.handler(f.ctx, {});
    assert.equal(completed.status, "completed");
    assert.equal(completed.catalogCurrent, true);
  }
});

test("restore analysis waits exactly for the explicit cooldown boundary", async t => {
  const time = clock(t);
  for (const [lastRunAgo, delay] of [[0, 5 * MINUTE], [MINUTE, 4 * MINUTE], [5 * MINUTE - 1, 1000], [5 * MINUTE, 1000], [DAY, 1000]]) {
    const f = fixture(2, 2, scansOff);
    Object.assign(f.state, { scheduled: false, dirtyCount: 0, lastRunAt: time.now - lastRunAgo });
    await requestRestoreAnalysis(f);
    assert.equal(f.scheduled[0][0], delay, `last run ${lastRunAgo}ms ago`);
    assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, time.now + delay);
  }
});

test("many restores and an explicit scan share one pending worker until it publishes", async t => {
  const time = clock(t), f = fixture(3, 3, scansOff);
  Object.assign(f.state, { scheduled: false, dirtyCount: 0, lastRunAt: time.now - 2 * MINUTE });
  const deadline = f.state.lastRunAt + 5 * MINUTE;
  for (let i = 0; i < 3; i++) {
    await requestRestoreAnalysis(f);
    time.set(time.now + 1000);
  }
  successfulSession(f);
  assert.equal((await requestScanAnalysis(f)).scheduled, false);
  const manual = await scansOff.requestAnalysis.handler(f.ctx, {});
  assert.equal(manual.scheduled, false);
  assert.match(manual.message, /already queued or running/);
  assert.equal(f.scheduled.length, 1);
  assert.equal(pendingJobs(f).length, 1, JSON.stringify(pendingJobs(f).map(job => ({ name: job.name, args: job.args }))));
  assert.equal(f.state.analysisRunId, 1);
  assert.equal(f.state.restoreAnalysisRequestVersion, 3);
  assert.equal(f.state.scanAnalysisRequestVersion, 1);
  assert.equal(f.state.catalogGeneration, 6);
  assert.equal(f.state.dirtyCount, 3);
  assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, deadline);
  time.set(deadline);
  await f.runScheduled(0);
  assert.equal(f.state.analyzedGeneration, 6);
  assert.equal(f.state.dirtyCount, 0);
  assert.equal(f.state.restoreAnalysisResolvedVersion, 3);
  assert.equal(f.state.scanAnalysisResolvedVersion, 1);
  assert.equal(f.state.scheduled, false);
  assert.equal(f.scheduled.length, 1);
});

test("a pending daily timer is promoted to one explicit restore worker and its late completion is fenced", async t => {
  const time = clock(t);
  for (const handlers of [scans, scansOff]) {
    const f = fixture(1, 0, scans);
    f.state.scheduled = false;
    f.state.lastRunAt = time.now;
    await completeScan(f);
    const old = f.scheduled[0];
    assert.equal(f.jobs.get(old[3]).scheduledTime, time.now + DAY);
    f.setHandlers(handlers);
    await requestRestoreAnalysis(f, handlers);
    assert.equal(f.jobs.get(old[3]).state.kind, "canceled");
    assert.equal(f.scheduled.length, 2);
    assert.equal(f.scheduled[1][1], "runManualAnalysis");
    assert.equal(f.state.analysisRunId, old[2].analysisRunId + 1);
    assert.equal(f.state.analysisMode, "restore");
    assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, f.state.lastRunAt + 5 * MINUTE);
    assert.equal(pendingJobs(f).length, 1, JSON.stringify(pendingJobs(f).map(job => ({ name: job.name, args: job.args }))));
    const state = structuredClone(f.state);
    await handlers.recordAnalysisComplete.handler(f.ctx, { ...old[2], catalogGeneration: 2 });
    await handlers.restoreAnalysisAfterFailure.handler(f.ctx, { ...old[2], claimedDirtyCount: 10 });
    assert.deepEqual(f.state, state);
    time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
    await f.runScheduled(1);
    assert.equal(f.state.analyzedGeneration, 2);
    assert.equal(f.state.restoreAnalysisResolvedVersion, 1);
    assert.equal(f.state.scheduled, false);
    assert.equal(f.scheduled.length, 2);
    time.set(time.now + DAY);
  }
});

test("a restore during a claimed older-generation run gets one follow-up that publishes the restored catalog", async t => {
  const time = clock(t);
  for (const kind of ["manual", "automatic"]) {
    const handlers = kind === "automatic" ? scans : scansOff;
    const f = fixture(2, 0, handlers);
    Object.assign(f.state, { scheduled: false, lastRunAt: 0 });
    if (kind === "manual") await scansOff.requestAnalysis.handler(f.ctx, {});
    else await completeScan(f, scans);
    const first = f.scheduled[0];
    const runId = f.state.analysisRunId;
    time.set(f.jobs.get(first[3]).scheduledTime);
    f.onPhase = async reference => {
      if (reference !== "runDuplicateDetection") return;
      assert.equal(f.state.analysisClaimed, true);
      await requestRestoreAnalysis(f, handlers);
      // The claimed owner is never replaced while its code can still run.
      assert.equal(f.scheduled.length, 1);
      assert.equal(f.state.analysisRunId, runId);
      assert.equal(f.state.catalogGeneration, 3);
    };
    await f.runScheduled(0);
    assert.equal(f.state.analyzedGeneration, 0, `${kind}: the pre-restore snapshot must not publish`);
    assert.deepEqual(await recommendations.list.handler(f.ctx, {}), []);
    assert.equal(f.scheduled.length, 2);
    assert.equal(f.scheduled[1][1], "runManualAnalysis");
    assert.equal(f.state.analysisMode, "restore");
    assert.equal(f.state.restoreAnalysisFollowUps, 0);
    assert.equal(f.state.restoreAnalysisResolvedVersion, undefined);
    assert.equal(f.jobs.get(f.state.analysisFunctionId).scheduledTime, f.state.lastRunAt + 5 * MINUTE);
    assert.equal((await handlers.analysisStatus.handler(f.ctx, {})).status, "queued");
    f.onPhase = async () => {};
    time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
    await f.runScheduled(1);
    assert.equal(f.state.analyzedGeneration, 3);
    assert.equal(f.state.restoreAnalysisResolvedVersion, 1);
    assert.equal(f.state.scheduled, false);
    assert.equal(f.scheduled.length, 2);
    assert.equal((await recommendations.list.handler(f.ctx, {})).length, 1);
  }
});

test("canceled pending work is replaced by a restore and its stale completion cannot settle or release the replacement", async t => {
  clock(t);
  const f = fixture(1, 0, scansOff);
  f.state.scheduled = false;
  await scansOff.requestAnalysis.handler(f.ctx, {});
  const old = f.scheduled[0];
  await f.ctx.scheduler.cancel(old[3]);
  await requestRestoreAnalysis(f);
  assert.equal(f.scheduled.length, 2);
  assert.notEqual(f.state.analysisRunId, old[2].analysisRunId);
  const current = structuredClone(f.state);
  await scansOff.finishManualAnalysis.handler(f.ctx, { ...old[2], success: true, catalogGeneration: 2 });
  await scansOff.restoreAnalysisAfterFailure.handler(f.ctx, { ...old[2], claimedDirtyCount: 100 });
  assert.deepEqual(f.state, current);
  assert.equal(await scansOff.captureAnalysisGeneration.handler(f.ctx, old[2]), null);
  assert.equal(f.state.restoreAnalysisResolvedVersion, undefined);
});

test("simultaneous scan and restore intents consume one shared follow-up and then settle the generation failure", async t => {
  const time = clock(t), f = fixture(1, 0, scansOff);
  f.state.scheduled = false;
  successfulSession(f);
  await requestScanAnalysis(f);
  let runs = 0;
  f.onPhase = async reference => {
    if (reference !== "runDuplicateDetection") return;
    if (runs++ === 0) await requestRestoreAnalysis(f);
    else { f.state.catalogGeneration++; f.state.dirtyCount++; }
  };
  time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
  await f.runScheduled(0);
  assert.equal(f.scheduled.length, 2);
  assert.equal(pendingJobs(f).length, 1, JSON.stringify(pendingJobs(f).map(job => ({ name: job.name, args: job.args }))));
  assert.equal(f.state.scanAnalysisFollowUps, 0);
  assert.equal(f.state.restoreAnalysisFollowUps, 0);
  assert.equal(f.state.analysisMode, "restore");
  time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
  await f.runScheduled(1);
  assert.equal(f.scheduled.length, 2, "Exhausted shared budgets stop without another follow-up.");
  assert.equal(f.state.scheduled, false);
  assert.equal(f.state.scanAnalysisResolvedVersion, 1);
  assert.equal(f.state.restoreAnalysisResolvedVersion, 1);
  const status = await scansOff.analysisStatus.handler(f.ctx, {});
  assert.equal(status.status, "failed");
  assert.equal(status.catalogCurrent, false);
  assert.match(status.error, /catalog changed/i);
  // A new distinct restore receives its own request and budget.
  await requestRestoreAnalysis(f);
  assert.equal(f.state.restoreAnalysisRequestVersion, 2);
  assert.equal(f.state.restoreAnalysisFollowUps, 1);
  assert.equal(f.scheduled.length, 3);
});

test("failed and oversized restore analysis report failure without automatic retry loops", async t => {
  const time = clock(t);
  for (const handlers of [scansOff, scans]) for (const oversized of [false, true]) {
    const f = fixture(1, 1, handlers);
    Object.assign(f.state, { scheduled: false, dirtyCount: 0 });
    await requestRestoreAnalysis(f, handlers);
    if (oversized) {
      const mutation = f.ctx.runMutation;
      f.ctx.runMutation = async (reference, args) => {
        const result = await mutation(reference, args);
        if (reference === "startWorkspace") {
          f.documents.get(result._id).filesRead = 250000;
          result.filesRead = 250000;
        }
        return result;
      };
      f.onPhase = async () => {};
    } else f.onPhase = async () => { throw new Error("restore analysis fixture failure"); };
    time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
    await f.runScheduled(0);
    assert.match(f.lastFailure, oversized ? /exceeds the explicit analysis limit/ : /fixture failure/);
    const status = await handlers.analysisStatus.handler(f.ctx, {});
    assert.equal(status.status, "failed");
    assert.match(status.error, oversized ? /250000/ : /fixture failure/);
    assert.equal(status.catalogCurrent, false);
    assert.equal(f.state.scheduled, false);
    assert.equal(f.state.restoreAnalysisResolvedVersion, 1);
    assert.equal(f.scheduled.length, 1);
    assert.equal(f.state.dirtyCount, 1);
  }
});

test("a stopped restore worker is recovered by the next restore while a canceled claimed owner stays fenced", async t => {
  const time = clock(t);
  const f = fixture(1, 1, scansOff);
  Object.assign(f.state, { scheduled: false, dirtyCount: 0 });
  await requestRestoreAnalysis(f);
  f.jobs.get(f.state.analysisFunctionId).state = { kind: "failed" };
  assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "failed");
  await requestRestoreAnalysis(f);
  assert.equal(f.state.restoreAnalysisResolvedVersion, 1, "The stopped worker's request is settled, not silently dropped.");
  assert.equal(f.state.restoreAnalysisRequestVersion, 2);
  assert.equal(f.scheduled.length, 2);
  assert.equal(f.state.analysisRunId, 2);

  // A claimed owner that was canceled may still be running: never overlap it.
  await scansOff.claimManualAnalysisRun.handler(f.ctx, f.scheduled[1][2]);
  await f.ctx.scheduler.cancel(f.scheduled[1][3]);
  await requestRestoreAnalysis(f);
  assert.equal(f.scheduled.length, 2);
  assert.equal(f.state.restoreAnalysisRequestVersion, 3);
  assert.equal(f.state.analysisRunId, 2);
  // Its late completion is stale and spends the one follow-up for the restores.
  await scansOff.finishManualAnalysis.handler(f.ctx, { ...f.scheduled[1][2], success: true, catalogGeneration: 3 });
  assert.equal(f.scheduled.length, 3);
  time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
  await f.runScheduled(2);
  assert.equal(f.state.analyzedGeneration, 4);
  assert.equal(f.state.restoreAnalysisResolvedVersion, 3);
  assert.equal(f.state.scheduled, false);
  assert.equal(f.scheduled.length, 3);
});


test("a generation fence stopping real bounded collection keeps exactly one explicit follow-up", async t => {
  const time = clock(t);
  for (const intent of ["scan", "restore"]) {
    const f = fixture(3, 2, scansOff);
    f.state.scheduled = false;
    successfulSession(f);
    if (intent === "scan") await requestScanAnalysis(f);
    else await requestRestoreAnalysis(f);
    const expectedGeneration = f.state.catalogGeneration + 1;
    useActualAnalysisConsumers(f);
    const mutate = f.ctx.runMutation;
    let changed = false;
    f.ctx.runMutation = async (reference, args) => {
      if (reference === "collectDuplicatePage" && !changed) {
        changed = true;
        f.state.catalogGeneration++;
        f.state.dirtyCount++;
      }
      return mutate(reference, args);
    };
    await f.runScheduled(0);
    assert.match(f.lastFailure, /catalog changed/);
    assert.equal(f.scheduled.length, 2);
    assert.equal(f.state.analysisStatus, "queued");
    assert.equal(f.state[`${intent}AnalysisFollowUps`], 0);
    assert.equal(f.state[`${intent}AnalysisResolvedVersion`] ?? 0, 0);
    time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
    await f.runScheduled(1);
    assert.equal(f.state.analysisStatus, "completed");
    assert.equal(f.state.analyzedGeneration, expectedGeneration);
    assert.equal(f.state[`${intent}AnalysisResolvedVersion`], 1);
    assert.equal(f.scheduled.length, 2);
  }
});


test("a scan joining an automatic analyzer gets one explicit follow-up after a generation fence", async t => {
  const time = clock(t), f = fixture(3, 2, scans);
  f.state.scheduled = false;
  await completeScan(f);
  useActualAnalysisConsumers(f, scans);
  const mutate = f.ctx.runMutation;
  let changed = false;
  f.ctx.runMutation = async (reference, args) => {
    if (reference === "collectDuplicatePage" && !changed) {
      changed = true;
      f.state.catalogGeneration++;
      f.state.dirtyCount++;
      const session = successfulSession(f, "scanSessions:2");
      assert.equal((await requestScanAnalysis(f, session, scans)).status, "running");
    }
    return mutate(reference, args);
  };
  await f.runScheduled(0);
    assert.match(f.lastFailure, /catalog changed/);
  assert.equal(f.scheduled.length, 2);
  assert.equal(f.state.analysisMode, "scan");
  assert.equal(f.state.scanAnalysisFollowUps, 0);
  time.set(f.jobs.get(f.state.analysisFunctionId).scheduledTime);
  await f.runScheduled(1);
  assert.equal(f.state.analyzedGeneration, 4);
  assert.equal(f.state.scanAnalysisResolvedVersion, 1);
  assert.equal(f.state.analysisStatus, "completed");
  assert.equal(f.scheduled.length, 2);
});

// These regressions stop between real page checkpoints. The earlier tests
// drain a complete queued run to retain their catalog/follow-up assertions.
async function beginDurableFixture(f, handlers = scansOff) {
  await handlers.runManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId });
  assert.ok(f.state.analysisCheckpoint);
  return f.continuations[0];
}
async function advanceFixture(f, entry = f.continuations.at(-1)) {
  return f.runJob(entry);
}

test("durable checkpoint finishers never cancel their pending scheduled mutation", async t => {
  for (const automatic of [false, true]) for (const failure of [false, true]) await t.test(
    `${automatic ? "automatic" : "manual"} ${failure ? "expected page failure" : "success"}`,
    async () => {
      const handlers = automatic ? scans : scansOff, f = fixture(3, 2, handlers);
      if (failure) f.onPhase = async () => { throw new Error("expected checkpoint failure"); };
      if (automatic) await handlers.runPostScanAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId });
      else await handlers.runManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId });
      const first = f.continuations[0];
      assert.equal(f.jobs.get(first[3]).state.kind, "pending");
      await assert.doesNotReject(f.drain());
      assert.deepEqual(f.canceled, [], "A verified terminal checkpoint must not cancel its own pending scheduler row");
      assert.equal(f.jobs.get(first[3]).state.kind, "success", "Expected failures commit their recorded failure rather than aborting the mutation");
      if (!failure) assert.equal(f.state.analysisStatus, "completed");
      else {
        assert.match(f.lastFailure, /expected checkpoint failure/);
        assert.equal(f.state.analysisCheckpoint, undefined);
        if (automatic) {
          assert.equal(f.state.analysisStatus, "queued");
          assert.equal(f.scheduled.length, 1);
          assert.equal(f.jobs.get(f.state.analysisFunctionId).state.kind, "pending", "The bounded automatic retry remains executable");
          assert.equal(f.state.dirtyCount, 1);
        } else assert.equal(f.state.analysisStatus, "failed");
      }
    });
});

test("durable stale-generation handoff schedules its bounded follow-up without self-canceling", async () => {
  const f = fixture(3, 2, scansOff);
  Object.assign(f.state, { analysisMode: "scan", scanAnalysisRequestVersion: 1, scanAnalysisResolvedVersion: 0, scanAnalysisFollowUps: 1 });
  await beginDurableFixture(f);
  const old = f.continuations[0];
  f.onPhase = async () => { f.state.catalogGeneration++; f.state.dirtyCount++; };
  await assert.doesNotReject(f.drain());
  assert.match(f.lastFailure, /catalog changed/);
  assert.equal(f.jobs.get(old[3]).state.kind, "success");
  assert.deepEqual(f.canceled, []);
  assert.equal(f.scheduled.length, 1);
  assert.equal(f.state.scanAnalysisFollowUps, 0);
  assert.equal(f.jobs.get(f.state.analysisFunctionId).state.kind, "pending");
  f.onPhase = undefined;
  await f.runScheduled(0);
  assert.equal(f.state.analysisStatus, "completed");
  assert.equal(f.state.analyzedGeneration, 4);
  assert.equal(f.state.scanAnalysisResolvedVersion, 1);
});

test("external legacy completion still cancels its pending owner", async () => {
  const f = fixture(3, 2, scansOff);
  const id = await f.ctx.scheduler.runAfter(0, "runManualAnalysis", { tenantId: f.ctx.tenantId, analysisRunId: 7 });
  Object.assign(f.state, { analysisRunId: 7, analysisFunctionId: id });
  await scansOff.finishManualAnalysis.handler(f.ctx, { tenantId: f.ctx.tenantId, analysisRunId: 7, catalogGeneration: 3, success: true });
  assert.deepEqual(f.canceled, [id]);
  assert.equal(f.jobs.get(id).state.kind, "canceled");
  assert.equal(f.state.analysisStatus, "completed");
});

test("durable pages transfer their owner atomically, and duplicate delivery cannot advance twice", async () => {
  const f = fixture(3, 2, scansOff);
  const first = await beginDurableFixture(f);
  const deadline = f.state.analysisCheckpoint.deadline;
  await advanceFixture(f, first);
  const work = f.documents.get(f.state.analysisCheckpoint.workspaceId);
  assert.equal(work.ownerFunctionId, f.state.analysisFunctionId);
  assert.notEqual(f.state.analysisFunctionId, first[3]);
  assert.equal(work.filesRead, 1);
  const before = structuredClone([...f.documents]), scheduled = f.continuations.length;
  assert.deepEqual(await analysisRunner.advance.handler(f.ctx, first[2]), { ignored: true });
  assert.deepEqual([...f.documents], before);
  assert.equal(f.continuations.length, scheduled);
  assert.equal(f.state.analysisCheckpoint.deadline, deadline);
  await f.drain();
  assert.equal(f.state.analysisStatus, "completed");
});

test("a completed starter does not look stopped while its current page worker is pending", async () => {
  const f = fixture(3, 2, scansOff);
  f.state.scheduled = false;
  await scansOff.requestAnalysis.handler(f.ctx, {});
  const starter = f.scheduled[0];
  f.jobs.get(starter[3]).state = { kind: "inProgress" };
  await scansOff.runManualAnalysis.handler(f.ctx, starter[2]);
  f.jobs.get(starter[3]).state = { kind: "success" };
  assert.notEqual(f.state.analysisFunctionId, starter[3]);
  assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "running");
  assert.match((await scansOff.requestAnalysis.handler(f.ctx, {})).message, /already queued or running/);
  await f.drain();
  assert.equal(f.state.analysisStatus, "completed");
});

test("legacy completion, failure and standalone actions cannot settle or reuse a durable owner", async () => {
  const f = fixture(3, 2, scansOff);
  await beginDurableFixture(f);
  await advanceFixture(f);
  const args = { tenantId: f.ctx.tenantId, analysisRunId: f.state.analysisRunId, catalogGeneration: 3 };
  const before = structuredClone([...f.documents]);
  await scansOff.finishManualAnalysis.handler(f.ctx, { ...args, success: true });
  await scansOff.finishManualAnalysis.handler(f.ctx, { ...args, success: false, error: "delayed predecessor error" });
  await scansOff.recordAnalysisComplete.handler(f.ctx, args);
  await scansOff.restoreAnalysisAfterFailure.handler(f.ctx, { ...args, claimedDirtyCount: 100, error: "old automatic worker" });
  await assert.rejects(duplicates.runDuplicateDetection.handler(f.ctx, { tenantId: args.tenantId,
    analysisRunId: args.analysisRunId, generation: 3 }), /durable analysis owner/);
  assert.deepEqual([...f.documents], before);
  await f.drain();
  assert.equal(f.state.analysisStatus, "completed");
});

test("a canceled durable worker recovers through cooldown and cannot leave an obsolete approval fence", async t => {
  const time = clock(t), f = fixture(3, 3, scansOff);
  await beginDurableFixture(f);
  await advanceFixture(f);
  const work = f.documents.get(f.state.analysisCheckpoint.workspaceId);
  f.state.resultBuildRunId = work._id;
  assert.equal(await publicationInProgress(f.ctx, f.state), true);
  const canceledWorker = f.state.analysisFunctionId;
  await f.ctx.scheduler.cancel(canceledWorker);
  assert.deepEqual(f.canceled, [canceledWorker], "External pending cancellation remains supported");
  assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "failed");
  assert.equal(await publicationInProgress(f.ctx, f.state), false);
  const retry = await scansOff.requestAnalysis.handler(f.ctx, {});
  assert.equal(retry.scheduled, false);
  assert.match(retry.message, /five minutes/i, "Immediate recovery retains the normal five-minute cooldown");
  assert.equal(f.state.analysisCheckpoint, undefined);
  assert.equal(work.status, "discarding");
  assert.equal(await publicationInProgress(f.ctx, f.state), false);
  const previous = structuredClone(f.rec);
  time.set(time.now + 5 * MINUTE);
  assert.equal((await scansOff.requestAnalysis.handler(f.ctx, {})).scheduled, true);
  const mutate = f.ctx.runMutation;
  f.ctx.runMutation = (reference, args) => reference === "collectDuplicatePage"
    ? Promise.reject(new Error("new collection failed before publication")) : mutate(reference, args);
  await f.runScheduled(0);
  assert.match(f.lastFailure, /new collection failed/);
  assert.equal(f.state.resultBuildRunId, work._id);
  assert.equal(await publicationInProgress(f.ctx, f.state), false);
  assert.deepEqual(f.rec, previous);
});

test("the two-hour deadline is absolute and expired owners recover without an action grace", async t => {
  const time = clock(t), f = fixture(3, 2, scansOff);
  const first = await beginDurableFixture(f);
  const deadline = f.state.analysisCheckpoint.deadline;
  assert.equal(deadline, time.now + 2 * 60 * MINUTE);
  await advanceFixture(f, first);
  const work = f.documents.get(f.state.analysisCheckpoint.workspaceId);
  assert.equal(work.deadline, deadline);
  assert.equal(work.expiresAt, deadline + 10 * MINUTE);
  time.set(deadline);
  assert.equal((await scansOff.analysisStatus.handler(f.ctx, {})).status, "failed");
  assert.match((await scansOff.analysisStatus.handler(f.ctx, {})).error, /two-hour/);
  const stale = await analysisRunner.advance.handler(f.ctx, first[2]);
  assert.equal(stale.ignored, true);
  assert.equal(f.state.analysisCheckpoint.deadline, deadline);
  const old = f.continuations.at(-1);
  assert.equal((await scansOff.requestAnalysis.handler(f.ctx, {})).scheduled, true);
  assert.equal(f.jobs.get(old[3]).state.kind, "canceled");
  assert.equal(work.status, "discarding");
  assert.deepEqual(await analysisRunner.advance.handler(f.ctx, old[2]), { ignored: true });
});

test("an expired page records a visible bounded failure without touching previous output", async t => {
  const time = clock(t), f = fixture(3, 3, scansOff);
  await beginDurableFixture(f);
  const previous = structuredClone({ cluster: f.cluster, rec: f.rec });
  time.set(f.state.analysisCheckpoint.deadline);
  const result = await advanceFixture(f);
  assert.equal(result.failed, true);
  assert.match(result.error, /two-hour/);
  assert.equal(f.state.analysisStatus, "failed");
  assert.equal(f.state.analysisCheckpoint, undefined);
  assert.equal(f.state.resultBuildRunId, undefined);
  assert.deepEqual({ cluster: f.cluster, rec: f.rec }, previous);
});

test("an early expiry cleanup cannot discard a live durable workspace or extend its deadline", async t => {
  const time = clock(t), f = fixture(3, 2, scansOff);
  f.live.fullHash = "a".repeat(64);
  await beginDurableFixture(f);
  await advanceFixture(f);
  const work = f.documents.get(f.state.analysisCheckpoint.workspaceId), deadline = work.deadline;
  assert.ok(f.tables.analysisEntries.length);
  assert.deepEqual(await analysisWorkspace.discardWorkspace.handler(f.ctx, { workspaceId: work._id, expiredOnly: true }), { done: false });
  assert.equal(work.status, "active");
  assert.equal(work.deadline, deadline);
  assert.ok(f.tables.analysisEntries.length);
  time.set(work.expiresAt);
  while (!(await analysisWorkspace.discardWorkspace.handler(f.ctx, { workspaceId: work._id, expiredOnly: true })).done) {}
  assert.equal(f.documents.has(work._id), false);
  assert.equal(f.tables.analysisEntries.length, 0);
  assert.equal(f.tables.files.length, 2);
});

test("a failed nested page rolls back before the outer worker settles failure", async t => {
  const f = fixture(3, 3, scansOff);
  f.live.fullHash = "a".repeat(64);
  await beginDurableFixture(f);
  const previous = structuredClone({ cluster: f.cluster, rec: f.rec });
  const mutate = f.ctx.runMutation, original = duplicates.collectDuplicatePage.handler;
  t.mock.method(duplicates.collectDuplicatePage, "handler", async (ctx, args) => {
    await original(ctx, args);
    throw new Error("injected failure after page writes");
  });
  // Model Convex1.40's nested mutation savepoint. Real subtransaction rollback
  // is also exercised by the anonymous local-backend end-to-end runner.
  f.ctx.runMutation = async (reference, args) => {
    if (reference !== "collectDuplicatePage") return mutate(reference, args);
    const snapshot = structuredClone([...f.documents]);
    try { return await mutate(reference, args); }
    catch (error) {
      const ids = new Set(snapshot.map(([id]) => id));
      for (const id of [...f.documents.keys()]) if (!ids.has(id)) f.documents.delete(id);
      for (const [id, saved] of snapshot) {
        const current = f.documents.get(id);
        for (const key of Object.keys(current)) delete current[key];
        Object.assign(current, saved);
      }
      for (const [table, rows] of Object.entries(f.tables)) rows.splice(0, rows.length, ...[...f.documents.values()].filter(row => row._id.startsWith(table + ":")));
      throw error;
    }
  };
  const result = await advanceFixture(f);
  assert.equal(result.failed, true);
  assert.equal(f.tables.analysisEntries.length, 0, "Failed page staging was rolled back");
  assert.equal(f.tables.analysisWorkspaces[0].filesRead, 0);
  assert.equal(f.tables.analysisWorkspaces[0].status, "discarding");
  assert.equal(f.state.analysisStatus, "failed");
  assert.equal(f.state.resultBuildRunId, undefined);
  assert.deepEqual({ cluster: f.cluster, rec: f.rec }, previous);
});
