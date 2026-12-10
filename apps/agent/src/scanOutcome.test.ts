import test from "node:test";
import assert from "node:assert/strict";
import { boundedFileError, partialScanError, type PartialScanOutcome } from "./scanOutcome.js";

const TAIL = "Analysis was skipped. Files that did not sync are retried on the next sync.";
const outcome = (patch: Partial<PartialScanOutcome> = {}): PartialScanOutcome =>
  ({ fileCount: 10, uploadedCount: 7, fileErrorsCount: 0, uploadStopped: false, ...patch });

test("partial scan errors name every cause, in a fixed order, with the shared tail", () => {
  const cases: [Partial<PartialScanOutcome>, string][] = [
    [{ fileErrorsCount: 1 }, "1 file could not be read"],
    [{ fileErrorsCount: 3 }, "3 files could not be read"],
    [{ uploadStopped: true, uploadStopReason: "rate_limited" }, "the DriveOS backend rate limit stopped catalog uploads"],
    [{ uploadStopped: true, uploadStopReason: "upload_error" }, "a catalog upload failed, so uploads stopped"],
    [{ uploadStopped: true }, "a catalog upload failed, so uploads stopped"],
    [{ fileErrorsCount: 2, uploadStopped: true, uploadStopReason: "rate_limited" }, "2 files could not be read; the DriveOS backend rate limit stopped catalog uploads"],
    [{ fileErrorsCount: 1, uploadStopped: true, uploadStopReason: "upload_error" }, "1 file could not be read; a catalog upload failed, so uploads stopped"],
    [{}, "not every file was confirmed"],
  ];
  for (const [patch, causes] of cases)
    assert.equal(partialScanError(outcome(patch)), `Partial scan: ${causes}. 10 files read, 7 uploaded. ${TAIL}`, JSON.stringify(patch));
});

test("partial scan counts use plurals and fixed digit grouping", () => {
  assert.match(partialScanError(outcome({ fileErrorsCount: 1, fileCount: 1, uploadedCount: 1 })), /1 file could not be read\. 1 file read, 1 uploaded\./);
  assert.match(partialScanError(outcome({ fileErrorsCount: 1234, fileCount: 1_234_567, uploadedCount: 1000 })),
    /1,234 files could not be read\. 1,234,567 files read, 1,000 uploaded\./);
  assert.match(partialScanError(outcome({ fileErrorsCount: 2, fileCount: 0, uploadedCount: 0 })), /2 files could not be read\. 0 files read, 0 uploaded\./);
});

test("the first file error always comes last, after the full summary", () => {
  const first = boundedFileError("/media/a.mov", Object.assign(new Error("EACCES: permission denied, open '/media/a.mov'"), { code: "EACCES" }));
  const text = partialScanError(outcome({ fileErrorsCount: 2, uploadStopped: true, uploadStopReason: "rate_limited", firstFileError: first }));
  assert.ok(text.endsWith(` First error: ${first}`));
  assert.ok(text.startsWith("Partial scan: 2 files could not be read; the DriveOS backend rate limit stopped catalog uploads."));
  assert.ok(text.indexOf(TAIL) < text.indexOf("First error:"));
  assert.doesNotMatch(partialScanError(outcome({ fileErrorsCount: 1 })), /First error/);
});

test("file errors name the path once, strip control characters and stay within 300 characters", () => {
  assert.equal(boundedFileError("/media/a.mov", new Error("EACCES: permission denied, open '/media/a.mov'")), "EACCES: permission denied, open '/media/a.mov'");
  assert.equal(boundedFileError("/media/b.mov", new Error("Unexpected end of file")), "Unexpected end of file (/media/b.mov)");
  assert.equal(boundedFileError("/media/line\nbreak.mov", new Error("EIO:\ti/o error\r\n")), "EIO: i/o error (/media/line break.mov)");
  assert.equal(boundedFileError("/media/c\u0000.mov", "bad\u0007 read"), "bad  read (/media/c .mov)");
  assert.equal(boundedFileError("/media/d.mov", new Error("")), "The file could not be read (/media/d.mov)");
  for (const value of [undefined, null, 42, { message: 7 }, {}]) assert.equal(boundedFileError("/media/e.mov", value), "The file could not be read (/media/e.mov)");
  const long = boundedFileError("/media/" + "x".repeat(400) + ".mov", new Error("E".repeat(500) + "\u0001"));
  assert.equal(long.length, 300); assert.doesNotMatch(long, /[\u0000-\u001f\u007f-\u009f]/);
  const longPath = "/media/" + "y".repeat(5000) + ".mov";
  assert.equal(boundedFileError(longPath, new Error(`ENOENT: no such file or directory, open '${longPath}'`)).length, 300);
  assert.equal(boundedFileError("", new Error("EIO")), "EIO");
});

test("partial scan errors stay bounded even with the longest first error", () => {
  const first = boundedFileError("/media/" + "z".repeat(1000), new Error("x".repeat(1000)));
  const text = partialScanError(outcome({ fileErrorsCount: 999_999_999, fileCount: 1_000_000_000, uploadedCount: 1_000_000_000,
    uploadStopped: true, uploadStopReason: "rate_limited", firstFileError: first }));
  assert.ok(text.length < 700, String(text.length));
  assert.ok(text.endsWith(first));
});
