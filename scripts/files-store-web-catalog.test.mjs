import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

// apps/web/src/lib/catalog.ts (PR B, D8): the old-backend fallback, the
// debounced reloads and the Turso read path, on a minimal hook runtime.
const source = fs.readFileSync(new URL("../apps/web/src/lib/catalog.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;

function reference(name = "") {
  return new Proxy(function () {}, { get(_target, key) {
    if (key === Symbol.toPrimitive || key === "toString") return () => name;
    return reference(name ? `${name}.${String(key)}` : String(key));
  } });
}

function hookRuntime() {
  const slots = [];
  let index = 0, effects = [];
  const react = {
    useState(initial) {
      const k = index++;
      if (!(k in slots)) slots[k] = typeof initial === "function" ? initial() : initial;
      return [slots[k], value => { slots[k] = typeof value === "function" ? value(slots[k]) : value; }];
    },
    useRef(initial) { const k = index++; if (!(k in slots)) slots[k] = { current: initial }; return slots[k]; },
    useCallback(fn, deps) {
      const k = index++;
      if (!slots[k] || deps.some((dep, i) => dep !== slots[k].deps[i])) slots[k] = { fn, deps };
      return slots[k].fn;
    },
    useEffect(fn, deps) {
      const k = index++;
      const previous = slots[k];
      if (!previous || deps.some((dep, i) => dep !== previous.deps[i]))
        effects.push(() => { previous?.cleanup?.(); slots[k] = { deps, cleanup: fn() }; });
    },
  };
  return { react, render(component) { index = 0; effects = []; const out = component(); for (const run of effects) run(); return out; } };
}

function load({ client, queries = {}, actions = {}, mutations = {} }) {
  const runtime = hookRuntime();
  const seen = { queries: [], actions: [], mutations: [] };
  const convexReact = {
    useConvex: () => client,
    useQuery: (ref, args) => { seen.queries.push([String(ref), args]); return args === "skip" ? undefined : queries[String(ref)]; },
    useAction: ref => async args => { seen.actions.push([String(ref), args]); return actions[String(ref)](args); },
    useMutation: ref => async args => { seen.mutations.push([String(ref), args]); return mutations[String(ref)]?.(args); },
  };
  const module = { exports: {} };
  new Function("require", "module", "exports", "window", code)(name => {
    if (name === "react") return runtime.react;
    if (name === "convex/react") return convexReact;
    if (name === "@/convexApi") return { api: reference() };
    throw new Error(`Unexpected catalog dependency: ${name}`);
  }, module, module.exports, { addEventListener() {}, removeEventListener() {} });
  return { lib: module.exports, runtime, seen };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const MISSING = "[CONVEX Q(filesRead:catalogState)] [Request ID: 1] Server Error Could not find public function for 'filesRead:catalogState'. Did you forget to run `npx convex dev` or `npx convex deploy`?";

test("an older backend (no filesRead) is detected once per session and keeps the Convex queries and mutations", async () => {
  let probes = 0;
  const client = { query: async () => { probes++; throw new Error(MISSING); } };
  const rows = [{ _id: "f1", path: "/a.mov" }];
  const { lib, runtime, seen } = load({ client, queries: { "files.list": rows } });
  assert.equal(lib.isMissingFunctionError(new Error(MISSING)), true);
  assert.equal(lib.isMissingFunctionError(new Error("Your account is not linked to a DriveOS workspace.")), false);
  assert.equal(runtime.render(() => lib.useCatalogFiles({ limit: 200 })), undefined, "nothing is shown before the probe answers");
  await settle();
  assert.equal(runtime.render(() => lib.useCatalogFiles({ limit: 200 })), rows);
  assert.deepEqual(seen.queries.filter(([name]) => name === "filesRead.catalogState").map(([, args]) => args).at(-1), "skip",
    "the missing function is never subscribed to");
  assert.deepEqual(seen.actions, []);
  assert.equal(await lib.probeCatalogSupport(client), false);
  assert.equal(probes, 1, "one probe per session");
  const queue = runtime.render(() => lib.useQueueQuarantine());
  await queue({ fileIds: ["f1"] });
  assert.deepEqual(seen.mutations.map(([name]) => name), ["cleanup.queueQuarantine"]);
});

test("a transient probe failure is not cached; a current backend subscribes to catalogState", async () => {
  let calls = 0;
  const flaky = { query: async () => { calls++; if (calls === 1) throw new Error("network down"); return { mode: "dual", version: 0 }; } };
  const { lib } = load({ client: flaky });
  assert.equal(await lib.probeCatalogSupport(flaky), true);
  assert.equal(await lib.probeCatalogSupport(flaky), true);
  assert.equal(calls, 2, "a non-missing error is asked again");
  assert.equal(await lib.probeCatalogSupport(flaky), true);
  assert.equal(calls, 2, "a success is cached");
});

test("a Turso workspace reads files through filesRead actions, reloads on version changes and keeps the last rows", async () => {
  const client = { query: async () => ({ mode: "turso", version: 1 }) };
  const queries = { "filesRead.catalogState": { mode: "turso", version: 1 }, "files.list": [{ _id: "stale" }] };
  let generation = 0;
  const actions = { "filesRead.list": async args => [{ _id: `row-${++generation}`, args }] };
  const { lib, runtime, seen } = load({ client, queries, actions });
  runtime.render(() => lib.useCatalogFiles({ driveId: "d1", limit: 200 }));
  await settle();
  runtime.render(() => lib.useCatalogFiles({ driveId: "d1", limit: 200 }));
  await settle();
  let rows = runtime.render(() => lib.useCatalogFiles({ driveId: "d1", limit: 200 }));
  assert.deepEqual(rows.map(row => row._id), ["row-1"]);
  assert.ok(seen.queries.filter(([name]) => name === "files.list").every(([, args]) => args === "skip"), "files.list is never read for a Turso workspace");
  // A catalog change: the first reload runs at once (leading edge) and the rows stay while it runs.
  queries["filesRead.catalogState"] = { mode: "turso", version: 2 };
  rows = runtime.render(() => lib.useCatalogFiles({ driveId: "d1", limit: 200 }));
  assert.deepEqual(rows.map(row => row._id), ["row-1"], "the last rows stay on screen");
  await settle();
  rows = runtime.render(() => lib.useCatalogFiles({ driveId: "d1", limit: 200 }));
  assert.deepEqual(rows.map(row => row._id), ["row-2"]);
  // Other arguments never show the previous drive's rows.
  rows = runtime.render(() => lib.useCatalogFiles({ driveId: "d2", limit: 200 }));
  assert.equal(rows, undefined);
  await settle();
  rows = runtime.render(() => lib.useCatalogFiles({ driveId: "d2", limit: 200 }));
  assert.deepEqual(rows[0].args, { driveId: "d2", limit: 200 });
  // Cleanup approval uses the action.
  const queue = runtime.render(() => lib.useQueueRecommendations());
  actions["cleanupActions.queueRecommendations"] = async () => ({ queued: 1, jobIds: [] });
  await queue({ recommendationIds: ["r1"] });
  assert.ok(seen.actions.some(([name]) => name === "cleanupActions.queueRecommendations"));
});

test("the reload debounce runs the first change at once and folds changes inside 3 seconds into one trailing reload", () => {
  const { lib } = load({ client: { query: async () => ({}) } });
  let clock = 0, loads = 0;
  const timers = [];
  const reloader = lib.createReloader(() => loads++, { now: () => clock, setTimer: (run, ms) => { timers.push({ run, at: clock + ms }); return timers.length; }, clearTimer() {} });
  reloader.trigger();
  assert.equal(loads, 1, "leading edge");
  clock = 500; reloader.trigger();
  clock = 1200; reloader.trigger();
  assert.equal(loads, 1);
  assert.equal(timers.length, 1, "one trailing reload is scheduled");
  assert.equal(timers[0].at, 3000);
  clock = 3000; timers[0].run();
  assert.equal(loads, 2, "trailing edge");
  clock = 7000; reloader.trigger();
  assert.equal(loads, 3, "after a quiet window the next change loads at once");
  assert.equal(lib.RELOAD_DEBOUNCE_MS, 3000);
});
