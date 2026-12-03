import assert from "node:assert/strict";
import test from "node:test";
import { JOB_POLL_MAX_MS, JOB_POLL_MIN_MS, nextJobPollDelay } from "./jobPolling.js";

test("executed or deferred jobs reset idle polling to a one-minute retry", () => {
  for (const result of [
    { pending: 1, executed: 0, deferred: 1 },
    { pending: 1, executed: 1, deferred: 0 },
  ]) {
    assert.equal(nextJobPollDelay(JOB_POLL_MAX_MS, result), JOB_POLL_MIN_MS);
    assert.equal(nextJobPollDelay(2 * JOB_POLL_MIN_MS, result), JOB_POLL_MIN_MS);
  }
});

test("an empty queue or jobs that were only skipped or failed back off, bounded by the idle ceiling", () => {
  for (const idle of [{ pending: 0, executed: 0, deferred: 0 }, { pending: 4, executed: 0, deferred: 0 }]) {
    assert.equal(nextJobPollDelay(JOB_POLL_MIN_MS, idle), 2 * JOB_POLL_MIN_MS);
    assert.equal(nextJobPollDelay(JOB_POLL_MAX_MS, idle), JOB_POLL_MAX_MS);
    let delay = JOB_POLL_MIN_MS;
    for (let i = 0; i < 20; i++) delay = nextJobPollDelay(delay, idle);
    assert.equal(delay, JOB_POLL_MAX_MS);
  }
});
