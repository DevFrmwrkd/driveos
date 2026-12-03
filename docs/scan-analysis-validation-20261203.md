# Queued scans and bounded analysis

Branch: `codex/scan-analysis-bounds`. Validation date: December 3, 2026 (Manila).

## Changes

- A scan job acquires the machine scan lock before claiming a backend lease. If another process is scanning, the request retains its approval and retries on the next agent poll. Executed jobs and a scan deferred behind the lock keep a one-minute poll interval. Empty queues, and jobs that were only skipped or failed, still back off.
- Duplicate detection and recommendations use temporary indexed scratch rows and atomic page/checkpoint mutations instead of retaining full catalog records in action memory. Duplicate publication visits candidate groups, avoiding a separate publication call for every unique hash.
- Every page checks tenant, catalog generation, run ownership, scheduler state, deadline, and sequence. One existing follow-up handles a scan/restore that invalidates a running analysis; same-generation explicit-analysis budget failures remain terminal.
- A publication fence hides incomplete results until a complete analysis clears it. It rejects cleanup approvals only while its builder can still write. After a failed or expired build, approval runs the usual per-file and keep-copy validation. Duplicate groups that finished publishing for the current generation stay visible when recommendations fail, and the analysis status says which results stay hidden. Collection failures preserve prior outputs. Ignored/user-resolved duplicate decisions survive rebuilding.
- Exact and quick-hash groups have separate identities. Cleanup and restore select the exact group with a bounded lookup and reject ambiguous legacy rows.
- Scratch cleanup marks its workspace inactive before deleting scratch rows in bounded batches. It never deletes catalog records.

## Bounds and operational tradeoffs

The existing default limit remains **250,000 active catalog files per tenant per explicit analysis**. Configuration remains capped at one million. Automatic analysis remains disabled by default and now uses the same file budget. This PR does not authorize analyzing the entire 10.29-million-record production catalog.

Catalog pages use at most 64 rows and a 256 KiB read target. Duplicate grouping skips zero-byte files (they free no space) and hashes longer than 512 characters. A group lists at most its 512 most trusted copies, always including the recommended keep copy; the remaining copies are listed after those are cleaned up. At 512 members, a page touching 64 full groups writes about 3.1 MiB, inside the 4 MiB page budget. Recommendation limits never fail the run: project suggestions stop after 1,000 projects, projects over 16 KiB and duplicate lookups over 64 KiB of metadata are skipped, and an `analysis_limited` audit entry reports the project limits. Scratch limits still fail visibly: 192 KiB per scratch entry, 300,000 scratch entries, and a 256 MiB serialized scratch budget. Recommendations retain the existing 4,000 selected-file limit and report bytes for those selected files. The runtime deadline is 20 minutes, with 30-minute scratch cleanup scheduled at creation; platform runtime limits can still terminate a worker sooner.

The bounded-memory design trades additional temporary reads/writes and short-lived scratch storage for memory safety. It retains two catalog passes, uses existing file indexes, and does not increase the file-read limit. Large result lists in the existing dashboard query (`recommendations.list`) still warrant a separate pagination improvement; this PR does not claim unlimited dashboard result sizes or validate production-scale throughput.

## Validation

- `npm test`: **407 passed**, zero failures/skips (20 shared, 155 agent, 232 backend/UI/tooling).
- Convex TypeScript, desktop TypeScript, desktop build/bundle, and dashboard webpack production build: passed.
- Real CLI → authenticated HTTP → backend → scheduled analysis → approvals: **16 checks passed**.
- Disposable backend memory check: **6,000 unique hashes / 104,880,000 metadata bytes (100.0 MiB)**; scheduled analysis completed; 4,000 unique cache IDs and 16,384,000 selected bytes matched; scratch removed.
- Actual handler regressions cover canceled/replaced owners, stale generations, bounded explicit follow-ups, replay, oversized groups/catalogs/projects/metadata/staging, user decisions, checksum collisions, reserved/protected/foreign candidates, and partial-publication cleanup denial.

Reproduce the disposable integration checks with:

```powershell
npm.cmd test
node node_modules/typescript/bin/tsc -p convex/tsconfig.json
npm.cmd run typecheck --workspace=apps/desktop
npm.cmd run build --workspace=apps/desktop
npm.cmd run test:local:scan-analysis:isolated
```

The isolated runner creates a fresh anonymous backend on `127.0.0.1:3260/3261`, removes inherited hosted credentials/targets, generates local auth keys, and stops its owned process tree/listeners. Its private QA fixture is copied only into that disposable app. Functional checks use six small synthetic media files and later synthetic additions; the memory check seeds 6,000 metadata-only rows exceeding the 64 MiB JavaScript heap limit, validates scheduled analysis, a 4,000-file recommendation, byte totals, budget rejection, and scratch removal.

The default Turbopack build rejects the external `node_modules` junction used by this worktree. The dashboard was built using `npm.cmd run build --workspace=apps/web -- --webpack` with localhost Convex URLs. This is a local build-environment workaround, without a dashboard code change.

Windows execution is covered here. Native Linux/Mac checks and packaged-installer validation remain pending. No hosted CI dispatch, production export, deployment, merge, installer publication, or production-record deletion is part of this change. The original commit used `[skip ci]` and a branch-only `vercel.json` exception; the review follow-up removes that exception and runs CI.

After separate approval, rollout will require a backend deployment and a rebuilt agent installer; already-installed 1.2.3/1.2.4 agents do not receive source changes automatically.

Rollback: this backend writes `analysisState.resultBuildRunId`, `analysisState.duplicateResultGeneration`, `duplicateClusters.seenWorkspaceId`, and the `analysisWorkspaces`/`analysisEntries` tables. Convex validates stored documents against a pushed schema, so clear those fields and tables before deploying `main`'s schema again.
