import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const source = process.env.DRIVEOS_TEST_WEB_SOURCE_ROOT || fileURLToPath(new URL("../apps/web/src", import.meta.url));
function compiled(relative) {
  const filename = path.join(source, relative);
  return ts.transpileModule(fs.readFileSync(filename, "utf8"), { fileName: filename, compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
}
const helperModule = { exports: {} };
new Function("module", "exports", compiled("lib/file-location.ts"))(helperModule, helperModule.exports);
const { canonicalRevealBackend, isRevealPath, revealLocationUrl, fileLocationContext } = helperModule.exports;
const valid = { machineId: "machine-one", tenantId: "tenant-one", platform: "darwin", backendUrl: "https://sample.convex.cloud", path: "/Volumes/My Book/Project/clip.mov" };
const location = { machineId: valid.machineId, tenantId: valid.tenantId, source: "local", drive: "drive-one", path: valid.path };
const machine = { _id: valid.machineId, tenantId: valid.tenantId, name: "Studio Mac", platform: "darwin" };
const drive = { tenantId: valid.tenantId, machineId: valid.machineId, name: "My Book", status: "online" };

test("reveal links encode only the intended machine, tenant, backend, and exact local path", () => {
  const original = "/Volumes/My Book/Project/日本語 + 100% #1.mov";
  const parsed = new URL(revealLocationUrl({ ...valid, path: original }));
  assert.equal(parsed.protocol, "driveos:");
  assert.equal(parsed.hostname, "reveal");
  assert.deepEqual([...parsed.searchParams.keys()].sort(), ["backend", "machine", "path", "tenant", "v"]);
  assert.equal(parsed.searchParams.get("path"), original);
  assert.equal(parsed.searchParams.get("machine"), valid.machineId);
  assert.equal(parsed.searchParams.get("tenant"), valid.tenantId);
  assert.equal(parsed.searchParams.get("backend"), valid.backendUrl);
  assert.equal(parsed.searchParams.get("v"), "1");
  assert.equal(parsed.hash, "");
});

test("backend identity is a canonical deployment origin and accepts only secure or local transport", () => {
  assert.equal(canonicalRevealBackend("https://sample.convex.site/"), "https://sample.convex.cloud");
  assert.equal(canonicalRevealBackend("https://sample.convex.cloud/"), "https://sample.convex.cloud");
  assert.equal(canonicalRevealBackend("http://127.0.0.1:3260/"), "http://127.0.0.1:3260");
  assert.equal(canonicalRevealBackend("http://[::1]:3260/"), "http://[::1]:3260");
  for (const backendUrl of ["http://public.example", "file:///tmp/file", "javascript:alert(1)", "https://user:password@example.com", "https://sample.convex.cloud/api", "https://sample.convex.cloud/?token=private", "https://sample.convex.cloud/#fragment", "", "x".repeat(2049)]) {
    assert.equal(revealLocationUrl({ ...valid, backendUrl }), null, backendUrl);
  }
});

test("Windows and POSIX paths must be absolute, bounded, unambiguous local locations", () => {
  assert.equal(isRevealPath("E:\\Project\\clip + 100%.mov", "win32"), true);
  assert.equal(isRevealPath("E:/Project/日本語.mov", "win32"), true);
  assert.equal(isRevealPath(valid.path, "darwin"), true);
  assert.equal(isRevealPath("/media/project/clip.mov", "linux"), true);
  for (const filePath of ["relative/file.mov", "file:///Volumes/a.mov", "//server/share/a.mov", "/Volumes/../private/a.mov", "/Volumes/./a.mov", "/Volumes/evil\\a.mov", "/Volumes/a\u0000.mov", "/" + "a".repeat(4096)]) {
    assert.equal(isRevealPath(filePath, "darwin"), false, filePath);
  }
  for (const filePath of ["\\\\server\\share\\a.mov", "\\\\?\\C:\\a.mov", "C:relative.mov", "C:\\folder\\..\\a.mov", "C:\\folder\\.\\a.mov", "C:\\a.mov:stream", "C:\\folder\\a?.mov", "C:\\CON.txt", "C:\\a.\\b.mov", "C:\\a \\b.mov", "C:\\a\n.mov"]) {
    assert.equal(isRevealPath(filePath, "win32"), false, filePath);
  }
  assert.equal(isRevealPath(valid.path, "unknown"), false);
});

test("missing or malformed ownership cannot produce a desktop link", () => {
  for (const input of [{ machineId: "" }, { machineId: "machine/other" }, { tenantId: "wrong?tenant" }, { tenantId: undefined }, { platform: undefined }, { path: undefined }])
    assert.equal(revealLocationUrl({ ...valid, ...input }), null);
});

test("location labels require matching tenant and computer metadata rather than a drive ID alone", () => {
  assert.deepEqual(fileLocationContext(location, [machine], { "drive-one": drive }), {
    computerName: "Studio Mac", driveName: "My Book", platform: "darwin", local: true, label: "Open in Finder",
    explanation: "Open this page on Studio Mac with My Book connected. The desktop app checks this computer before opening the folder.",
  });
  for (const [machines, drives] of [
    [[{ ...machine, tenantId: "foreign" }], { "drive-one": drive }],
    [[machine], { "drive-one": { ...drive, tenantId: "foreign" } }],
    [[machine], { "drive-one": { ...drive, machineId: "another-computer" } }],
    [[machine], Object.create({ "drive-one": drive })],
    [[], { "drive-one": drive }],
  ]) assert.equal(fileLocationContext(location, machines, drives).local, false);
  assert.equal(fileLocationContext({ ...location, drive: "constructor" }, [machine], {}).local, false);
  assert.equal(fileLocationContext({ ...location, source: "cloud" }, [machine], { "drive-one": drive }).local, false);
  assert.equal(fileLocationContext({ ...location, source: undefined }, [machine], { "drive-one": drive }).local, false);
});

const jsx = (type, props, key) => ({ type, props: props || {}, key });
function harness(patch = {}, database = {}) {
  const states = [], copies = [], notices = [];
  let cursor;
  const db = { machines: [machine], driveById: { "drive-one": drive }, ...database };
  let copyTransport = async value => { copies.push(value); };
  const dependencies = {
    react: { useState(initial) { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], next => { states[index] = next; }]; } },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "@/data": { DB: db },
    "@/lib/file-location": helperModule.exports,
  };
  const module = { exports: {} };
  new Function("require", "module", "exports", "navigator", compiled("components/file-location-actions.tsx"))(
    name => name.endsWith(".module.css") ? { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) } : dependencies[name] || assert.fail(`Unexpected dependency ${name}`),
    module, module.exports, { clipboard: { writeText: value => copyTransport(value) } },
  );
  const props = { location, backendUrl: valid.backendUrl, toast: (...args) => notices.push(args), ...patch };
  return { copies, notices, db, props, copyTransport(next) { copyTransport = next; }, render() { cursor = 0; return module.exports.FileLocationActions(props); } };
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
const button = tree => [...nodes(tree)].find(node => node.type === "button");
const link = tree => [...nodes(tree)].find(node => node.type === "a");

test("actual component shows the target computer, drive and desktop requirement without launching anything on render", () => {
  const ui = harness();
  const tree = ui.render();
  assert.match(text(tree), /Computer: Studio Mac · Drive: My Book/);
  assert.match(text(tree), /Open in Finder/);
  assert.match(text(tree), /updated DriveOS desktop app with folder-opening support/);
  assert.equal(new URL(link(tree).props.href).searchParams.get("path"), valid.path);
  assert.deepEqual(ui.copies, []);
  assert.deepEqual(ui.notices, []);
  link(tree).props.onClick();
  assert.match(text(ui.render()), /If no app opens, install a release with folder-opening support/);
  assert.deepEqual(ui.copies, []);
});

test("Copy path copies the exact stored path only after a click and reports success", async () => {
  const ui = harness();
  await button(ui.render()).props.onClick();
  assert.deepEqual(ui.copies, [valid.path]);
  assert.match(text(ui.render()), /Path copied/);
  assert.deepEqual(ui.notices, [["Path copied", "copy", "ok"]]);
});

test("clipboard errors retain the path and provide a manual fallback without claiming success", async () => {
  const ui = harness();
  ui.copyTransport(async () => { throw new Error("Permission denied"); });
  await button(ui.render()).props.onClick();
  assert.match(text(ui.render()), /Could not copy.*copy it manually/);
  assert.doesNotMatch(text(ui.render()), /Path copied/);
  assert.equal(ui.props.location.path, valid.path);
  assert.equal(ui.notices[0][2], "risk");
});

test("cloud, missing metadata and unsafe paths remain copy-only; missing paths disable copying", async () => {
  for (const override of [{ source: "cloud" }, { machineId: "other" }, { tenantId: "foreign" }, { drive: "constructor" }, { path: "/Volumes/../private/a.mov" }]) {
    const ui = harness({ location: { ...location, ...override } });
    assert.equal(link(ui.render()), undefined);
    assert.equal(button(ui.render()).props.disabled, false);
  }
  const empty = harness({ location: { ...location, path: undefined } });
  assert.equal(button(empty.render()).props.disabled, true);
  await button(empty.render()).props.onClick();
  assert.deepEqual(empty.copies, []);
});

test("a last-reported offline drive is explained while the desktop remains authoritative for current availability", () => {
  const ui = harness({}, { driveById: { "drive-one": { ...drive, status: "offline" } } });
  assert.match(text(ui.render()), /last reported disconnected.*Reconnect My Book on Studio Mac/);
  assert.ok(link(ui.render()));
});

test("Windows target uses File Explorer and the encoded Windows path", () => {
  const filePath = "E:\\Project\\日本語 + 100%.mov";
  const ui = harness({ location: { ...location, path: filePath } }, { machines: [{ ...machine, platform: "win32", name: "Edit PC" }] });
  assert.match(text(ui.render()), /Open in File Explorer/);
  assert.equal(new URL(link(ui.render()).props.href).searchParams.get("path"), filePath);
});
