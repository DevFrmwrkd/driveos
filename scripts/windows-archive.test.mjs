import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runWindowsArchive, windowsArchiveEnvironment } from "./lib/windows-archive.mjs";

test("Windows PowerShell archive children discard inherited PowerShell 7 module paths", () => {
  const input = { PATH: "preserved", PSModulePath: "PowerShell7", psmodulepath: "also-polluted", ELECTRON_RUN_AS_NODE: "1" };
  assert.deepEqual(windowsArchiveEnvironment(input), { PATH: "preserved", ELECTRON_RUN_AS_NODE: "1" });
  assert.equal(input.PSModulePath, "PowerShell7", "The caller's environment must not change");
});

if (process.platform === "win32") {
  test("real archive round trip works under a polluted pwsh environment and literal paths", t => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-archive-"));
    t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    const source = path.join(fixture, "source ' [1]"), zip = path.join(fixture, "archive ' [1].zip"), destination = path.join(fixture, "extract ' [1]");
    fs.mkdirSync(source); fs.writeFileSync(path.join(source, "file.txt"), "synthetic archive fixture\n");
    const env = { ...process.env, PSModulePath: "C:\\Program Files\\PowerShell\\7\\Modules" };
    runWindowsArchive("compress", source, zip, { env });
    runWindowsArchive("extract", zip, destination, { env });
    assert.equal(fs.readFileSync(path.join(destination, path.basename(source), "file.txt"), "utf8"), "synthetic archive fixture\n");
  });
  test("archive failures stop verification immediately", t => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "driveos-archive-error-"));
    t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    assert.throws(() => runWindowsArchive("extract", path.join(fixture, "missing.zip"), path.join(fixture, "output")), /Command failed/);
  });
}
