import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyDesktopFolderReveal } from "./verify-desktop-folder-reveal.mjs";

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
