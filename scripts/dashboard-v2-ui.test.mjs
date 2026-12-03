import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const sourceRoot = process.env.DRIVEOS_TEST_WEB_SOURCE_ROOT ||
  fileURLToPath(new URL("../apps/web/src", import.meta.url));
const Fragment = Symbol("Fragment");
const element = (type, props, key) => ({ type, props: props || {}, key });
const styles = new Proxy({}, { get: (_, key) => String(key) });
const NOW = Date.parse("2026-12-03T09:00:00Z");
const TB = 1024 ** 4;

function transpile(filename) {
  return ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: filename,
  }).outputText;
}
const modelModule = { exports: {} };
new Function("module", "exports", transpile(path.join(sourceRoot, "app/v2/live-model.ts")))(
  modelModule, modelModule.exports,
);
const { makeDashboardModel } = modelModule.exports;

function inputs() {
  return {
    now: NOW,
    context: {
      tenant: { id: "tenant-test", name: "Synthetic Studio" },
      member: { name: "Test Editor", email: "editor@example.test", role: "admin" },
    },
    drives: [{
      _id: "drive-test", tenantId: "tenant-test", label: "Synthetic Volume",
      machineId: "agent-test", mountPath: "/synthetic/media", tier: "working",
      usedBytes: 1.25 * TB, capacityBytes: 2 * TB, freeBytes: 0.75 * TB,
    }],
    agents: [{
      _id: "agent-test", tenantId: "tenant-test", name: "Synthetic Agent",
      agentVersion: "1.2.4", platform: "darwin", lastSeenAt: NOW - 60_000,
    }],
    scans: [], jobs: [], audit: [],
    analysis: { status: "idle", catalogCurrent: false, lastRunAt: null, completedAt: null, error: null },
  };
}
function job(patch = {}) {
  return {
    _id: "job-test", tenantId: "tenant-test", machineId: "agent-test",
    action: "scan", status: "queued", createdAt: NOW - 90_000,
    updatedAt: NOW - 60_000, leaseRequired: true,
    result: { driveId: "drive-test", rootPath: "/synthetic/media" }, ...patch,
  };
}

/** Execute both actual TSX modules. Only React's state/element boundary, CSS
 * and decorative icons are substituted; no auth, backend or network is loaded.
 * State persists between renders so real event closures and async failures run. */
function harness(data = makeDashboardModel(inputs()), overrides = {}) {
  const slots = [];
  let cursor = 0;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], next => {
        slots[index] = typeof next === "function" ? next(slots[index]) : next;
      }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect() {},
  };
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} };
    modules.set(filename, module);
    function require(specifier) {
      if (specifier === "react") return hooks;
      if (specifier === "react/jsx-runtime") return { jsx: element, jsxs: element, Fragment };
      if (specifier.endsWith(".module.css")) return { __esModule: true, default: styles };
      if (specifier === "./DraftIcon") return {
        __esModule: true,
        default: props => element("svg", { "data-icon": props.name }),
        DriveOSMark: () => element("svg", { "data-icon": "brand" }),
      };
      if (specifier === "./LiveDetails") return load(path.join(path.dirname(filename), "LiveDetails.tsx"));
      throw new Error(`Unexpected runtime dependency: ${specifier}`);
    }
    new Function("require", "module", "exports", transpile(filename))(require, module, module.exports);
    return module.exports;
  }
  const Dashboard = load(path.join(sourceRoot, "app/dashboard-draft/DashboardDraft.tsx")).default;
  const Details = load(path.join(sourceRoot, "app/dashboard-draft/LiveDetails.tsx")).default;
  function expand(tree) {
    if (Array.isArray(tree)) return tree.map(expand);
    if (!tree || typeof tree !== "object") return tree;
    if (typeof tree.type === "function") return expand(tree.type(tree.props));
    return { ...tree, props: { ...tree.props, children: expand(tree.props.children) } };
  }
  const props = { data, mode: "live", canRequest: true, ...overrides };
  return {
    props,
    render() { cursor = 0; return expand(Dashboard(props)); },
    details(panel, options = {}) {
      return expand(Details({
        panel, data, selected: [], onSelected() {}, canRequest: true, busy: false,
        error: "", onRequestScans() {}, onRequestAnalysis() {}, onNavigate() {}, ...options,
      }));
    },
  };
}
function* nodes(tree) {
  if (Array.isArray(tree)) { for (const child of tree) yield* nodes(child); return; }
  if (!tree || typeof tree !== "object") return;
  yield tree;
  yield* nodes(tree.props.children);
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  return tree && typeof tree === "object" ? text(tree.props.children) : "";
}
const all = (tree, type) => [...nodes(tree)].filter(node => node.type === type);
function button(tree, label) {
  const found = all(tree, "button").find(node => text(node).trim() === label || node.props["aria-label"] === label);
  assert.ok(found, `Missing button: ${label}`);
  return found;
}
function click(tree, label) {
  const target = button(tree, label);
  assert.notEqual(target.props.disabled, true, `${label} must be enabled`);
  target.props.onClick();
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test("overview renders supplied workspace telemetry without loading preview records", () => {
  const raw = inputs();
  raw.drives.push({ ...raw.drives[0], _id: "drive-other", label: "Other Synthetic", usedBytes: TB, freeBytes: TB });
  raw.audit.push({ _id: "audit-test", tenantId: "tenant-test", createdAt: NOW - 3000, action: "scan_start", message: "Synthetic event only" });
  const tree = harness(makeDashboardModel(raw)).render();
  const output = text(tree);
  assert.match(output, /Synthetic Studio/);
  assert.match(output, /Test Editor/);
  assert.match(output, /2\.3TiB/);
  assert.match(output, /1\.75TiB/);
  assert.match(output, /Synthetic event only/);
  const rows = all(tree, "tr").filter(row => all(row, "th").some(th => th.props.scope === "row"));
  assert.equal(rows.length, 2, "Only supplied drives belong in the table");
  assert.deepEqual(rows.map(row => text(all(row, "th")[0])), ["Synthetic VolumeSynthetic Agent", "Other SyntheticSynthetic Agent"]);
  assert.doesNotMatch(output, /sample data|demo data|sample workspace|catalogued files/i);
});

test("empty workspace renders zero counts and no manufactured running work", () => {
  const raw = inputs();
  raw.drives = []; raw.agents = [];
  const ui = harness(makeDashboardModel(raw));
  const tree = ui.render(), output = text(tree);
  assert.match(output, /Across 0 tracked drives/);
  assert.match(output, /No active scan reported/);
  assert.match(output, /No matching activity/);
  assert.doesNotMatch(output, /Active job confirmed|Current analysis is ready/);
  const scan = ui.details("scan");
  assert.match(text(scan), /No drives are tracked/);
  assert.equal(button(scan, "Request  scans").props.disabled, true);
  assert.match(text(ui.details("agents")), /No agents are registered/);
  assert.match(text(ui.details("history")), /No completed, failed or cancelled scan jobs/);
});

for (const [status, catalogCurrent, overview, detail] of [
  ["idle", false, "Awaiting analysis", "No analysis reported"],
  ["failed", false, "Analysis needs attention", "Last attempt failed"],
  ["running", false, "Analysis running", "Analysis running"],
  ["completed", true, "Analysis is current", "Current results"],
  ["completed", false, "Analysis needs a refresh", "Results need refresh"],
]) {
  test(`overview and analysis drawer distinguish ${status} / current=${catalogCurrent}`, () => {
    const raw = inputs();
    raw.analysis = { status, catalogCurrent, lastRunAt: NOW - 120_000, completedAt: status === "idle" ? null : NOW - 60_000, error: status === "failed" ? "Synthetic analysis failure" : null };
    const ui = harness(makeDashboardModel(raw));
    assert.ok(text(ui.render()).includes(overview));
    const tree = ui.details("analysis"), output = text(tree);
    assert.ok(output.includes(detail));
    if (status === "failed") {
      assert.match(output, /Synthetic analysis failure/);
      assert.match(output, /Verified current resultNone reported/);
    }
    if (status === "running") assert.equal(button(tree, "Analysis already requested").props.disabled, true);
    if (!catalogCurrent) assert.doesNotMatch(text(ui.render()), /Current analysis is ready to review/);
  });
}

test("queue labels separate waiting, leased work and expired unconfirmed execution", () => {
  const raw = inputs();
  raw.jobs = [job(), job({ _id: "leased", status: "running", attempts: 1, leaseExpiresAt: NOW + 60_000 }), job({ _id: "expired", status: "running", attempts: 1, leaseExpiresAt: NOW - 1 })];
  const tree = harness(makeDashboardModel(raw)).details("queue");
  const cards = all(tree, "div").filter(node => node.props.className === "queueCard");
  assert.equal(cards.length, 3);
  assert.match(text(cards[0]), /Queued/);
  assert.match(text(cards[1]), /Current lease/);
  assert.match(text(cards[2]), /Unconfirmed/);
  assert.match(text(tree), /Start times are not inferred from job heartbeats/);
  raw.jobs = [job()];
  const overview = text(harness(makeDashboardModel(raw)).render());
  assert.match(overview, /A queued request hasn’t started yet/);
  assert.doesNotMatch(overview, /Active job confirmed/);
});

test("drive details show actual paths, scan-scoped counts and zero free space", () => {
  const raw = inputs();
  raw.drives[0].freeBytes = 0;
  raw.scans = [{ _id: "scan-test", tenantId: "tenant-test", machineId: "agent-test", driveId: "drive-test", rootPath: "/synthetic/media", startedAt: NOW - 300_000, completedAt: NOW - 120_000, status: "completed", filesScanned: 37, errorsCount: 0 }];
  const output = text(harness(makeDashboardModel(raw)).details("drive-test"));
  assert.match(output, /Drive path\/synthetic\/media/);
  assert.match(output, /Files in last scan37/);
  assert.match(output, /Available0\.0 GiB/);
  assert.doesNotMatch(output, /Catalogued files/);
  raw.scans = [];
  assert.match(text(harness(makeDashboardModel(raw)).details("drive-test")), /Files in last scanNot reported/);
});

test("history displays actual outcomes, preserved error and record timestamps", () => {
  const raw = inputs();
  raw.jobs = [job({ status: "cancelled" }), job({ _id: "failure", status: "failed", result: { rootPath: "/synthetic/removed", error: "Synthetic access denied" } })];
  const ui = harness(makeDashboardModel(raw));
  const tree = ui.details("history"), output = text(tree);
  assert.match(output, /Synthetic Volume · Request cancelled/);
  assert.match(output, /\/synthetic\/removed · Scan failed/);
  assert.match(output, /Synthetic access denied/);
  assert.match(output, /Record last updated/);
  assert.doesNotMatch(output, /Cancelled at|Scan completed/);
  const destinations = [];
  click(ui.details("history", { onNavigate: id => destinations.push(id) }), "View drive");
  assert.deepEqual(destinations, ["drive-test"]);
});

test("role, busy state and unavailable drive guard scan and analysis controls", () => {
  const raw = inputs();
  raw.context.member.role = "viewer";
  const viewer = harness(makeDashboardModel(raw));
  let tree = viewer.details("scan", { selected: ["drive-test"] });
  assert.equal(all(tree, "input")[0].props.disabled, true);
  assert.equal(button(tree, "Request 1 scan").props.disabled, true);
  assert.match(text(tree), /role cannot request scans/);
  assert.equal(button(viewer.details("analysis"), "Request analysis").props.disabled, true);
  const admin = harness(makeDashboardModel(inputs()));
  assert.equal(button(admin.details("analysis", { canRequest: false }), "Request analysis").props.disabled, true);
  assert.equal(button(admin.details("analysis", { busy: true }), "Submitting…").props.disabled, true);
  assert.equal(button(admin.details("scan", { busy: true, selected: ["drive-test"] }), "Submitting…").props.disabled, true);
});

test("cloud and orphan drives cannot be selected while an old registration can wait for claim", () => {
  const raw = inputs();
  raw.agents[0].lastSeenAt = NOW - 86_400_000;
  raw.drives.push({ ...raw.drives[0], _id: "cloud", label: "Synthetic Cloud", tier: "cloud" }, { ...raw.drives[0], _id: "orphan", label: "Synthetic Orphan", machineId: "missing" });
  const ui = harness(makeDashboardModel(raw));
  const tree = ui.details("scan", { selected: ["drive-test", "cloud", "orphan"] });
  assert.deepEqual(all(tree, "input").map(node => node.props.disabled), [false, true, true]);
  assert.equal(button(tree, "Request 1 scan").props.disabled, false);
  assert.match(text(tree), /request waits for claim/);
  assert.match(text(ui.details("agents")), /No recent report/);
  const recent = harness(makeDashboardModel(inputs()));
  assert.match(text(recent.details("agents")), /Seen recently/);
});

test("scan action calls the supplied callback once with the selected IDs and shows its outcome", async () => {
  const calls = [];
  let resolveRequest;
  const ui = harness(makeDashboardModel(inputs()), {
    onRequestScans(ids) { calls.push(ids); return new Promise(resolve => { resolveRequest = resolve; }); },
  });
  let tree = ui.render();
  assert.equal(calls.length, 0, "Rendering must not request work");
  click(tree, "Scan & analyze");
  tree = ui.render();
  all(tree, "input").find(node => node.props.type === "checkbox").props.onChange({ target: { checked: true } });
  tree = ui.render();
  const submit = button(tree, "Request 1 scan");
  submit.props.onClick();
  submit.props.onClick();
  assert.deepEqual(calls, [["drive-test"]], "Repeated activation cannot duplicate an in-flight request");
  assert.equal(button(ui.render(), "Submitting…").props.disabled, true);
  resolveRequest("Synthetic request accepted");
  await settle();
  tree = ui.render();
  assert.ok([...nodes(tree)].some(node => node.props.role === "status" && text(node).includes("Synthetic request accepted")));
  click(tree, "Scan & analyze");
  assert.equal(all(ui.render(), "input").find(node => node.props.type === "checkbox").props.checked, false);
});

test("analysis callback failure stays inline for review and a later retry succeeds", async () => {
  let calls = 0;
  const ui = harness(makeDashboardModel(inputs()), {
    onRequestAnalysis: async () => { calls++; if (calls === 1) throw new Error("Synthetic permission changed"); return "Synthetic analysis queued"; },
  });
  click(ui.render(), "Review analysis");
  click(ui.render(), "Request analysis");
  await settle();
  let tree = ui.render();
  const alerts = [...nodes(tree)].filter(node => node.props.role === "alert");
  assert.equal(alerts.length, 1);
  assert.equal(text(alerts[0]), "Synthetic permission changed");
  assert.doesNotMatch(text(tree), /Synthetic analysis queued/);
  click(tree, "Request analysis");
  await settle();
  tree = ui.render();
  assert.equal(calls, 2);
  assert.equal([...nodes(tree)].filter(node => node.props.role === "alert").length, 0);
  assert.match(text(tree), /Synthetic analysis queued/);
});

test("backend-disabled actions never invoke a supplied request callback", () => {
  let calls = 0;
  const ui = harness(makeDashboardModel(inputs()), { canRequest: false, onRequestAnalysis: async () => { calls++; return "unexpected"; } });
  click(ui.render(), "Review analysis");
  const target = button(ui.render(), "Request analysis");
  assert.equal(target.props.disabled, true);
  target.props.onClick(); // Exercise the submit guard even if a stale event arrives.
  assert.equal(calls, 0);
});

test("existing V1 workflows remain explicit links and sign-out uses the supplied callback", async () => {
  let signs = 0;
  const ui = harness(makeDashboardModel(inputs()), { onSignOut: async () => { signs++; } });
  const tree = ui.render();
  assert.ok(all(tree, "a").some(link => link.props.href === "/" && text(link).includes("Open V1")));
  assert.ok(all(ui.details("analysis"), "a").some(link => link.props.href === "/#duplicates"));
  assert.ok(all(ui.details("archive"), "a").some(link => link.props.href === "/#archive"));
  click(tree, "Sign out");
  await settle();
  assert.equal(signs, 1);
});


test("embedded overview reuses V2 navigation without duplicate shell controls", () => {
  const destinations = [];
  const ui = harness(makeDashboardModel(inputs()), { embedded: true, onNavigate: screen => destinations.push(screen) });
  const tree = ui.render();
  assert.equal(all(tree, "aside").length, 0);
  assert.ok(!all(tree, "a").some(link => text(link).includes("Open V1")));
  assert.equal(all(tree, "button").filter(node => text(node).trim() === "Scan & analyze").length, 1);
  const details = ui.details("analysis", { onWorkspaceNavigate: screen => destinations.push(screen) });
  assert.ok(!all(details, "a").some(link => link.props.href === "/#duplicates"));
  click(details, "Open duplicate review");
  assert.deepEqual(destinations, ["duplicates"]);
  const archive = ui.details("archive", { onWorkspaceNavigate: screen => destinations.push(screen) });
  click(archive, "Open archive");
  assert.deepEqual(destinations, ["duplicates", "archive"]);
});

test("embedded overview can open a scan drawer on the initial global scan intent", () => {
  const ui = harness(makeDashboardModel(inputs()), { embedded: true, initialPanel: "scan", scanRequestKey: 1 });
  const tree = ui.render();
  assert.ok(all(tree, "dialog").length === 1);
  assert.match(text(tree), /Choose local drives/);
  assert.equal(button(tree, "Request  scans").props.disabled, true);
});
