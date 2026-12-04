# Queued scan wording and durable catalog analysis

## Recorded failure and cause

A bounded, read-only metadata check on December 4 found the remaining production manual-analysis error: `Your request timed out performing too many system operations`, at the duplicate collector's action loop. The failed run lasted 512.676 seconds. The check read eight analysis-state rows and no file-catalog rows, changed no application documents, and did not export the catalog. Tenant identity is excluded from this report.

Existing page mutations already bound rows, bytes and scratch aggregates, but the duplicate and recommendation actions looped over the whole catalog. The parent action also awaited both engines. Durable page checkpoints alone did not prevent one action from accumulating thousands of service calls.

## Change

Manual, scan-triggered and automatic analysis use short compatibility starters and a durable scheduled mutation chain. A step advances one bounded page, then commits its checkpoint and successor together. A single-use token and current scheduled-function identity fence duplicate delivery and stale workers. Nested page failures roll back before terminal failure is recorded.

The installed Convex SDK is 1.40.0; its mutation context documents nested mutation subtransactions. The [Convex limits](https://docs.convex.dev/production/state/limits) and [error-handling guidance](https://docs.convex.dev/functions/error-handling) distinguish per-invocation execution/resource limits from total application work. Validation uses the installed SDK and a real disposable backend rather than assuming newer APIs are present.

The review follow-up fixes terminal completion under stricter scheduler semantics. A running scheduled mutation can still appear `pending`; its validated checkpoint finisher now returns normally instead of trying to cancel its own scheduled-function ID. Manual and automatic success, failure and stale-generation follow-up pass the checkpoint token through release. External and legacy completion still cancel pending owners. The locked 1.40.0 SDK treated self-cancellation as a deprecated no-op; the stricter 1.50 behavior rejects it. Regression fixtures cover the documented pending-state path, and real runtime checks record the observed owner state separately.

The local backend runner also strips terminal control sequences before checking startup diagnostics. Independently colored TypeScript severity/code spans and module errors now fail fast, while normal colored or linked readiness output remains accepted. This only changes local validation tooling.

New durable runs have a fixed two-hour total deadline, not a deadline renewed by replay. Existing standalone workspaces retain their old bounded behavior. Cleanup is scheduled after the durable deadline, and scratch cleanup never deletes catalog files. File/read/staging budgets, the five-minute cooldown, explicit approval for file operations, generation publication fences and the single stale-generation follow-up remain enforced.

Already executing legacy actions are not silently converted or declared complete. Their existing ownership and deadlines remain fenced; subsequent normal requests use the durable runner. Delayed legacy completions cannot settle a newer checkpointed run. This change needs a backend update after review, but no new desktop installer.

Scan queue events no longer report the number of affected input IDs as if it were a discovered file count. New requests say **“Scan requested. File count is not known when queued.”** The authenticated audit read projection corrects exact historical generated queue entries without rewriting stored history or fetching jobs/files. Actual zero-file completions and quarantine/restore/deletion counts remain unchanged.

## Verification scope

All implementation and end-to-end checks for this change are local and synthetic. No new production analysis, deployment, installer release, catalog export, record cleanup or operator file operation is authorized by this PR.

The regression stress test uses an explicit function-dispatch quota to expose the old catalog-wide invocation and verify bounded continuation work. This is a deterministic failure mechanism, not a claim to reproduce the hosted service's exact timeout threshold. Real page mutations, scheduler handoffs, publication and scratch cleanup still execute on the local backend.

Production uses a composed backend profile rather than ordinary main. The prepare-only artifact for this PR must preserve the current scan-tracker profile and intentionally held ownership/upload/restore differences. Preparation is not deployment authorization; fresh production parity and a reviewed dry run remain prerequisites for any later rollout.

## Results

| Check | Result |
| --- | --- |
| Full local regression | 733 passed (20 shared, 169 agent, 507 backend/UI/profile, 37 folder handoff), no failures or skips. |
| Final local-runner guard tests | 18 passed; includes independently colored TypeScript/module errors and normal colored/linked readiness. A real colored TS2322 startup error failed fast and stopped owned processes/listeners in 11.345 seconds. |
| Convex and desktop TypeScript | Passed. |
| Production web build | Passed with loopback placeholder URLs and webpack. |
| Prepare-only profile | Eight checks passed, including scope/tamper guards and real Windows LF checkout parity. Nested checks execute 15 durability/self-cancel checks and 84 protected production-behavior regressions against the prepared source. |
| Additional Activity/tracker checks | 107 passed with backend and activity-message sources loaded from the refreshed composed artifact. |
| Stricter SDK compatibility | Actual SDK 1.50.0 / local backend `precompiled-2026-11-30-e48d3c8`: 10 recovery checks passed on the refreshed composed artifact. The native self-cancel negative control throws “A mutation cannot cancel itself”; real analysis records five successful and two failed terminal finishers with zero cancellation attempts. 127 continuations, at most three service calls per recorded worker, zero scratch. The isolated SDK graph was typechecked; repository manifests/lockfile remain unchanged. |
| Old-code reproduction | Pre-fix main exceeded the same 16-call invocation budget on 4,102 synthetic catalog rows; published rows remained unchanged. Old scratch required explicit local QA cleanup after its cleanup call also exhausted the budget. This is an expected failing baseline, not a successful old analyzer. |
| Composed recovery gate | SDK 1.40.0: 10 checks passed on 518 rows, with 126 continuations and at most three service calls per recorded worker. Five successful and two failed terminal finishers made zero cancellation attempts. Real rollback, retry, pending cancellation, normal cooldown, generation fencing/rebuild, unchanged physical files and scratch cleanup passed. |
| Composed real agent/browser flow | Fresh 41-check run passed, including new and historical queue wording through the subscribed Activity component at desktop and 320 px, plus a genuine empty-directory CLI scan reporting zero files. No browser/page errors; browser and fixture server stopped. Screenshots visually checked at desktop and narrow width. |
| Composed memory gate | 6,000 rows / 104,880,000 metadata bytes completed in 156.294 seconds; exactly 4,000 unique selected IDs, preserved results on explicit budget failures, zero scratch workspaces. |
| Standalone composed stress gate | Seven checks passed on 4,102 rows: 512 projects, 512 duplicate pairs, a 1,024-member skewed hash group and 1,536 unique cache keys. Publication completed in 178.897 seconds externally measured, spanning 1,063 continuations / 2,150 recorded invocations, with at most three service calls per worker. Two successful and one failed terminal finishers made zero cancellation attempts. The large group lists 512 copies and explicitly reports 512 more; limits are unchanged. Post-write rollback preserved published rows, physical hashes stayed unchanged, and scratch returned to zero. |

The initial combined stress/fault experiment completed its 4,102-row publication and post-write rollback assertions, then exceeded the test client's three-minute wait during a subsequent rebuild. Its stopped local checkpoint was still making progress in recommendation insertion at sequence 937, with all 4,102 files read; it had not hit the application's deadline. That aborted combined run is not counted as a passing full gate. Stress and repeated recovery cases now have separate reproducible commands and datasets.

The refreshed stress run passed under the original 180-second client wait. Its added strict-scheduler tracing brings it close to that test-only limit, so subsequent scale-only publication waits allow 300 seconds. Other client waits, the runner's 15-minute deadline, the application's two-hour deadline and the service-call assertions are unchanged.

All completed runs stopped their owned processes. The tests do not establish a 246,000-file production throughput result or eliminate every possible provider/network failure. They verify that the public analysis path no longer accumulates the catalog's work inside one action, while preserving the existing resource guards.

Both tested SDKs on the local backend report executing mutations as `inProgress`. This is recorded as observed, not replaced by a simulated `pending` state. The real-backend checks enforce zero cancellation attempts for both terminal outcomes; unit/composed-handler tests separately exercise a pending executing mutation with strict rejection. A deliberately self-canceling QA-only mutation is allowed/no-op with SDK 1.40.0 and rejected with SDK 1.50.0 on the same backend build.

The review-follow-up runs used Windows and the refreshed eight-file composed artifact, overlay SHA-256 `36283576e72216dcd33f1e8b951c04e8044152f56b737a23d084cd8b9938e5d2`. Runtime SDK selection and the native/strict QA probes exist only in disposable copies; the prepared artifact contains no QA modules. This follow-up does not claim a fresh native Linux or Mac execution.

## Reproduction

Use the [prepare-only profile guide](ANALYSIS_TIMEOUT_BACKEND_PROFILE_20261204.md) to create a fresh candidate. Run one local backend at a time on 3260/3261:

```powershell
npm.cmd test
node --test scripts/local-scan-analysis-runner.test.mjs
node scripts/run-local-analysis-timeout.mjs --baseline
node scripts/run-local-analysis-timeout.mjs --scale-only --backend-source 'D:/Open Source/fresh-timeout-candidate'
node scripts/run-local-analysis-timeout.mjs --recovery-only --backend-source 'D:/Open Source/fresh-timeout-candidate'
```

The no-flag timeout command selects the standalone scale case. Instrumentation exists only in the disposable source copy, not the prepared backend. Real browser/memory checks can use the runner's programmatic `backendSource` option with `scripts/test-local-scan-tracker.mjs` as its functional script; no hosted URL is accepted by that runner.

[Draft PR 80](https://github.com/DevFrmwrkd/driveos/pull/80) remains unmerged and undeployed. Expensive GitHub Actions jobs are skipped while it is a draft. There is no new installer release or production cleanup.
