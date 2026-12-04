import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const source = process.env.DRIVEOS_TEST_WEB_SOURCE_ROOT || fileURLToPath(new URL("../apps/web/src", import.meta.url));
const nodeRequire = createRequire(import.meta.url);
const jsx = (type, props) => ({ type, props: props || {} });
const transpile = filename => ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const adapter = {};
new Function("exports", transpile(path.join(source, "app/v2/live-model.ts")))(adapter);
const NOW = Date.parse("2026-12-03T11:00:00Z");
function model() {
  return adapter.makeDashboardModel({
    now: NOW, context: { tenant: { id: "tenant-test", name: "Synthetic Studio" }, member: { name: "Test Member", role: "admin" } },
    drives: [{ _id: "drive-test", tenantId: "tenant-test", machineId: "agent-test", label: "Synthetic Volume", mountPath: "/synthetic", usedBytes: 0, capacityBytes: 1024 ** 4, freeBytes: 1024 ** 4 }],
    agents: [{ _id: "agent-test", tenantId: "tenant-test", name: "Synthetic Agent", platform: "darwin", agentVersion: "1.2.4", lastSeenAt: NOW - 1000 }],
    jobs: [], scans: [], audit: [], analysis: undefined,
  });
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
  const result = find(tree, "button").find(node => node.props["aria-label"] === label || text(node).trim() === label);
  assert.ok(result, `Missing button ${label}`); return result;
}
const click = (tree, label) => button(tree, label).props.onClick();
const settled = () => new Promise(resolve => setImmediate(resolve));

/** Actual component modules and effects run with persistent hook state. The
 * boundary supplies only minimal browser/React elements, CSS and icons. No
 * auth, backend, fixture telemetry module or network dependency is loaded. */
function harness({ component = "Shell", data = model(), props = {}, previousTheme, mobile = true } = {}) {
  const listeners = new Map(), mediaListeners = new Set(), slots = [], pending = [], dom = new Map();
  let cursor = 0, dirty = false, tree;
  const document = { activeElement: null, querySelector() { return this.activeModal || null; }, body: { dataset: previousTheme === undefined ? {} : { driveosUi: previousTheme }, style: { overflow: "clip" } } };
  const location = { hash: "#projects" };
  const media = { matches: mobile, addEventListener: (_name, callback) => mediaListeners.add(callback), removeEventListener: (_name, callback) => mediaListeners.delete(callback) };
  const session = new Map();
  const window = {
    location, matchMedia: () => media,
    sessionStorage: { getItem: key => session.get(key) ?? null, setItem: (key, value) => session.set(key, String(value)) },
    addEventListener(name, callback) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(callback); },
    removeEventListener(name, callback) { listeners.get(name)?.delete(callback); },
  };
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value: typeof initial === "function" ? initial() : initial };
      return [slots[index].value, next => { const value = typeof next === "function" ? next(slots[index].value) : next; if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; } }];
    },
    useRef(initial) { const index = cursor++; if (!(index in slots)) slots[index] = { value: { current: initial } }; return slots[index].value; },
    useEffect(effect, deps) {
      const index = cursor++, prior = slots[index];
      if (!prior || !deps || deps.length !== prior.deps?.length || deps.some((value, i) => !Object.is(value, prior.deps[i]))) pending.push({ index, effect, deps });
    },
  };
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} }; modules.set(filename, module);
    const require = name => {
      if (name === "react") return hooks;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: Symbol.for("Fragment") };
      if (name.endsWith(".css")) return { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
      if (name.endsWith("/DraftIcon")) return { __esModule: true, default: props => jsx("svg", { "data-icon": props.name }), DriveOSMark: () => jsx("svg", { "data-icon": "brand" }) };
      if (name === "./activity-failure-details") return { ActivityFailureLookup: () => null };
      if (name === "../../components/agent-update-notice") return load(path.resolve(path.dirname(filename), `${name}.tsx`));
      throw new Error(`Unexpected runtime dependency: ${name}`);
    };
    new Function("require", "module", "exports", "window", "document", transpile(filename))(require, module, module.exports, window, document);
    return module.exports;
  }
  const shellModule = load(path.join(source, "app/v2/V2Shell.tsx"));
  const Component = component === "Shell" ? shellModule.default : load(path.join(source, "app/v2/V2ActivityAgents.tsx"))[component];
  const calls = [], scanCalls = [];
  const input = component === "Shell" ? { route: { screen: "projects", params: {} }, model: data, onNavigate: (...args) => calls.push(args), onScan: () => scanCalls.push(true), onSignOut: async () => {}, children: "Synthetic content", ...props } : { model: data };
  function domFor(node) {
    const key = node.type + ":" + (node.props.id || node.props["aria-label"] || node.props.href || text(node));
    if (!dom.has(key)) dom.set(key, {
      key, focus(options) { document.activeElement = this; this.focusOptions = options; },
      scrollIntoView(options) { this.scrollOptions = options; },
      querySelectorAll() { const aside = find(tree, "aside")[0]; return [...nodes(aside)].filter(item => item.type === "a" && item.props.href || item.type === "button" && !item.props.disabled || item.props.tabIndex === 0).map(domFor); },
    });
    return dom.get(key);
  }
  function expand(value) {
    if (Array.isArray(value)) return value.map(expand);
    if (!value || typeof value !== "object") return value;
    if (typeof value.type === "function") return expand(value.type(value.props));
    const result = { ...value, props: { ...value.props, children: expand(value.props.children) } };
    if (result.props.ref) result.props.ref.current = domFor(result);
    return result;
  }
  return {
    input, calls, scanCalls, document, location, domFor, media,
    render() {
      let renders = 0;
      do {
        assert.ok(renders++ < 6, "Effects must settle without a render loop");
        dirty = false; cursor = 0; tree = expand(Component(input));
        for (const next of pending.splice(0)) { slots[next.index]?.cleanup?.(); slots[next.index] = { deps: next.deps, cleanup: next.effect() }; }
      } while (dirty);
      return tree;
    },
    keyboard(patch) { let prevented = false; const event = { key: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, preventDefault() { prevented = true; }, ...patch }; for (const callback of [...(listeners.get("keydown") || [])]) callback(event); return prevented; },
    resize(matches) { media.matches = matches; for (const callback of mediaListeners) callback(); },
    unmount() { for (const slot of [...slots].reverse()) slot?.cleanup?.(); },
    listenerCount() { return [...listeners.values()].reduce((sum, values) => sum + values.size, 0) + mediaListeners.size; },
  };
}

test("skip navigation focuses and scrolls content without changing a hash route", () => {
  const ui = harness(); const tree = ui.render();
  const skip = find(tree, "a").find(link => text(link) === "Skip to page content");
  let prevented = false;
  skip.props.onClick({ preventDefault() { prevented = true; } });
  if (!prevented) ui.location.hash = skip.props.href;
  assert.equal(prevented, true);
  assert.equal(ui.location.hash, "#projects");
  assert.deepEqual(ui.calls, []);
  const content = find(tree, "main")[0];
  assert.equal(content.props.tabIndex, -1);
  assert.equal(ui.document.activeElement, ui.domFor(content));
  assert.deepEqual(ui.domFor(content).scrollOptions, { block: "start" });
  ui.unmount();
});

test("all navigation uses supplied routes, detail pages highlight their parent and V1 retains its detail", () => {
  const ui = harness({ props: { route: { screen: "drive", params: { id: "drive-test" } } } });
  const tree = ui.render(), nav = find(tree, "nav").find(node => node.props["aria-label"] === "Main navigation");
  const buttons = find(nav, "button");
  assert.equal(buttons.length, 14);
  assert.equal(buttons.filter(node => node.props["aria-current"] === "page").length, 1);
  assert.match(text(buttons.find(node => node.props["aria-current"] === "page")), /^Drives/);
  assert.match(text(tree), /Synthetic Studio/); assert.match(text(tree), /Test Member/);
  assert.ok(find(tree, "a").some(node => node.props.href === "/#drive/drive-test"));
  for (const item of buttons) item.props.onClick();
  assert.deepEqual(ui.calls.map(call => call[0]), ["overview", "drives", "projects", "cloud", "archive", "scans", "duplicates", "cleanup", "quarantine", "activity", "agents", "search", "settings", "download"]);
  assert.equal(button(tree, "Scan & analyze").props["aria-label"], "Scan & analyze", "The icon-only mobile action needs a name independent of hidden text");
  click(tree, "Scan & analyze"); assert.equal(ui.scanCalls.length, 1);
  ui.unmount();
});

test("the tracker has a Maintenance route and omits the redundant global scan action", () => {
  const ui = harness({ props: { route: { screen: "scans", params: {} } } });
  const tree = ui.render(), nav = find(tree, "nav").find(node => node.props["aria-label"] === "Main navigation");
  const active = find(nav, "button").find(node => node.props["aria-current"] === "page");
  assert.equal(text(active), "Scan & Analyze");
  assert.ok(find(tree, "a").some(node => node.props.href === "/#scans"));
  assert.equal(find(tree, "button").some(node => node.props["aria-label"] === "Scan & analyze"), false);
  active.props.onClick(); assert.deepEqual(ui.calls, [["scans", undefined]]);
  ui.unmount();
});

test("Command and Control K open real search and all listeners are removed on unmount", () => {
  const ui = harness(); ui.render();
  assert.equal(ui.keyboard({ key: "k" }), false);
  assert.equal(ui.keyboard({ key: "K", metaKey: true }), true);
  assert.equal(ui.keyboard({ key: "k", ctrlKey: true }), true);
  assert.equal(ui.keyboard({ key: "k", ctrlKey: true, altKey: true }), false);
  assert.deepEqual(ui.calls, [["search"], ["search"]]);
  assert.equal(ui.document.body.dataset.driveosUi, "v2");
  ui.unmount(); assert.equal(ui.listenerCount(), 0);
  assert.equal(ui.document.body.dataset.driveosUi, undefined);
});

test("V2 theme cleanup restores the previous owner and does not overwrite a newer owner", () => {
  const ui = harness({ previousTheme: "v1" }); ui.render(); ui.unmount();
  assert.equal(ui.document.body.dataset.driveosUi, "v1");
  const newer = harness(); newer.render(); newer.document.body.dataset.driveosUi = "newer-owner"; newer.unmount();
  assert.equal(newer.document.body.dataset.driveosUi, "newer-owner");
});

test("the global search shortcut preserves an active approval dialog", () => {
  const ui = harness(); ui.render();
  ui.document.activeModal = { role: "dialog" };
  assert.equal(ui.keyboard({ key: "k", ctrlKey: true }), false);
  assert.equal(ui.keyboard({ key: "k", metaKey: true }), false);
  assert.deepEqual(ui.calls, []);
  ui.document.activeModal = null;
  assert.equal(ui.keyboard({ key: "k", ctrlKey: true }), true);
  assert.deepEqual(ui.calls, [["search"]]);
  ui.unmount();
});

test("mobile navigation is a labelled modal only while open, traps focus and restores it on Escape", () => {
  const ui = harness(); let tree = ui.render();
  assert.equal(find(tree, "aside")[0].props.role, undefined);
  click(tree, "Toggle navigation"); tree = ui.render();
  const aside = find(tree, "aside")[0];
  assert.equal(aside.props.role, "dialog"); assert.equal(aside.props["aria-modal"], true);
  assert.equal(aside.props["aria-label"], "Workspace navigation");
  assert.equal(button(tree, "Toggle navigation").props["aria-expanded"], true);
  assert.equal(ui.document.body.style.overflow, "hidden");
  const focusable = ui.domFor(aside).querySelectorAll();
  assert.equal(ui.document.activeElement, focusable[0]);
  focusable.at(-1).focus(); assert.equal(ui.keyboard({ key: "Tab" }), true);
  assert.equal(ui.document.activeElement, focusable[0]);
  assert.equal(ui.keyboard({ key: "Tab", shiftKey: true }), true);
  assert.equal(ui.document.activeElement, focusable.at(-1));
  assert.equal(ui.keyboard({ key: "Escape" }), true); tree = ui.render();
  assert.equal(find(tree, "aside")[0].props.role, undefined);
  assert.equal(ui.document.body.style.overflow, "clip");
  assert.equal(ui.document.activeElement, ui.domFor(button(tree, "Toggle navigation")));
  ui.unmount(); assert.equal(ui.listenerCount(), 0);
});

test("mobile menu closes on navigation, browser route changes and desktop resize", () => {
  for (const action of ["navigate", "route", "resize"]) {
    const ui = harness(); click(ui.render(), "Toggle navigation"); let tree = ui.render();
    if (action === "navigate") {
      const nav = find(tree, "nav").find(node => node.props["aria-label"] === "Main navigation");
      click(nav, "Cleanup"); assert.deepEqual(ui.calls, [["cleanup", undefined]]);
    } else if (action === "route") ui.input.route = { screen: "archive", params: {} };
    else ui.resize(false);
    tree = ui.render(); assert.equal(button(tree, "Toggle navigation").props["aria-expanded"], false);
    assert.equal(ui.document.body.style.overflow, "clip"); ui.unmount(); assert.equal(ui.listenerCount(), 0);
  }
});

test("sign-out calls the supplied action once while pending and renders an accessible retry error", async () => {
  let calls = 0, reject;
  const ui = harness({ props: { onSignOut: () => { calls++; return new Promise((_resolve, fail) => { reject = fail; }); } } });
  const target = button(ui.render(), "Sign out"); target.props.onClick(); target.props.onClick();
  assert.equal(calls, 1); assert.equal(button(ui.render(), "Signing out").props.disabled, true);
  reject(new Error("Synthetic auth failure")); await settled();
  let tree = ui.render();
  const alerts = [...nodes(tree)].filter(node => node.props.role === "alert");
  assert.equal(alerts.length, 1); assert.match(text(alerts[0]), /Please try again/);
  ui.input.onSignOut = async () => { calls++; };
  click(tree, "Sign out"); await settled(); tree = ui.render();
  assert.equal(calls, 2); assert.equal([...nodes(tree)].filter(node => node.props.role === "alert").length, 0);
  assert.deepEqual(ui.calls, []); ui.unmount();
});

test("native activity shows supplied outcomes and keeps waiting requests separate from completion", () => {
  const data = model();
  data.activity = [{ id: "event", kind: "scan_failed", title: "Synthetic scan failed", detail: "Synthetic access denied", at: data.now }];
  data.history = [{ id: "cancelled", status: "cancelled", title: "Synthetic cancelled request", detail: "Original record preserved", at: data.now }];
  data.queue = [{ id: "waiting", driveId: "drive-test", agentId: "agent-test", status: "queued", reason: "Waiting for claim", requestedAt: data.now, startedAt: null }];
  data.windows.auditLimited = true;
  const ui = harness({ component: "V2Activity", data });
  let tree = ui.render(); assert.match(text(tree), /Synthetic scan failedSynthetic access denied/);
  click(tree, "Job history1"); tree = ui.render();
  assert.match(text(tree), /Synthetic cancelled request/); assert.match(text(tree), /Record updated/);
  assert.doesNotMatch(text(tree), /Scan completed/);
  click(tree, "Open requests1"); tree = ui.render();
  assert.match(text(tree), /Waiting for claim/); assert.match(text(tree), /Queued/);
  assert.doesNotMatch(text(tree), /Current lease/); assert.match(text(tree), /window is full/);
});

test("native agents distinguish old registration from offline and show actual ownership", () => {
  const data = model(); data.agents[0].connected = false; data.agents[0].lastSeenAt = "2026-12-02T11:00:00Z"; data.agents[0].version = "Unknown";
  const tree = harness({ component: "V2Agents", data }).render(), output = text(tree);
  assert.match(output, /Synthetic Agent/); assert.match(output, /Synthetic Volume/);
  assert.match(output, /No recent report/); assert.match(output, /Not reported/);
  assert.match(output, /older report does not prove an agent is offline/);
  assert.equal(find(tree, "tbody").flatMap(body => find(body, "tr")).length, 1);
});

test("empty native pages render honest empty states without sample records", () => {
  const data = model(); data.agents = []; data.drives = [];
  assert.match(text(harness({ component: "V2Agents", data }).render()), /No agents registered yet/);
  const activity = harness({ component: "V2Activity", data });
  let tree = activity.render(); assert.match(text(tree), /No records in this window/);
  click(tree, "Open requests0"); tree = activity.render();
  assert.match(text(tree), /No open requests in this window/);
  assert.doesNotMatch(text(tree), /Synthetic Volume|Synthetic Agent|demo data|sample workspace/i);
});

test("every global V2 theme selector is gated by the owned body marker", () => {
  const postcss = nodeRequire("next/node_modules/postcss");
  const ast = postcss.parse(fs.readFileSync(path.join(source, "app/v2/v2-theme.css"), "utf8"));
  let rules = 0;
  ast.walkRules(rule => { rules++; for (const selector of rule.selectors) assert.ok(selector.trim().startsWith('body[data-driveos-ui="v2"]'), selector); });
  assert.ok(rules > 20, "Exercise the complete functional component theme");
});
