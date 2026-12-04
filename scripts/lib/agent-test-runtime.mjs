import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

// Explicit test-only selection. The backend runner keeps using its own Node
// executable; only CLI calls use the selected packaged Electron runtime.
export function selectAgentExecution({ entry, runtime }) {
  for (const [label, filename] of Object.entries({ entry, runtime })) {
    assert.ok(typeof filename === "string" && path.isAbsolute(filename), `The agent ${label} must be an absolute local path`);
    assert.ok(fs.statSync(filename).isFile(), `The agent ${label} must be a local file`);
  }
  return { entry: fs.realpathSync(entry), runtime: fs.realpathSync(runtime) };
}

export function runTestAgent(selection, args, options = {}) {
  return spawnSync(selection.runtime, [selection.entry, ...args], {
    ...options, env: { ...options.env, ELECTRON_RUN_AS_NODE: "1" },
  });
}
