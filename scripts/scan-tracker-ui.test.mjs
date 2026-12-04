import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const source = process.env.DRIVEOS_TEST_WEB_SOURCE_ROOT || fileURLToPath(new URL("../apps/web/src", import.meta.url));
const transpile = filename => ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const modelExports = {};
new Function("exports", transpile(path.join(source, "lib/scan-tracker.ts")))(modelExports);
const { makeScanTracker } = modelExports;
const NOW = Date.parse("2026-12-04T05:00:00Z"), TENANT = "tracker-ui-tenant";
const idle = { status: "idle", catalogCurrent: false, lastRunAt: null, completedAt: null, error: null };
const verified = { status: "completed", catalogCurrent: true, lastRunAt: NOW - 50_000, completedAt: NOW - 10_000, validatedAt: NOW - 10_000, error: null };
function job(patch = {}) {
  return { _id: "job-a", tenantId: TENANT, machineId: "agent-a", action: "scan", status: "approved", createdAt: NOW - 180_000,
    updatedAt: NOW - 180_000, scanBatchId: "batch-a", scanBatchSize: 1, result: { driveId: "drive-a", analyzeAfterScan: true }, ...patch };
}
function scan(patch = {}) {
  return { _id: "scan-a", tenantId: TENANT, machineId: "agent-a", driveId: "drive-a", startedAt: NOW - 120_000,
    completedAt: NOW - 60_000, status: "completed", filesScanned: 1234, errorsCount: 0, agentVersion: "1.2.5", ...patch };
}
function inputs(patch = {}) {
  return { tenantId: TENANT, now: NOW, jobs: [], scans: [],
    drives: [{ _id: "drive-a", tenantId: TENANT, machineId: "agent-a", label: "Media A" }, { _id: "drive-b", tenantId: TENANT, machineId: "agent-a", label: "Media B" }],
    agents: [{ _id: "agent-a", tenantId: TENANT, name: "Synthetic Mac", platform: "darwin", agentVersion: "1.2.5", lastSeenAt: NOW - 1000 }],
    analysis: idle, windows: { jobsLimited: false, scansLimited: false }, ...patch };
}
function completeInputs(patch = {}) {
  return inputs({ jobs: [job({ status: "completed", updatedAt: NOW - 55_000, result: { driveId: "drive-a", analyzeAfterScan: true, sessionId: "scan-a" } })], scans: [scan()], analysis: verified, ...patch });
}
function* nodes(tree) {
  if (Array.isArray(tree)) { for (const item of tree) yield* nodes(item); return; }
  if (!tree || typeof tree !== "object") return;
  yield tree; yield* nodes(tree.props.children);
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  return tree && typeof tree === "object" ? text(tree.props.children) : "";
}
const find = (tree, type) => [...nodes(tree)].filter(node => node.type === type);
function button(tree, label) {
  const value = find(tree, "button").find(node => node.props["aria-label"] === label || text(node).trim() === label);
  assert.ok(value, `Missing button: ${label}`); return value;
}
function section(tree, label) {
  const value = [...nodes(tree)].find(node => node.props["aria-label"] === label);
  assert.ok(value, `Missing section: ${label}`); return value;
}
const settled = () => new Promise(resolve => setImmediate(resolve));
const jsx = (type, props, key) => ({ type, props: props || {}, key });
const reference = parts => new Proxy(() => {}, { get: (_target, key) => key === Symbol.toPrimitive ? () => parts.join(".") : reference([...parts, key]) });

/** Execute the actual tracker and pure adapter with persistent component hook
 * banks. Only the React/browser boundary, icons, CSS and Convex subscription
 * transport are substituted. No production data or network is accessed. */
function harness({ component = "ScanTrackerView", data = inputs(), props = {}, queryValue } = {}) {
  const banks = new Map(), modules = new Map(), pending = [], intervals = new Map(), queryCalls = [];
  let active, cursor = 0, dirty = false, tree, clock = NOW, timerSerial = 0;
  const window = { setInterval(callback, duration) { const id = ++timerSerial; intervals.set(id, { callback, duration }); return id; }, clearInterval(id) { intervals.delete(id); } };
  class ClockDate extends Date { static now() { return clock; } }
  const hooks = {
    useState(initial) {
      const index = cursor++, bank = active;
      if (!(index in bank)) bank[index] = { value: typeof initial === "function" ? initial() : initial };
      return [bank[index].value, update => { const next = typeof update === "function" ? update(bank[index].value) : update; if (!Object.is(next, bank[index].value)) { bank[index].value = next; dirty = true; } }];
    },
    useRef(initial) { const index = cursor++; if (!(index in active)) active[index] = { value: { current: initial } }; return active[index].value; },
    useMemo(factory, deps) { const index = cursor++, previous = active[index]; if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) active[index] = { value: factory(), deps: [...deps] }; return active[index].value; },
    useEffect(effect, deps) {
      const index = cursor++, previous = active[index];
      if (!previous || !deps || deps.length !== previous.deps?.length || deps.some((value, i) => !Object.is(value, previous.deps[i]))) pending.push({ bank: active, index, effect, deps: deps && [...deps] });
    },
  };
  const transport = { value: queryValue };
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename);
    const exports = {}; modules.set(filename, exports);
    const require = name => {
      if (name === "react") return hooks;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: Symbol.for("Fragment") };
      if (name.endsWith(".module.css")) return { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
      if (name === "./icons") return { Icon: props => jsx("svg", { "data-icon": props.name }) };
      if (name === "@/lib/scan-tracker") return modelExports;
      if (name === "@/convexApi") return { api: reference([]) };
      if (name === "convex/react") return { useQuery(ref, args) { queryCalls.push({ ref: String(ref), args: structuredClone(args) }); return args === "skip" ? undefined : typeof transport.value === "function" ? transport.value(args) : transport.value; } };
      throw Error(`Unexpected tracker dependency ${name}`);
    };
    new Function("require", "exports", "window", "Date", transpile(filename))(require, exports, window, ClockDate);
    return exports;
  }
  const exports = load(path.join(source, "components/scan-tracker.tsx"));
  const Component = exports[component], input = component === "ScanTrackerScreen" ? { ...data, ...props } : { model: makeScanTracker(data), ...props };
  function expand(value, location) {
    if (Array.isArray(value)) return value.map((child, index) => expand(child, `${location}/${child?.key ?? index}`));
    if (!value || typeof value !== "object") return value;
    if (typeof value.type === "function") {
      const key = `${location}:${value.type.name}:${value.key ?? ""}`;
      if (!banks.has(key)) banks.set(key, []);
      const previous = active, before = cursor; active = banks.get(key); cursor = 0;
      const child = value.type(value.props); active = previous; cursor = before;
      return expand(child, key);
    }
    return { ...value, props: { ...value.props, children: expand(value.props.children, location + "/children") } };
  }
  return {
    input, queryCalls, transport, intervals,
    setClock(value) { clock = value; },
    tick() { for (const interval of intervals.values()) interval.callback(); },
    render() {
      let attempts = 0;
      do {
        assert.ok(attempts++ < 8, "Tracker effects must settle without a render loop"); dirty = false;
        tree = expand(jsx(Component, input), "root");
        for (const effect of pending.splice(0)) { effect.bank[effect.index]?.cleanup?.(); effect.bank[effect.index] = { deps: effect.deps, cleanup: effect.effect() }; }
      } while (dirty);
      return tree;
    },
    unmount() { for (const bank of banks.values()) for (const slot of [...bank].reverse()) slot?.cleanup?.(); },
  };
}

test("rendering progress never queues work; an explicit scan click is fenced against double submission", async () => {
  let calls = 0, resolve;
  const ui = harness({ props: { canRequest: true, onRequestScan: () => { calls++; return new Promise(done => { resolve = done; }); } } });
  let tree = ui.render(); assert.equal(calls, 0);
  assert.equal(section(tree, "Scan & Analyze tracker").type, "section");
  assert.match(text(tree), /Moving or deleting requires your approval/);
  assert.equal(find(tree, "button").some(node => /quarantine|delete|approve/i.test(text(node))), false);
  const trigger = button(tree, "Scan & Analyze"); trigger.props.onClick(); trigger.props.onClick();
  assert.equal(calls, 1, "Two events in the same render must create only one request");
  tree = ui.render(); assert.equal(button(tree, "Sending request…").props.disabled, true);
  resolve({ queued: 0 }); await settled(); tree = ui.render();
  assert.match(text(tree), /No new scans were queued/); assert.equal(calls, 1);
  assert.equal(button(tree, "Scan & Analyze").props.disabled, false); ui.unmount();
});

test("request failures appear accessibly and a deliberate retry clears the old error", async () => {
  const ui = harness({ props: { canRequest: true, onRequestScan: async () => { throw new Error("Synthetic request connection failed"); } } });
  button(ui.render(), "Scan & Analyze").props.onClick(); await settled();
  let tree = ui.render(), alerts = [...nodes(tree)].filter(node => node.props.role === "alert");
  assert.equal(alerts.length, 1); assert.match(text(alerts[0]), /Synthetic request connection failed/);
  let calls = 0; ui.input.onRequestScan = async () => { calls++; return { queued: 1 }; };
  tree = ui.render();
  button(tree, "Scan & Analyze").props.onClick(); await settled(); tree = ui.render();
  assert.equal(calls, 1); assert.equal([...nodes(tree)].filter(node => node.props.role === "alert").length, 0); ui.unmount();
});

test("read-only roles and externally busy shells cannot queue a scan even through stale event closures", async () => {
  for (const props of [{ canRequest: false }, { canRequest: true, busy: true }]) {
    let calls = 0;
    const ui = harness({ props: { ...props, onRequestScan: () => { calls++; } } });
    const tree = ui.render(), trigger = find(tree, "button")[0]; assert.equal(trigger.props.disabled, true);
    trigger.props.onClick(); await settled(); assert.equal(calls, 0); ui.unmount();
  }
});

test("a current lease or queued request cannot be duplicated from the tracker", async () => {
  for (const running of [false, true]) {
    let calls = 0;
    const data = inputs({ jobs: [job(running ? { status: "running", updatedAt: NOW - 1000, leaseRequired: true, attempts: 1, leaseExpiresAt: NOW + 60_000 } : {})] });
    const ui = harness({ data, props: { canRequest: true, onRequestScan: () => { calls++; } } });
    const tree = ui.render(), trigger = button(tree, running ? "Scan in progress" : "Scan requests queued");
    assert.equal(trigger.props.disabled, true); trigger.props.onClick(); await settled(); assert.equal(calls, 0);
    assert.doesNotMatch(text(tree), /\b0 files reported\b|\b100%\b/); ui.unmount();
  }
});

test("an unfinished desktop receipt offers local help without claiming zero files or triggering another scan", async () => {
  let calls = 0;
  const data = inputs({ scans: [scan({ status: "running", completedAt: undefined, filesScanned: 0 })] });
  const ui = harness({ data, props: { canRequest: true, onRequestScan: () => { calls++; } } });
  let tree = ui.render(); assert.match(text(tree), /Completion not confirmed/); assert.doesNotMatch(text(tree), /\b0 files reported\b/);
  const help = button(tree, "Check desktop app"); assert.equal(help.props.disabled, false); help.props.onClick();
  await settled(); tree = ui.render(); assert.equal(calls, 0); assert.match(text(tree), /desktop app/); assert.match(text(tree), /idle/); ui.unmount();
});

test("the upgrade guide is local and every download stays pinned to the reviewed release", async () => {
  let scans = 0, analyses = 0;
  const data = inputs({ jobs: [job()], agents: [{ ...inputs().agents[0], agentVersion: "1.2.3" }] });
  const ui = harness({ data, props: { canRequest: true, onRequestScan: () => { scans++; }, onRequestAnalysis: () => { analyses++; } } });
  let tree = ui.render(); assert.equal(scans, 0); assert.equal(analyses, 0);
  button(tree, "Update to 1.2.6").props.onClick(); tree = ui.render();
  const guide = section(tree, "Update DriveOS agent"), links = find(guide, "a");
  assert.equal(links.length, 3); assert.match(text(guide), /install version 1\.2\.6/); assert.match(text(guide), /Keep your existing profile and tracked folders/);
  for (const link of links) { assert.match(link.props.href, /github\.com\/DevFrmwrkd\/driveos\/releases\/(?:download|tag)\/desktop-v1\.2\.6(?:\/|$)/); assert.equal(link.props.target, "_blank"); assert.match(link.props.rel, /noopener/); }
  assert.equal(scans, 0); assert.equal(analyses, 0); ui.unmount();
});

test("only verified success exposes the two review destinations and never auto-approves file changes", () => {
  const destinations = []; let scans = 0, analyses = 0;
  const ui = harness({ data: completeInputs(), props: { canRequest: true, onNavigate: screen => destinations.push(screen), onRequestScan: () => { scans++; }, onRequestAnalysis: () => { analyses++; } } });
  const tree = ui.render(); assert.equal(find(tree, "header")[0].props.children[1].props["data-status"], "ready");
  button(tree, "Duplicate Center").props.onClick(); button(tree, "Cleanup").props.onClick();
  assert.deepEqual(destinations, ["duplicates", "cleanup"]); assert.equal(scans, 0); assert.equal(analyses, 0);
  assert.match(text(tree), /Zero duplicate groups or cleanup candidates can also be a successful result/);
  assert.match(text(tree), /1,234 files reported/); ui.unmount();
});

test("an analysis failure after clean scans offers analysis-only retry and displays its returned explanation", async () => {
  let scanCalls = 0, analysisCalls = 0;
  const data = completeInputs({ analysis: { ...idle, status: "failed", completedAt: NOW - 5000, error: "Synthetic analyzer budget exceeded" } });
  const ui = harness({ data, props: { canRequest: true, onRequestScan: () => { scanCalls++; }, onRequestAnalysis: async () => { analysisCalls++; return "Analysis was run recently. Try again in five minutes."; } } });
  let tree = ui.render(); const retry = button(tree, "Re-run analysis"); assert.equal(retry.props.disabled, false); retry.props.onClick();
  await settled(); tree = ui.render(); assert.equal(scanCalls, 0); assert.equal(analysisCalls, 1);
  assert.match(text(tree), /Try again in five minutes/); ui.unmount();
});

for (const variant of ["unfinished report", "older agent"]) {
  test(`an unrelated ${variant} cannot block the current attempt's analysis-only retry`, async () => {
    let scans = 0, analyses = 0;
    const data = completeInputs({ analysis: { ...idle, status: "failed", error: "Synthetic current analysis failed" } });
    data.drives.push({ _id: "drive-unrelated", tenantId: TENANT, machineId: "agent-unrelated", label: "Offline media" });
    data.agents.push({ _id: "agent-unrelated", tenantId: TENANT, name: "Other computer", platform: "darwin",
      agentVersion: variant === "older agent" ? "1.2.3" : "1.2.5", status: "offline", lastSeenAt: NOW - 86400_000 });
    data.scans.push(scan({ _id: "old-unrelated-report", machineId: "agent-unrelated", driveId: "drive-unrelated",
      startedAt: NOW - 86400_000, completedAt: variant === "unfinished report" ? undefined : NOW - 86300_000,
      status: variant === "unfinished report" ? "running" : "completed" }));
    const ui = harness({ data, props: { canRequest: true, onRequestScan: () => { scans++; }, onRequestAnalysis: () => { analyses++; } } });
    let tree = ui.render();
    const retry = button(tree, "Re-run analysis");
    assert.equal(retry.props.disabled, false);
    assert.equal(text(find(tree, "button")[0]), "Re-run analysis", "History warnings must not replace the primary retry");
    const reports = find(tree, "details").find(node => text(find(node, "summary")[0]).startsWith("Latest desktop reports"));
    assert.ok(reports); assert.match(text(reports), /Offline media|Other computer/);
    const guide = button(tree, variant === "older agent" ? "Update to 1.2.6" : "Check desktop app");
    guide.props.onClick(); await settled(); tree = ui.render();
    assert.ok(section(tree, variant === "older agent" ? "Update DriveOS agent" : "Check desktop scan status"));
    button(tree, "Re-run analysis").props.onClick(); await settled();
    assert.equal(analyses, 1); assert.equal(scans, 0);
    assert.notEqual(find(ui.render(), "header")[0].props.children[1].props["data-status"], "ready");
    ui.unmount();
  });
}

test("open requests with queued, leased or unconfirmed execution still block analysis retry", async () => {
  for (const status of ["approved", "running", "expired"]) {
    let scans = 0, analyses = 0;
    const data = completeInputs({ analysis: { ...idle, status: "failed", error: "Synthetic analysis failed" } });
    data.jobs.push(job({ _id: "other-open-request", scanBatchId: "older-open-batch", createdAt: NOW - 300_000,
      updatedAt: status === "running" ? NOW - 1000 : NOW - 240_000,
      status: status === "approved" ? "approved" : "running", leaseRequired: true, attempts: 1,
      leaseExpiresAt: status === "running" ? NOW + 60_000 : NOW - 1000,
      result: { driveId: "drive-b", analyzeAfterScan: true } }));
    const ui = harness({ data, props: { canRequest: true, onRequestScan: () => { scans++; }, onRequestAnalysis: () => { analyses++; } } });
    const tree = ui.render();
    assert.equal(find(tree, "button").some(node => text(node) === "Re-run analysis"), false);
    assert.match(text(section(tree, "Other open scan requests")), /Media B/);
    find(tree, "button")[0].props.onClick(); await settled();
    assert.equal(scans, 0); assert.equal(analyses, 0); ui.unmount();
  }
});

test("an unconfirmed current scan cannot use analysis-only retry", () => {
  const data = completeInputs({ scans: [], analysis: { ...idle, status: "failed", error: "Synthetic analysis failed" } });
  const ui = harness({ data, props: { canRequest: true, onRequestAnalysis: async () => {} } });
  const tree = ui.render();
  assert.equal(find(tree, "button").some(node => text(node) === "Re-run analysis"), false);
  assert.ok(button(tree, "Check desktop app"));
  assert.match(text(tree), /Completion not confirmed/); ui.unmount();
});

test("request failures redact credentials before the inline error is displayed", async () => {
  for (const error of [new Error("Bearer synthetic-private-bearer claim_token=synthetic-private-claim"),
    { data: "https://service.invalid/file?signature=synthetic-private-signature" }]) {
    const ui = harness({ props: { canRequest: true, onRequestScan: async () => { throw error; } } });
    button(ui.render(), "Scan & Analyze").props.onClick(); await settled();
    const alert = [...nodes(ui.render())].find(node => node.props.role === "alert");
    assert.ok(alert); assert.match(text(alert), /redacted/);
    assert.doesNotMatch(text(alert), /synthetic-private-bearer|synthetic-private-claim|synthetic-private-signature/);
    ui.unmount();
  }
});

test("an older current catalog validation cannot paint a newer scan attempt green", () => {
  const data = completeInputs({ analysis: { ...verified, validatedAt: NOW - 90_000, completedAt: NOW - 90_000 } });
  const ui = harness({ data, props: { canRequest: true, onRequestAnalysis: async () => {} } }), tree = ui.render();
  assert.equal([...nodes(tree)].filter(node => node.props["data-current"] === "true").length, 0);
  assert.match(text(tree), /This attempt’s analysis is not verified yet/);
  assert.equal(button(tree, "Re-run analysis").props.disabled, false); ui.unmount();
});

test("a failed analysis handoff can retry analysis and recover its linked clean scan without rescanning", async () => {
  let scans = 0, analyses = 0;
  const data = completeInputs({ analysis: { ...idle, status: "failed", error: "Synthetic analysis handoff failed" } });
  data.jobs[0].status = "failed"; data.jobs[0].result.error = "Synthetic follow-up request failed";
  const ui = harness({ data, props: { canRequest: true, onRequestScan: () => { scans++; }, onRequestAnalysis: async () => { analyses++; }, onNavigate() {} } });
  let tree = ui.render(); assert.match(text(tree), /Scan finished; follow-up failed/);
  button(tree, "Re-run analysis").props.onClick(); await settled();
  assert.equal(analyses, 1); assert.equal(scans, 0);
  ui.input.model = makeScanTracker({ ...data, analysis: verified }); tree = ui.render();
  assert.match(text(tree), /Scan & Analyze succeeded/); assert.match(text(tree), /Original request error: Synthetic follow-up request failed/);
  assert.equal(button(tree, "Duplicate Center").props.disabled, false); assert.equal(scans, 0); ui.unmount();
});

test("another pending drive stays visible and prevents a globally successful badge", () => {
  const data = completeInputs(); data.jobs.push(job({ _id: "job-other", scanBatchId: "older-batch", createdAt: NOW - 240_000, updatedAt: NOW - 240_000, result: { driveId: "drive-b", analyzeAfterScan: true } }));
  const ui = harness({ data, props: { canRequest: true, onRequestScan: async () => {} } }), tree = ui.render();
  const header = find(tree, "header")[0], badge = [...nodes(header)].find(node => node.props["data-status"]);
  assert.notEqual(badge.props["data-status"], "ready"); assert.match(text(section(tree, "Other open scan requests")), /Media B/);
  assert.equal(find(tree, "button").some(node => text(node) === "Duplicate Center"), false);
  assert.equal(button(tree, "Scan requests queued").props.disabled, true); ui.unmount();
});

test("a partial batch cannot be resubmitted or presented as successful", () => {
  const data = completeInputs(); data.jobs[0].scanBatchSize = 2;
  const ui = harness({ data, props: { canRequest: true, onRequestScan: async () => {} } }), tree = ui.render();
  assert.equal(button(tree, "History incomplete").props.disabled, true); assert.match(text(tree), /full .*cannot be verified/);
  assert.equal(find(tree, "button").some(node => text(node) === "Duplicate Center"), false); ui.unmount();
});

test("earlier failures remain collapsed history and cannot overwrite a later verified attempt", () => {
  const data = completeInputs(); data.jobs.push(job({ _id: "old-job", scanBatchId: "old-batch", createdAt: NOW - 300_000, updatedAt: NOW - 250_000, status: "failed", result: { driveId: "drive-a", analyzeAfterScan: true, error: "Earlier busy scan" } }));
  const ui = harness({ data }), tree = ui.render();
  const history = find(tree, "details").find(node => text(find(node, "summary")[0]).startsWith("Earlier attempts"));
  assert.ok(history); assert.equal(history.props.open, undefined); assert.match(text(history), /Earlier busy scan/);
  assert.match(text(history), /Recovered later/); assert.match(text(tree), /Scan & Analyze succeeded/); ui.unmount();
});

test("a newer unfinished desktop report is visible beside an older verified web attempt and offers only local help", async () => {
  let scanCalls = 0, analysisCalls = 0;
  const data = completeInputs(); data.scans.push(scan({ _id: "new-unfinished", startedAt: NOW - 1000, completedAt: undefined, status: "running", filesScanned: 0 }));
  const ui = harness({ data, props: { canRequest: true, onNavigate() {}, onRequestScan: () => { scanCalls++; }, onRequestAnalysis: () => { analysisCalls++; } } });
  let tree = ui.render();
  assert.match(text(section(tree, "Current attempt drive progress")), /Media AScanned/);
  assert.match(text(tree), /Web Scan & Analyze/); assert.match(text(tree), /tracked separately from this web request/);
  const reports = section(tree, "Latest desktop reports");
  assert.equal(reports.type, "section", "A newer unfinished report must not be hidden inside closed history");
  assert.match(text(reports), /Completion not confirmed/); assert.doesNotMatch(text(reports), /0 files reported/);
  const help = button(reports, "Check desktop app"); assert.equal(Boolean(help.props.disabled), false); help.props.onClick();
  await settled(); tree = ui.render();
  assert.match(text(section(tree, "Check desktop scan status")), /If the app is idle/);
  assert.equal(scanCalls, 0); assert.equal(analysisCalls, 0); ui.unmount();
});

test("a newer unfinished desktop report is exposed even when an older web request failed", async () => {
  let calls = 0;
  const data = inputs({ jobs: [job({ status: "failed", updatedAt: NOW - 30_000, result: { driveId: "drive-a", analyzeAfterScan: true, error: "Older web request was busy" } })],
    scans: [scan({ _id: "new-desktop", startedAt: NOW - 1000, completedAt: undefined, status: "running", filesScanned: 0 })] });
  const ui = harness({ data, props: { canRequest: true, onRequestScan: () => { calls++; } } });
  let tree = ui.render(); assert.match(text(tree), /Older web request was busy/);
  const reports = section(tree, "Latest desktop reports"); assert.equal(reports.type, "section"); assert.match(text(reports), /Completion not confirmed/);
  button(tree, "Check desktop app").props.onClick(); await settled(); tree = ui.render();
  assert.ok(section(tree, "Check desktop scan status")); assert.equal(calls, 0); ui.unmount();
});

test("history labels the agent’s present version without claiming an older scan used it", () => {
  const data = completeInputs();
  data.scans.push(scan({ _id: "old-receipt", startedAt: NOW - 400_000, completedAt: NOW - 350_000, agentVersion: "1.2.3" }));
  data.jobs.push(job({ _id: "old-version-job", scanBatchId: "old-version-batch", createdAt: NOW - 450_000, updatedAt: NOW - 340_000, status: "completed", result: { driveId: "drive-a", analyzeAfterScan: true, sessionId: "old-receipt" } }));
  const ui = harness({ data }), tree = ui.render();
  const history = find(tree, "details").find(node => text(find(node, "summary")[0]).startsWith("Earlier attempts"));
  assert.ok(history); assert.match(text(history), /Agent now 1\.2\.5/); assert.doesNotMatch(text(history), /Agent now 1\.2\.3/);
  ui.unmount();
});

test("the screen requests only missing own linked receipts and stays loading until they resolve", () => {
  const data = completeInputs({ scans: [] });
  data.jobs.push(job({ _id: "foreign-job", tenantId: "other-tenant", result: { sessionId: "foreign-scan", analyzeAfterScan: true } }));
  const ui = harness({ component: "ScanTrackerScreen", data, props: { canRequest: true } });
  let tree = ui.render(); assert.match(text(tree), /Loading scan progress/);
  assert.equal(ui.queryCalls.at(-1).ref, "scans.receiptsForJobs"); assert.deepEqual(ui.queryCalls.at(-1).args, { jobIds: ["job-a"] });
  ui.transport.value = [scan()]; tree = ui.render(); assert.match(text(tree), /Scan & Analyze succeeded/);
  assert.match(text(tree), /1,234 files reported/); assert.equal(ui.intervals.size, 1); ui.unmount(); assert.equal(ui.intervals.size, 0);
});

test("a missing receipt response cannot promote a completed job to successful", () => {
  const ui = harness({ component: "ScanTrackerScreen", data: completeInputs({ scans: [] }), queryValue: [], props: { canRequest: true, onRequestScan: async () => {} } });
  const tree = ui.render(); assert.match(text(tree), /Completion not confirmed/); assert.doesNotMatch(text(tree), /Scan & Analyze succeeded/);
  assert.equal([...nodes(tree)].filter(node => node.props["data-current"] === "true").length, 0); ui.unmount();
});

test("subscription events between timer ticks use the render clock instead of rejecting new timestamps as future", () => {
  const data = inputs(); delete data.now;
  const ui = harness({ component: "ScanTrackerScreen", data, props: { canRequest: true } });
  assert.match(text(ui.render()), /No scan requests yet/);
  ui.setClock(NOW + 15_000); ui.input.jobs = [job({ createdAt: NOW + 10_000, updatedAt: NOW + 10_000 })];
  const tree = ui.render(); assert.match(text(tree), /Web Scan & Analyze/); assert.match(text(tree), /Waiting for the owning agents/);
  assert.doesNotMatch(text(tree), /invalid or missing request time/); assert.equal(ui.queryCalls.at(-1).args, "skip"); ui.unmount();
});

test("the screen ages a lease without new server data and cleans up its interval on unmount", () => {
  const data = inputs({ jobs: [job({ status: "running", updatedAt: NOW - 1000, leaseRequired: true, attempts: 1, leaseExpiresAt: NOW + 60_000 })] }); delete data.now;
  const ui = harness({ component: "ScanTrackerScreen", data, props: { canRequest: true, onRequestScan: async () => {} } });
  let tree = ui.render(); assert.equal(button(tree, "Scan in progress").props.disabled, true);
  assert.equal([...ui.intervals.values()][0].duration, 30_000);
  ui.setClock(NOW + 121_000); ui.tick(); tree = ui.render();
  assert.match(text(tree), /Completion not confirmed/); assert.equal(button(tree, "Check desktop app").props.disabled, false);
  assert.doesNotMatch(text(tree), /Scan & Analyze succeeded/); ui.unmount(); assert.equal(ui.intervals.size, 0);
});
