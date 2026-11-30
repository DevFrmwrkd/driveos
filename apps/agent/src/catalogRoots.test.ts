import assert from "node:assert/strict";
import test from "node:test";
import { registeredWatchRoot, verifiedCatalogRoot, withoutScanRoot } from "./catalogRoots.js";

const directory = { realPath: "d:\\studio", device: "1", inode: "20", birthtime: "30" };

test("Windows root aliases adopt the stored prefix only for the same physical directory", () => {
  const inspected: string[] = [];
  assert.equal(verifiedCatalogRoot("d:/studio", "D:\\STUDIO", "win32", root => {
    inspected.push(root); return { ...directory };
  }), "D:\\STUDIO");
  assert.deepEqual(inspected, ["d:/studio", "D:\\STUDIO"]);
});

test("case-sensitive Windows folders cannot redirect a scan or watcher to a distinct root", () => {
  for (const changed of [{ inode: "21" }, { device: "2" }, { birthtime: "31" }]) {
    assert.throws(() => verifiedCatalogRoot("D:\\Studio", "D:\\STUDIO", "win32", root =>
      root === "D:\\Studio" ? directory : { ...directory, ...changed }), /different physical directory/);
  }
});

test("missing or unavailable physical identities cannot authorize Windows prefix adoption", () => {
  for (const unavailable of ["D:\\Studio", "D:\\STUDIO"]) {
    assert.throws(() => verifiedCatalogRoot("D:\\Studio", "D:\\STUDIO", "win32", root => {
      if (root === unavailable) throw new Error("ENOENT or access denied");
      return directory;
    }), /Cannot verify/);
  }
  assert.throws(() => verifiedCatalogRoot("D:\\Studio", "D:\\STUDIO", "win32", () => ({ ...directory, inode: "0" })), /Cannot verify/);
});

test("unchanged roots, POSIX roots and old-backend fallback preserve their existing behavior", () => {
  const unexpected = () => { throw new Error("Unexpected physical identity read"); };
  assert.equal(verifiedCatalogRoot("D:\\Studio", "D:\\Studio", "win32", unexpected), "D:\\Studio");
  assert.equal(verifiedCatalogRoot("d:/studio", undefined, "win32", unexpected), "d:/studio");
  assert.equal(verifiedCatalogRoot("/Studio", "/Studio", "linux", unexpected), "/Studio");
  assert.throws(() => verifiedCatalogRoot("/Studio", "/studio", "linux", unexpected), /different catalog root/);
  assert.throws(() => verifiedCatalogRoot("D:\\Studio", "D:\\Other", "win32", unexpected), /different catalog root/);
});

test("forgetting a Windows alias removes every scheduled spelling without removing child or neighboring roots", () => {
  const roots = ["D:\\Studio", "d:/STUDIO/", "D:\\Studio\\.", "D:\\Studio\\Episode", "D:\\Studio-backup", "E:\\Studio"];
  const original = [...roots];
  assert.deepEqual(withoutScanRoot(roots, "d:/studio", "win32"), ["D:\\Studio\\Episode", "D:\\Studio-backup", "E:\\Studio"]);
  assert.deepEqual(roots, original);
});

test("forgetting a UNC alias removes its configured root while preserving other shares", () => {
  const roots = ["\\\\Server\\Share\\Studio", "//server/share/STUDIO/", "\\\\Server\\Other\\Studio", "\\\\Other\\Share\\Studio"];
  assert.deepEqual(withoutScanRoot(roots, "//SERVER/share/studio", "win32"), ["\\\\Server\\Other\\Studio", "\\\\Other\\Share\\Studio"]);
});

test("forgetting POSIX roots preserves case-sensitive and literal-backslash distinctions", () => {
  const roots = ["/media/Studio", "/media/studio", "/media/Studio/Child", "/media/Studio\\Child"];
  assert.deepEqual(withoutScanRoot(roots, "/media/Studio/./", "linux"), ["/media/studio", "/media/Studio/Child", "/media/Studio\\Child"]);
  assert.deepEqual(withoutScanRoot(roots, "/media/Studio\\Child", "darwin"), ["/media/Studio", "/media/studio", "/media/Studio/Child"]);
});

test("Windows nested watcher roots use stored root spelling and actual child names", () => {
  const physical = new Map([["d:/studio", "D:\\Studio"], ["d:/STUDIO/episode", "D:\\Studio\\Episode"]]);
  const actual = registeredWatchRoot("d:/studio", "d:/STUDIO/episode", "D:\\STUDIO", "win32", value => physical.get(value)!);
  assert.equal(actual, "D:\\STUDIO\\Episode");
});

test("watcher rebasing rejects unrelated server roots and resolved junction escapes", () => {
  assert.throws(() => registeredWatchRoot("D:\\Studio", "D:\\Studio\\Episode", "D:\\Other", "win32"), /different catalog root/);
  assert.throws(() => registeredWatchRoot("D:\\Studio", "D:\\Studio\\Episode", "d:/studio", "win32",
    value => value === "D:\\Studio" ? value : "E:\\Outside"), /outside the registered catalog root/);
});

test("POSIX watcher paths retain case and do not use Windows filesystem aliases", () => {
  assert.equal(registeredWatchRoot("/Studio", "/Studio/Episode", "/Studio", "linux", () => { throw new Error("unexpected realpath"); }), "/Studio/Episode");
  assert.throws(() => registeredWatchRoot("/Studio", "/Studio/Episode", "/studio", "linux"), /different catalog root/);
  assert.throws(() => registeredWatchRoot("/Studio", "/studio/Episode", "/Studio", "linux"), /outside the registered catalog root/);
});
