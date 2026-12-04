import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import test from "node:test";
import { verifyDesktopFolderReveal, windowsFolderEvidence } from "./verify-desktop-folder-reveal.mjs";

test("native folder gate refuses local runs and paths outside the owned runner fixture before touching native apps", async () => {
  const previousActions = process.env.GITHUB_ACTIONS, previousTemp = process.env.RUNNER_TEMP;
  const root = path.join(os.tmpdir(), "native-gate-guard"), fixture = path.join(root, "fixture");
  let nativeCalls = 0;
  const input = { fixture, home: path.join(fixture, "home"), profile: path.join(fixture, "profile"),
    evidence: path.join(fixture, "evidence"), executable: path.join(fixture, "application"), platform: "win",
    main: { send() { nativeCalls++; throw new Error("Native access must not occur"); } } };
  try {
    process.env.GITHUB_ACTIONS = "false";
    process.env.RUNNER_TEMP = root;
    await assert.rejects(verifyDesktopFolderReveal(input), /disposable hosted runner/);
    process.env.GITHUB_ACTIONS = "true";
    delete process.env.RUNNER_TEMP;
    await assert.rejects(verifyDesktopFolderReveal(input));
    process.env.RUNNER_TEMP = root;
    await assert.rejects(verifyDesktopFolderReveal({ ...input, fixture: path.join(os.tmpdir(), "outside-runner") }));
    for (const key of ["home", "profile", "evidence", "executable"])
      await assert.rejects(verifyDesktopFolderReveal({ ...input, [key]: path.join(root, "outside-fixture") }));
    assert.equal(nativeCalls, 0);
  } finally {
    if (previousActions === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = previousActions;
    if (previousTemp === undefined) delete process.env.RUNNER_TEMP; else process.env.RUNNER_TEMP = previousTemp;
  }
});

test("Explorer proof requires the containing view and listed physical file, with highlighting reported separately", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-native-proof-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("driveos-native-proof-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const media = path.join(root, "media"), other = path.join(root, "other");
  fs.mkdirSync(media); fs.mkdirSync(other);
  const selected = path.join(media, "Native & keep.mov"), unrelated = path.join(other, "Native & keep.mov");
  fs.writeFileSync(selected, "synthetic selected file"); fs.writeFileSync(unrelated, "unrelated file");
  const view = { folder: media, items: [selected], selected: [] };
  assert.deepEqual(windowsFolderEvidence({ windows: [view] }, media, selected), { opened: true, selected: false });
  assert.deepEqual(windowsFolderEvidence({ windows: [{ ...view, selected: [selected] }] }, media, selected), { opened: true, selected: true });
  assert.equal(windowsFolderEvidence({ windows: [{ ...view, items: [] }] }, media, selected).opened, false);
  assert.equal(windowsFolderEvidence({ windows: [{ ...view, folder: other }] }, media, selected).opened, false);
  assert.equal(windowsFolderEvidence({ windows: [{ ...view, items: [unrelated] }] }, media, selected).opened, false);
  assert.equal(windowsFolderEvidence({ windows: [{ ...view, items: [], selected: [selected] }] }, media, selected).opened, false);
  const alias = path.join(root, "alias");
  fs.symlinkSync(media, alias, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(windowsFolderEvidence({ windows: [{ folder: alias, items: [path.join(alias, path.basename(selected))], selected: [] }] }, media, selected), { opened: true, selected: false });
  assert.equal(fs.readFileSync(selected, "utf8"), "synthetic selected file");
});
