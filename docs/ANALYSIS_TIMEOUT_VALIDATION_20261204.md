# Queued scan wording and durable catalog analysis

## Recorded failure and cause

A bounded, read-only metadata check on December 4 found the remaining production manual-analysis error: `Your request timed out performing too many system operations`, at the duplicate collector's action loop. The failed run lasted 512.676 seconds. The check read eight analysis-state rows and no file-catalog rows, changed no application documents, and did not export the catalog. Tenant identity is excluded from this report.

Existing page mutations already bound rows, bytes and scratch aggregates, but the duplicate and recommendation actions looped over the whole catalog. The parent action also awaited both engines. Durable page checkpoints alone did not prevent one action from accumulating thousands of service calls.

## Change

Manual, scan-triggered and automatic analysis use short compatibility starters and a durable scheduled mutation chain. A step advances one bounded page, then commits its checkpoint and successor together. A single-use token and current scheduled-function identity fence duplicate delivery and stale workers. Nested page failures roll back before terminal failure is recorded.

The installed Convex SDK is 1.40.0; its mutation context documents nested mutation subtransactions. The [Convex limits](https://docs.convex.dev/production/state/limits) and [error-handling guidance](https://docs.convex.dev/functions/error-handling) distinguish per-invocation execution/resource limits from total application work. Validation uses the installed SDK and a real disposable backend rather than assuming newer APIs are present.

New durable runs have a fixed two-hour total deadline, not a deadline renewed by replay. Existing standalone workspaces retain their old bounded behavior. Cleanup is scheduled after the durable deadline, and scratch cleanup never deletes catalog files. File/read/staging budgets, the five-minute cooldown, explicit approval for file operations, generation publication fences and the single stale-generation follow-up remain enforced.

Scan queue events no longer report the number of affected input IDs as if it were a discovered file count. New requests say **“Scan requested. File count is not known when queued.”** The authenticated audit read projection corrects exact historical generated queue entries without rewriting stored history or fetching jobs/files. Actual zero-file completions and quarantine/restore/deletion counts remain unchanged.

## Verification scope

All implementation and end-to-end checks for this change are local and synthetic. No new production analysis, deployment, installer release, catalog export, record cleanup or operator file operation is authorized by this PR.

The regression stress test uses an explicit function-dispatch quota to expose the old catalog-wide invocation and verify bounded continuation work. This is a deterministic failure mechanism, not a claim to reproduce the hosted service's exact timeout threshold. Real page mutations, scheduler handoffs, publication and scratch cleanup still execute on the local backend.

Production uses a composed backend profile rather than ordinary main. The prepare-only artifact for this PR must preserve the current scan-tracker profile and intentionally held ownership/upload/restore differences. Preparation is not deployment authorization; fresh production parity and a reviewed dry run remain prerequisites for any later rollout.

Final test results and the draft PR link will be recorded after validation finishes.
