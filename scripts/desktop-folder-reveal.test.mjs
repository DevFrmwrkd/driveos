import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);
const desktop = process.env.DRIVEOS_TEST_DESKTOP_SOURCE_ROOT || fileURLToPath(new URL("../apps/desktop", import.meta.url));
function load(relative, replacement) {
  const filename = path.join(desktop, relative), module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: true },
  }).outputText;
  new Function("require", "module", "exports", "__dirname", "process", code)(
    replacement || require, module, module.exports, path.dirname(filename), process,
  );
  return module.exports;
}
const reveal = load("src/folderReveal.ts");
const backend = "https://synthetic-test.convex.cloud";
const status = roots => ({ connected: true, machineId: "machine-qa", tenantId: "tenant-qa", machineName: "Synthetic computer", convexUrl: backend, scanRoots: roots });
function link(filePath, patch = {}) {
  return `driveos://reveal?${new URLSearchParams({ v: "1", machine: "machine-qa", tenant: "tenant-qa", backend, path: filePath, ...patch })}`;
}
function fakeFiles(root, file, { actual = file, realRoot = root, symlink = false, directory = false, missing = false } = {}) {
  return {
    realpathSync(value) { if (value === root) return realRoot; if (value === file && !missing) return actual; throw new Error("missing"); },
    lstatSync(value) { if (value !== file || missing) throw new Error("missing"); return { isFile: () => !directory, isSymbolicLink: () => symlink }; },
    statSync(value) { return { dev: 1n, ino: value === root || value === realRoot ? 1n : 2n, isDirectory: () => true }; },
  };
}
function fixture(platform = "win32", options = {}) {
  const root = platform === "win32" ? "E:\\Tracked Media" : "/Volumes/Tracked Media";
  const file = platform === "win32" ? root + "\\Project A\\clip 你好.mov" : root + "/Project A/clip 你好.mov";
  const environment = { platform, files: fakeFiles(root, file, options) };
  return { root, file, environment, request: reveal.parseRevealLink(link(file)), status: status([root]) };
}

test("protocol preserves encoded Unicode, spaces, percent signs and plus signs without executing anything", () => {
  const file = "E:\\Tracked Media\\100% + clip 你好.mov", result = reveal.parseRevealLink(link(file));
  assert.equal(result.filePath, file);
  assert.equal(result.backend, backend);
  assert.equal(result.machineId, "machine-qa");
});

test("strict protocol shape rejects malformed, duplicate, extra and oversized URL fields", () => {
  const valid = link("E:\\Tracked Media\\clip.mov");
  for (const candidate of [
    "file:///E:/Tracked/clip.mov", valid.replace("reveal?", "run?"), valid.replace("reveal?", "reveal/open?"),
    valid.replace("reveal?", "person@reveal?"), valid.replace("reveal?", "reveal:123?"), valid + "#ignored",
    valid + "&machine=machine-qa", valid + "&command=cmd", valid.replace("v=1", "v=2"),
    valid.replace("machine=machine-qa", "machine="), valid.replace("tenant=tenant-qa&", ""),
    valid + " ", valid + "\n", valid.replace("machine-qa", "%ZZ"),
    link("E:\\Tracked\\clip\n.mov"), link("E:\\" + "x".repeat(4097)), "driveos:" + "x".repeat(16385),
  ]) assert.throws(() => reveal.parseRevealLink(candidate), /invalid/);
});

test("backend binding permits HTTPS deployment origins and loopback-only HTTP", () => {
  assert.equal(reveal.backendOrigin(backend + "/"), backend);
  assert.equal(reveal.backendOrigin("https://synthetic-test.convex.site:443/"), backend);
  assert.equal(reveal.backendOrigin("http://127.0.0.1:3260"), "http://127.0.0.1:3260");
  for (const value of ["http://example.com", "https://user:pass@example.com", backend + "/api", backend + "?token=secret", backend + "#x", "file:///tmp/test"])
    assert.throws(() => reveal.parseRevealLink(link("/tracked/file", { backend: value })), /invalid/);
});

for (const platform of ["win32", "darwin"]) {
  test(`${platform} tracked regular files resolve only after tenant, machine and deployment match`, () => {
    const f = fixture(platform);
    assert.equal(reveal.resolveRevealPath(f.request, f.status, f.environment), f.file);
    for (const patch of [{ connected: false }, { machineId: undefined }, { tenantId: undefined }, { convexUrl: undefined }])
      assert.throws(() => reveal.resolveRevealPath(f.request, { ...f.status, ...patch }, f.environment), /verify/);
    for (const patch of [{ machineId: "another-computer" }, { tenantId: "another-tenant" }, { convexUrl: "https://other.convex.cloud" }])
      assert.throws(() => reveal.resolveRevealPath(f.request, { ...f.status, ...patch }, f.environment), /different computer or workspace/);
  });
  test(`${platform} prefix siblings, missing drives, symlinks, directories and realpath escapes fail closed`, () => {
    const f = fixture(platform), api = platform === "win32" ? path.win32 : path.posix;
    const sibling = f.root + "-other" + api.sep + "clip.mov";
    assert.throws(() => reveal.resolveRevealPath({ ...f.request, filePath: sibling }, f.status, f.environment), /outside/);
    for (const options of [{ missing: true }, { symlink: true }, { directory: true }, { actual: api.join(api.parse(f.root).root, "Outside", "clip.mov") }]) {
      const blocked = fixture(platform, options);
      assert.throws(() => reveal.resolveRevealPath(blocked.request, blocked.status, blocked.environment), /unavailable/);
    }
  });
}

test("Windows refuses UNC, device, drive-relative, traversal, ADS and reserved filename paths", () => {
  const f = fixture();
  for (const filePath of [
    "\\\\server\\share\\clip.mov", "//server/share/clip.mov", "\\\\?\\E:\\Tracked Media\\clip.mov", "\\\\.\\NUL", "E:clip.mov",
    "E:\\Tracked Media\\..\\outside.mov", "E:\\Tracked Media\\.\\clip.mov", "E:\\Tracked Media\\clip.mov:stream",
    "E:\\Tracked Media\\CON.mov", "E:\\Tracked Media\\LPT1", "E:\\Tracked Media\\AUX\\clip.mov", "E:\\Tracked Media\\clip.mov.",
    "E:\\Tracked Media\\clip.mov ", "E:\\Tracked Media\\clip?.mov", "E:\\Tracked Media\\clip|.mov", "/Volumes/Tracked Media/clip.mov",
  ]) assert.throws(() => reveal.resolveRevealPath({ ...f.request, filePath }, f.status, f.environment), /supported local file/);
});

test("Mac refuses relative, double-root, Windows-style and traversal paths", () => {
  const f = fixture("darwin");
  for (const filePath of ["Volumes/Tracked/file.mov", "//network/share/file.mov", "/Volumes/Tracked Media/../outside.mov", "/Volumes/Tracked Media/./file.mov", "/Volumes/Tracked Media/file\\..mov", "C:\\media\\file.mov"])
    assert.throws(() => reveal.resolveRevealPath({ ...f.request, filePath }, f.status, f.environment), /supported local file/);
});

test("case-sensitive Windows siblings require the tracked ancestor's physical identity", () => {
  const root = "C:\\Media", file = "C:\\media\\private.mov";
  const ids = new Map([[root, 11n], ["C:\\media", 12n], ["C:\\", 13n]]);
  const files = {
    realpathSync: value => value,
    lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
    statSync(value, options) {
      assert.equal(options.bigint, true);
      assert.ok(ids.has(value), `Unexpected directory ${value}`);
      return { dev: 1n, ino: ids.get(value), isDirectory: () => true };
    },
  };
  assert.equal(path.win32.relative(root, file), "private.mov", "lexical Windows containment alone folds case");
  assert.throws(() => reveal.resolveRevealPath(reveal.parseRevealLink(link(file)), status([root]), { platform: "win32", files }), /unavailable/);
  assert.equal(reveal.resolveRevealPath(reveal.parseRevealLink(link(root + "\\private.mov")), status([root]), { platform: "win32", files }), root + "\\private.mov");
});

test("ordinary case-insensitive Windows spelling and drive-letter aliases still resolve", () => {
  const root = "e:\\tracked media", file = "E:\\TRACKED MEDIA\\Project\\clip.mov", actual = "E:\\Tracked Media\\Project\\clip.mov";
  const files = {
    realpathSync: () => actual,
    lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
    statSync(value) { return { dev: 1n, ino: value.toLowerCase() === root.toLowerCase() ? 11n : 12n, isDirectory: () => true }; },
  };
  assert.equal(reveal.resolveRevealPath(reveal.parseRevealLink(link(file)), status([root]), { platform: "win32", files }), actual);
});

test("directory ownership uses full bigint indexes and fails closed when identity cannot be established", () => {
  const f = fixture(), rootIndex = 9007199254740992n, siblingIndex = rootIndex + 1n;
  assert.equal(Number(rootIndex), Number(siblingIndex), "a numeric stat identity could collide");
  for (const mode of ["rounded-index", "different-device", "zero-index", "missing-root"]) {
    const files = { ...f.environment.files,
      realpathSync: value => value === f.file ? f.file.toUpperCase() : value,
      statSync(value) {
      if (mode === "missing-root" && value === f.root) throw new Error("drive disconnected");
      return { dev: mode === "different-device" && value !== f.root ? 2n : 1n,
        ino: mode === "zero-index" ? 0n : mode === "different-device" ? 1n : value === f.root ? rootIndex : siblingIndex,
        isDirectory: () => true };
    } };
    assert.throws(() => reveal.resolveRevealPath(f.request, f.status, { platform: "win32", files }), /unavailable/, mode);
  }
});

test("actual native filesystem checks reject link escapes and retain the original file", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-reveal-qa-")), tracked = path.join(root, "tracked"), outside = path.join(root, "outside");
  fs.mkdirSync(tracked); fs.mkdirSync(outside);
  const file = path.join(tracked, "clip.mov"), outsideFile = path.join(outside, "clip.mov");
  fs.writeFileSync(file, "synthetic media"); fs.writeFileSync(outsideFile, "outside media");
  const relative = path.relative(os.tmpdir(), root);
  assert.ok(relative.startsWith("driveos-reveal-qa-") && !relative.includes(path.sep));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const request = reveal.parseRevealLink(link(file));
  assert.equal(reveal.resolveRevealPath(request, status([tracked])), fs.realpathSync(file));
  assert.equal(fs.readFileSync(file, "utf8"), "synthetic media");
  if (process.platform === "win32") {
    const driveAlias = tracked.replace(/^[a-z]:/i, match => match.toLowerCase());
    assert.equal(reveal.resolveRevealPath(request, status([driveAlias])), fs.realpathSync(file));
    const spellingAlias = tracked.toUpperCase();
    assert.equal(fs.statSync(spellingAlias, { bigint: true }).ino, fs.statSync(tracked, { bigint: true }).ino);
    assert.equal(reveal.resolveRevealPath(request, status([spellingAlias])), fs.realpathSync(file));
  }
  const alias = path.join(tracked, "link");
  fs.symlinkSync(outside, alias, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => reveal.resolveRevealPath({ ...request, filePath: path.join(alias, "clip.mov") }, status([tracked])), /unavailable/);
  // A root explicitly tracked through an alias still owns its real descendants.
  assert.equal(reveal.resolveRevealPath({ ...request, filePath: path.join(alias, "clip.mov") }, status([alias])), fs.realpathSync(outsideFile));
});

function queueFixture(overrides = {}) {
  const f = fixture(), calls = [], notices = [];
  const deps = {
    getStatus: async () => { calls.push("verify"); return f.status; },
    confirm: async target => { calls.push(["confirm", target]); return true; },
    reveal: target => calls.push(["reveal", target]),
    notify: async message => notices.push(message), environment: f.environment, ...overrides,
  };
  return { ...f, calls, notices, deps, queue: reveal.createFolderRevealQueue(deps) };
}

test("cold-start links wait for ready, then verify, confirm, reverify and reveal only the selected file", async () => {
  const f = queueFixture();
  assert.equal(f.queue.enqueue(link(f.file)), true);
  assert.deepEqual(f.calls, []);
  f.queue.start(); await f.queue.drained();
  assert.deepEqual(f.calls, ["verify", ["confirm", f.file], "verify", ["reveal", f.file]]);
  assert.deepEqual(f.notices, []);
});

test("Cancel never invokes file-manager reveal and repeated in-flight protocol events show only one dialog", async () => {
  let release;
  const f = queueFixture({ confirm: async () => new Promise(resolve => { release = resolve; }) });
  f.queue.start(); f.queue.enqueue(link(f.file));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.queue.enqueue(link(f.file)), false);
  release(false); await f.queue.drained();
  assert.deepEqual(f.calls, ["verify"]);
  assert.deepEqual(f.notices, []);
});

test("bounded serial queue discards duplicate/excess handoffs and never stacks confirmation prompts", async () => {
  let open = 0, maximum = 0;
  const f = queueFixture({ confirm: async () => { maximum = Math.max(maximum, ++open); await new Promise(resolve => setImmediate(resolve)); open--; return false; } });
  for (let index = 0; index < 5; index++) assert.equal(f.queue.enqueue(link(f.file, { machine: `machine-qa-${index}` })), true);
  assert.equal(f.queue.enqueue(link(f.file)), false);
  f.queue.start(); await f.queue.drained();
  assert.equal(f.notices.length, 5);
  assert.equal(maximum, 0); // wrong-machine requests never reach a prompt
  f.queue.enqueue(link(f.file)); await f.queue.drained();
  assert.equal(maximum, 1);
});

test("missing identity, unavailable files and malformed links cannot prompt or open a folder", async () => {
  for (const mode of ["identity", "missing", "invalid"]) {
    const f = queueFixture(mode === "identity" ? { getStatus: async () => { throw new Error("Connection unavailable"); } } : {});
    if (mode === "missing") f.deps.environment.files = fakeFiles(f.root, f.file, { missing: true });
    f.queue.start(); f.queue.enqueue(mode === "invalid" ? "driveos://reveal?bad=1" : link(f.file)); await f.queue.drained();
    assert.equal(f.notices.length, 1);
    assert.equal(f.calls.some(entry => Array.isArray(entry) && ["confirm", "reveal"].includes(entry[0])), false);
  }
});

test("identity/root/path changes during confirmation are checked again before the file manager opens", async () => {
  for (const mode of ["identity", "roots", "path"]) {
    let verified = 0;
    const f = queueFixture();
    f.deps.getStatus = async () => {
      if (++verified === 2) {
        if (mode === "identity") return { ...f.status, tenantId: "another-tenant" };
        if (mode === "roots") return { ...f.status, scanRoots: [] };
        f.deps.environment.files = fakeFiles(f.root, f.file, { actual: f.root + "\\other.mov" });
      }
      return f.status;
    };
    f.queue.start(); f.queue.enqueue(link(f.file)); await f.queue.drained();
    assert.equal(f.notices.length, 1);
    assert.equal(f.calls.some(entry => Array.isArray(entry) && entry[0] === "reveal"), false);
  }
});

test("launch argv ignores other schemes and bounds protocol candidates", () => {
  const args = ["DriveOS.exe", "--flag", "file:///C:/temp/a.mov", ...Array.from({ length: 10 }, (_, i) => `driveos://reveal?test=${i}`)];
  assert.deepEqual(reveal.folderLinksFromArguments(args), args.slice(3, 8));
});

test("verified identity bridge performs the read-only command and refuses failed or incomplete replies", async () => {
  for (const [reply, error, expected] of [
    [status(["E:\\Tracked"]), null, true], [{ connected: true, scanRoots: [] }, null, false], [status([]), { code: 1 }, false], [null, null, false],
  ]) {
    const calls = [], module = load("src/agentBridge.ts", name => {
      if (name === "electron") return { app: { isPackaged: false } };
      if (name === "child_process") return { execFile(_binary, args, options, callback) { calls.push({ args, options }); callback(error, JSON.stringify(reply), ""); } };
      return require(name);
    });
    if (expected) assert.equal((await module.getRevealStatus()).machineId, "machine-qa");
    else await assert.rejects(module.getRevealStatus(), /could not verify/);
    assert.deepEqual(calls[0].args.slice(-3), ["status", "--json", "--verify-identity"]);
    assert.equal(calls[0].options.timeout, 15000);
  }
});

test("packaged protocol configuration and native reveal wiring preserve the Cancel default", () => {
  const main = fs.readFileSync(path.join(desktop, "src/main.ts"), "utf8"), config = fs.readFileSync(path.join(desktop, "electron-builder.yml"), "utf8");
  assert.match(config, /protocols:[\s\S]*schemes:\s*\n\s*- driveos/);
  assert.match(main, /if \(app\.isPackaged\) app\.setAsDefaultProtocolClient\("driveos"\)/);
  assert.match(main, /buttons: \["Show in folder", "Cancel"\], defaultId: 1, cancelId: 1/);
  assert.match(main, /shell\.showItemInFolder\(filePath\)/);
  assert.doesNotMatch(main, /shell\.openPath/);
  assert.match(main, /app\.on\("open-url"/);
  assert.match(main, /app\.on\("second-instance"/);
  assert.match(main, /folderReveals\.start\(\)/);
});

async function mainProcess({ platform = "win32", packaged = true, initial = true, approved = true } = {}) {
  const f = fixture(platform), events = new Map(), calls = [], queues = [];
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const electron = {
    app: { isPackaged: packaged, requestSingleInstanceLock: () => true, quit() {},
      whenReady: () => ready, on: (name, handler) => events.set(name, handler), dock: { hide() {} },
      setAsDefaultProtocolClient: scheme => calls.push(["protocol", scheme]),
    },
    BrowserWindow: class { webContents = { send() {} }; constructor() { calls.push(["window"]); } loadFile() {} on() {} show() {} focus() {} },
    Tray: class { on() {} setContextMenu() {} setToolTip() {} },
    Menu: { buildFromTemplate: template => template }, ipcMain: { handle() {} },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: () => ({}) }) },
    shell: { showItemInFolder: target => calls.push(["reveal", target]) },
    dialog: { async showMessageBox(options) { calls.push(["dialog", options]); return { response: approved ? 0 : 1 }; } },
  };
  const filename = path.join(desktop, "src/main.ts"), code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", "__dirname", "process", "setInterval", code)(name => {
    if (name === "electron") return electron;
    if (name === "auto-launch") return class {};
    if (name === "./agentBridge") return {
      getStatus: async () => ({ connected: false, paused: false, scanRoots: [] }),
      getRevealStatus: async () => { calls.push(["identity"]); return f.status; },
    };
    if (name === "./folderReveal") return { ...reveal, createFolderRevealQueue(deps) {
      const queue = reveal.createFolderRevealQueue({ ...deps, environment: f.environment }); queues.push(queue); return queue;
    } };
    return require(name);
  }, module, module.exports, path.dirname(filename), {
    platform, argv: ["synthetic.exe", ...(initial ? [link(f.file)] : [])], resourcesPath: "",
  }, () => 1);
  assert.equal(calls.length, 0, "native work must wait for app readiness");
  resolveReady();
  await new Promise(resolve => setImmediate(resolve));
  await queues[0].drained();
  return { ...f, calls, events, queue: queues[0] };
}

test("actual main-process Windows launch and second-instance events use the same verified reveal queue", async () => {
  const f = await mainProcess();
  assert.equal(f.calls.filter(entry => entry[0] === "reveal").length, 1);
  assert.deepEqual(f.calls.find(entry => entry[0] === "protocol"), ["protocol", "driveos"]);
  const approval = f.calls.find(entry => entry[0] === "dialog")[1];
  assert.deepEqual(approval.buttons, ["Show in folder", "Cancel"]);
  assert.equal(approval.defaultId, 1); assert.equal(approval.cancelId, 1);
  assert.match(approval.detail, /clip 你好\.mov/);
  f.events.get("second-instance")({}, ["synthetic.exe", link(f.file)]);
  await f.queue.drained();
  assert.equal(f.calls.filter(entry => entry[0] === "reveal").length, 2);
  assert.equal(f.calls.filter(entry => entry[0] === "identity").length, 4);
});

test("actual Mac open-url handoff honors Cancel and development never changes protocol ownership", async () => {
  const f = await mainProcess({ platform: "darwin", packaged: false, initial: false, approved: false });
  let prevented = false;
  f.events.get("open-url")({ preventDefault() { prevented = true; } }, link(f.file));
  await f.queue.drained();
  assert.equal(prevented, true);
  assert.equal(f.calls.filter(entry => entry[0] === "dialog").length, 1);
  assert.equal(f.calls.some(entry => entry[0] === "reveal" || entry[0] === "protocol"), false);
});
