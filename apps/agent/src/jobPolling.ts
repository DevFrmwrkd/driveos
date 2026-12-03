export const JOB_POLL_MIN_MS = 60_000;
export const JOB_POLL_MAX_MS = 30 * 60_000;

export interface JobPollResult {
  executed: number;
  deferred: number;
  pending: number;
}

// Executed or deferred work is not idle. In particular, a scan waiting for the
// local mutex must not inherit the idle poller's thirty-minute delay. A job that
// was only returned (skipped, or failing until its lease expires) still backs
// off, so a repeatedly failing job cannot keep the agent polling every minute.
export function nextJobPollDelay(previous: number, result: JobPollResult): number {
  return result.executed > 0 || result.deferred > 0
    ? JOB_POLL_MIN_MS : Math.min(previous * 2, JOB_POLL_MAX_MS);
}
