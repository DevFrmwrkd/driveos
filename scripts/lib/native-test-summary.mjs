import assert from "node:assert/strict";

// These exercise Windows kernel transports/path namespaces. They must pass on
// Windows and are explicitly inapplicable on a Mac, rather than silently lost.
export const MAC_WINDOWS_ONLY_TESTS = Object.freeze([
  "Windows named-pipe locks work when TCP bind is denied",
  "Windows named-pipe first-instance binding rejects another process without metadata",
  "Windows upgrade waits for a live v2 TCP owner even when the v1 guard is disabled",
  "real chokidar namespace transport handles a root longer than MAX_PATH",
  "compiled CLI scan protects media and watcher queues namespace receipts",
]);

export function assertNativeTestSummary(summary, platform) {
  assert.ok(["mac", "win"].includes(platform), "Expected a native Mac or Windows report");
  for (const key of ["tests", "pass", "fail", "cancelled", "skipped"])
    assert.ok(Number.isSafeInteger(summary?.[key]) && summary[key] >= 0, `Invalid native test count: ${key}`);
  assert.ok(summary.tests > 0 && summary.pass > 0, "A native gate must execute tests");
  assert.equal(summary.fail, 0, "Native tests must not fail");
  assert.equal(summary.cancelled, 0, "Native tests must not be canceled");
  const exclusions = platform === "mac" ? [...MAC_WINDOWS_ONLY_TESTS] : [];
  assert.ok(Array.isArray(summary.platformExclusions), "Native report must name platform exclusions");
  assert.deepEqual([...summary.platformExclusions].sort(), exclusions.sort(), "Unexpected or missing native test exclusions");
  assert.equal(summary.skipped, exclusions.length, "Only named platform-inapplicable tests may be skipped");
  assert.equal(summary.pass + summary.skipped, summary.tests, "Every applicable native test must pass");
  return summary;
}

export function parseNativeTestSummary(output, platform) {
  const count = key => {
    const match = output.match(new RegExp(`^# ${key} (\\d+)\\r?$`, "m"));
    assert.ok(match, `Missing completed native TAP summary: ${key}`);
    return Number(match[1]);
  };
  const summary = Object.fromEntries(["tests", "pass", "fail", "cancelled", "skipped"].map(key => [key, count(key)]));
  summary.platformExclusions = [...output.matchAll(/^\s*(?:not )?ok \d+ - (.+?)\s+# SKIP(?:\s.*)?\r?$/gm)].map(match => match[1]);
  return assertNativeTestSummary(summary, platform);
}
