import test from "node:test";
import assert from "node:assert/strict";
import { MAC_WINDOWS_ONLY_TESTS, assertNativeTestSummary, parseNativeTestSummary } from "./lib/native-test-summary.mjs";

const win = () => ({ tests: 168, pass: 168, fail: 0, cancelled: 0, skipped: 0, platformExclusions: [] });
const mac = () => ({ ...win(), pass: 163, skipped: 5, platformExclusions: [...MAC_WINDOWS_ONLY_TESTS] });
const tap = summary => summary.platformExclusions.map((name, i) => `ok ${i + 1} - ${name} # SKIP`).join("\n") + "\n"
  + ["tests", "pass", "fail", "cancelled", "skipped"].map(key => `# ${key} ${summary[key]}`).join("\n") + "\n";

test("Windows requires every native test to pass without skips", () => {
  assert.deepEqual(parseNativeTestSummary(tap(win()), "win"), win());
  assert.throws(() => assertNativeTestSummary(mac(), "win"), /exclusions/);
});
test("Mac permits exactly the five named Windows kernel/path cases", () => {
  assert.deepEqual(parseNativeTestSummary(tap(mac()).replaceAll("\n", "\r\n"), "mac"), mac());
  assert.throws(() => assertNativeTestSummary(win(), "mac"), /exclusions/);
});
test("missing, duplicated and unexpected exclusions fail closed", () => {
  for (const names of [MAC_WINDOWS_ONLY_TESTS.slice(1), [...MAC_WINDOWS_ONLY_TESTS, MAC_WINDOWS_ONLY_TESTS[0]],
    [...MAC_WINDOWS_ONLY_TESTS.slice(1), "a real Mac test"]])
    assert.throws(() => assertNativeTestSummary({ ...mac(), platformExclusions: names }, "mac"), /exclusions/);
});
test("failed, canceled, incomplete and inconsistent results cannot publish", () => {
  for (const patch of [{ fail: 1 }, { cancelled: 1 }, { pass: 162 }, { skipped: 6 }, { tests: NaN }, { tests: 0, pass: 0 }])
    assert.throws(() => assertNativeTestSummary({ ...mac(), ...patch }, "mac"));
  assert.throws(() => parseNativeTestSummary("TAP version 13\n", "mac"), /Missing completed/);
});
test("an unnamed skipped TAP entry cannot hide behind the expected count", () => {
  assert.throws(() => parseNativeTestSummary(tap(mac()).replace(MAC_WINDOWS_ONLY_TESTS[0], "unrelated skipped check"), "mac"), /exclusions/);
});
test("a report for a non-native platform is rejected", () => {
  assert.throws(() => assertNativeTestSummary(win(), "linux"), /native Mac or Windows/);
});
