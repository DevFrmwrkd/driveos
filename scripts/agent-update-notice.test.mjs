import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const source = process.env.DRIVEOS_TEST_WEB_SOURCE_ROOT || fileURLToPath(new URL("../apps/web/src", import.meta.url));
const filename = path.join(source, "components/agent-update-notice.tsx");
const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), { fileName: filename, compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
} }).outputText;
const jsx = (type, props, key) => ({ type, props: props || {}, key });
const currentKey = "driveos:agent-update:1.2.6", previousKey = "driveos:agent-update:1.2.5";

/** Run the actual notice and its mount effect with only the React/browser
 * boundary substituted. Shared storage lets each test simulate a remount. */
function harness({ storage = new Map(), blocked = false } = {}) {
  const states = [], pending = [], reads = [], writes = [];
  let cursor = 0, mounted = false, dirty = false;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = initial;
      return [states[index], next => { if (!Object.is(states[index], next)) { states[index] = next; dirty = true; } }];
    },
    useEffect(effect) { if (!mounted) pending.push(effect); },
  };
  const window = { sessionStorage: {
    getItem(key) { reads.push(key); if (blocked) throw new Error("Storage blocked"); return storage.get(key) ?? null; },
    setItem(key, value) { writes.push([key, value]); if (blocked) throw new Error("Storage blocked"); storage.set(key, value); },
  } };
  const exports = {};
  const require = name => {
    if (name === "react") return hooks;
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name.endsWith(".module.css")) return { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
    throw Error(`Unexpected update notice dependency ${name}`);
  };
  new Function("require", "exports", "window", compiled)(require, exports, window);
  return { reads, writes, storage, render() {
    let tree, attempts = 0;
    do {
      assert.ok(attempts++ < 4, "Notice effects must settle without a render loop");
      cursor = 0; dirty = false; tree = exports.AgentUpdateNotice();
      mounted = true;
      for (const effect of pending.splice(0)) effect();
    } while (dirty);
    return tree;
  } };
}
function* nodes(tree) {
  if (Array.isArray(tree)) { for (const child of tree) yield* nodes(child); return; }
  if (!tree || typeof tree !== "object") return;
  yield tree; yield* nodes(tree.props.children);
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  return tree && typeof tree === "object" ? text(tree.props.children) : "";
}
const dismiss = tree => [...nodes(tree)].find(node => node.type === "button");

test("the release notice explains one-click automation, approval boundaries, and pins all update destinations to 1.2.6", () => {
  const ui = harness(), tree = ui.render();
  assert.equal(tree.props["aria-label"], "DriveOS app update");
  assert.match(text(tree), /DriveOS 1\.2\.6 is ready/);
  assert.match(text(tree), /scan progress, clearer failures, and Open in Finder \/ File Explorer/);
  assert.match(text(tree), /Click Scan & Analyze once; tagging is automatic/);
  assert.match(text(tree), /Moves and deletion still need approval/);
  assert.match(text(tree), /Quit DriveOS before installing; your settings and tracked folders stay/);
  const links = [...nodes(tree)].filter(node => node.type === "a");
  assert.deepEqual(links.map(node => node.props.href), [
    "https://github.com/DevFrmwrkd/driveos/releases/download/desktop-v1.2.6/DriveOS-Agent-win.exe",
    "https://github.com/DevFrmwrkd/driveos/releases/download/desktop-v1.2.6/DriveOS-Agent-mac.dmg",
    "https://github.com/DevFrmwrkd/driveos/releases/tag/desktop-v1.2.6",
  ]);
  for (const link of links) { assert.equal(link.props.target, "_blank"); assert.match(link.props.rel, /noopener/); }
  assert.equal(dismiss(tree).props["aria-label"], "Dismiss DriveOS 1.2.6 update notice");
  assert.deepEqual(ui.writes, [], "Rendering the announcement must not change a user's dismissal preference");
});

test("dismissing the previous release does not hide the new announcement", () => {
  const ui = harness({ storage: new Map([[previousKey, "dismissed"]]) });
  assert.ok(ui.render());
  assert.deepEqual(ui.reads, [currentKey]);
  assert.deepEqual(ui.writes, []);
});

test("dismissal hides this release immediately and survives remount without overwriting the previous preference", () => {
  const storage = new Map([[previousKey, "dismissed"]]), ui = harness({ storage });
  dismiss(ui.render()).props.onClick();
  assert.equal(ui.render(), null);
  assert.deepEqual(ui.writes, [[currentKey, "dismissed"]]);
  assert.equal(storage.get(previousKey), "dismissed");
  assert.equal(harness({ storage }).render(), null);
});

test("a stored 1.2.6 dismissal is honored on mount without rewriting storage", () => {
  const ui = harness({ storage: new Map([[currentKey, "dismissed"]]) });
  assert.equal(ui.render(), null);
  assert.deepEqual(ui.writes, []);
});

test("blocked browser storage still allows reading the notice and dismissing the current view", () => {
  const ui = harness({ blocked: true });
  const tree = ui.render(); assert.ok(tree);
  dismiss(tree).props.onClick();
  assert.equal(ui.render(), null);
  assert.deepEqual(ui.writes, [[currentKey, "dismissed"]]);
});
