# Scan tracker and Activity failure verification

The tracker is in the web dashboard under **Maintenance → Scan & Analyze** in both dashboard versions. It uses the desktop agent's existing scan receipts and leased jobs. Agents older than 1.2.5 are identified separately because they lack the current one-click and busy-scan fixes. The additional [file-location tools](folder-opening-validation-20261204.md) require a future desktop installer with protocol support; the tracker itself remains compatible with existing agents.

## Local end-to-end command

Requires the repository's locked dependencies and an already installed Playwright headless Chromium cache. The harness does not download a browser or use an existing personal browser profile.

```sh
npm run build --workspace=packages/shared
npm run build --workspace=apps/agent
node scripts/test-local-scan-tracker.mjs
```

The command creates a fresh anonymous Convex backend on `127.0.0.1:3260` and its HTTP site on `127.0.0.1:3261`. It copies the current working sources into a disposable app outside the checkout, removes inherited hosted-deployment configuration, and creates synthetic accounts, agents, and media folders. It refuses occupied backend ports rather than stopping an existing service. All browser requests stay on loopback; the browser uses a new private test profile and ephemeral local authentication.

The real tracker React component and its subscriptions are bundled into a temporary browser fixture. A browser click invokes the actual authenticated scan mutation, the real agent scans the synthetic files through the HTTP API, scheduled analysis publishes results, and subscriptions update the tracker. The fixture can open the actual Cleanup and Activity screens. Remote font imports are removed only from the temporary CSS bundle to keep browser traffic on loopback. This verifies the feature across UI, API, agent, and backend; the production Next.js build and route tests separately cover integration into both application shells.

## Verified scenarios

The functional suite includes the existing 17 scan/analysis regressions and additional tracker and Activity checks, for **39 passing checks**:

- A real browser click creates one batch for two drives, with the expected batch size retained on each job.
- A busy real agent leaves the batch approved and waiting, without claiming/failing jobs or changing files.
- Real completion receipts and current verified analysis produce successful tracking, confirmed counts, duplicate groups, and cleanup candidates.
- Opening Cleanup shows the actual review screen without granting file-operation approval.
- Canceling this synthetic tenant's unclaimed pending analysis worker produces the real public stopped-worker error. A clean agent retry and scheduled analysis recover verified results.
- A multi-owner batch stays incomplete while another machine is waiting. A disconnected owning drive remains visible after a different drive succeeds. A matching clean retry resolves the failure, while earlier attempts stay in history.
- The actual Activity view displays the disconnected drive's recorded failure reason, owning computer and drive, next step, and PHT event time. Opening Technical details shows the reported error and job identity without creating jobs or changing files. A later successful retry preserves the earlier event's failure reason.
- Expanded Activity failure details remain readable at 320px without horizontal overflow or browser errors.
- A real authenticated failed job with no reported error displays an honest unavailable-reason message. Opening details performs the bounded read-only lookup and confirms no saved reason exists; another authenticated tenant cannot retrieve that event's details.
- An unclosed HTTP scan receipt with initialized counters remains completion-unconfirmed. Advancing the fixture's display clock tests aging last-seen evidence without pretending the receipt proves active scanning.
- The local **Check desktop app** guide is available beside an earlier successful attempt when a newer desktop report is unfinished. Opening it instructs the operator to check the owning app and creates no scan job.
- The actual subscribed component fits desktop, 390px, and 320px layouts without horizontal overflow or browser errors. Desktop and mobile screenshots were visually reviewed.
- Another authenticated tenant cannot read the tracked jobs or sessions, or queue a selected drive from the tested workspace.
- A separate real scan containing only unique protected media succeeds with zero duplicate groups and zero cleanup recommendations. Successful analysis does not depend on finding cleanup work.
- After 51 metadata-only HTTP receipts push a successful linked receipt outside the newest-50 window, the real wrapper retrieves it with the bounded authenticated lookup and still verifies the attempt. The response omits root paths; another tenant receives no receipt, and a 201-ID request is rejected.
- Controlled metadata-only requests exercise the actual authenticated job-lease protocol. A current lease shows scanning; advancing the display clock beyond its deadline shows completion-unconfirmed without turning initialized counters into a zero-file result.

The retained baseline also verifies automatic classification, explicit analysis requests, unchanged-scan reuse, cooldown scheduling, rejected malformed/foreign requests, partial-scan behavior, background scan-only behavior, pause/resume, recommendation invalidation, and physical quarantine/restore/permanent deletion only after explicit approval of synthetic files.

## Test harness safeguards

`scripts/local-scan-analysis-runner.test.mjs` includes 15 passing assertions/subtests covering environment isolation, anonymous configuration, source copying, explicit agent runtime selection, functional-script path confinement, interruption-helper guards, and failed-run cooldown time control. The interruption helper refuses hosted URLs, non-QA tenants, a different run, a claimed or running worker, an inactive state, and an unrelated scheduler function. Canceling a pending owner does not forge analysis-state fields. After the browser verifies the existing five-minute cooldown message, isolated QA time control changes only a settled failed run's timestamp; hosted, foreign, active, and successful states are rejected without writes.

The existing bounded-memory analysis check passed after the functional suite: 6,000 synthetic unique hashes with 104,880,000 bytes of full metadata, a bounded 4,000-file recommendation, budget-failure preservation, and eventual scratch cleanup. The final December 4 run reported zero remaining workspaces and entries, and all owned process trees stopped.

## Regression and build results

- `npm test`: 694 passed, zero failures or skips (20 shared, 169 agent, 470 backend/web/script, and 35 folder-opening assertions and subtests).
- Tracker coverage includes 34 model, 16 backend, and 25 UI interaction tests, with the runner/fixture guards above also in the normal regression command.
- Activity failure coverage adds 10 backend and 18 UI/model regressions: immutable saved reasons, strict historical job matching, tenant boundaries, bounded legacy lookups, on-demand details, safe unknown messages, operation-specific guidance, and credential redaction including truncated token inputs.
- `npx tsc -p convex/tsconfig.json --noEmit`: passed.
- `npm run build --workspace=apps/web -- --webpack`: passed, including the dashboard TypeScript check and both application routes. The default local Turbopack build rejected the dependency junction pointing to a sibling checkout, so the production build used Webpack. This PR does not change bundler configuration; CI installs normal dependencies.
- Route coverage includes the new `#scans` deep link and Maintenance navigation, and removal of the redundant global scan action on that page.
- Expensive GitHub Actions regression jobs now skip draft PRs. Marking a PR ready for review triggers the normal checks; main pushes and manual validation retain their existing behavior.

## Drive shortcuts and duplicate review

Both layouts now expose **View duplicates** from drive cards, table rows, and selected-drive details. The shortcut opens the existing Duplicate Center at `#duplicates/<driveId>`; its drive dropdown and **Show all drives** action share that route. Maintenance → Duplicates opens the workspace-wide view. Deep links, reload, and browser back/forward preserve the selected scope. Unknown or removed drives show an unavailable state; malformed filters never silently expand to all groups.

Filtering selects whole groups with a displayed location on that drive. It preserves every returned comparison location, the original recommended keeper, protection rules, and explicit quarantine confirmation. Statistics describe the selected groups. This remains the existing bounded global window of up to 100 open groups and 20 displayed locations per group: it is not a complete per-drive search. The page discloses that limit, and an empty view never claims the drive is free of duplicates. No new query, index, analysis run, or automatic file action is introduced.

- Automated component tests execute both layouts' filtering, cross-drive keeper context, scoped statistics, unavailable/inherited-key drive IDs, clearing/changing scope, and qualified empty states. Route tests execute card/table/detail shortcuts, stop-propagation behavior, deep-link validation, and history restoration.
- The focused navigation/duplicate suites pass all 37 tests, including 13 added for the drive shortcut/filter and two actual V1/V2 file-location integrations. The full regression command and production Webpack dashboard build also pass after these additions.
- The offline browser preview uses the actual Drives, Drive Detail, and Duplicate Center source components with synthetic data. **13 behavior checks and 3 viewport checks (1280/390/320px) passed**, including card/table/detail shortcuts, cross-drive keep comparison, clearing, back/forward, direct-link reload, unavailable/no-match states, and existing tracker/Activity navigation. There were no browser/CSP errors, external requests, or API calls. Its query transport is stubbed and every mutation throws; this browser pass does not claim a new live backend cleanup run.
- The rerun passed 39 real-backend/agent end-to-end checks covering the tracker, analysis, Activity, and approved synthetic file operations. New cases seed an unrelated outdated computer/report, preserve analysis retry beside it, replace it with an unclosed report, verify cooldown feedback, and recover by clicking analysis-only retry with the same scan batch and no added jobs. A real authenticated failed-job report retains its original error while the subscribed tracker redacts credentials and signed URL values. Folder-opening boundaries have separate joined CLI/HTTP/filesystem and browser coverage in the linked validation report. No production records were read or changed.

## PR review fixes

All five review findings are addressed:

- **Analysis-only retry:** a complete, clean current attempt can retry failed analysis despite another drive's historical unfinished receipt or older agent. The reports and update/help controls stay visible. Actual queued/running/unconfirmed jobs and an incomplete current attempt remain blockers; the UI never rescans merely to retry analysis.
- **Tracker error redaction:** current/historical job errors, analysis errors with or without a current attempt, and request failures use bounded credential/signature redaction. A corpus parity test compares tracker output against the Activity backend sanitizer. Stored error evidence is unchanged.
- **Windows folder containment:** after lexical/root/path checks, the desktop matches actual ancestor directory identities using bigint `(dev, ino)` values. Case-distinct siblings and junction escapes are refused, while normal Windows casing/drive-letter aliases and explicitly tracked root aliases remain supported.
- **Packaged identity checks:** identity tests honor `DRIVEOS_TEST_AGENT_ENTRY`, validate the selected entry, set Electron's Node mode, and never fall back to checkout code. Missing/relative/directory/self-test entries and an older failing bundle are covered. Twelve identity tests pass against the freshly built agent bundle under Node; an Electron runtime was unavailable locally.
- **Batch bounds:** all-drive requests reject more than 100 pending local drives before inserting any job/audit records. Tests cover 101/201 rejection, the 100-job boundary, and a single-drive request in a 201-drive workspace. Explicit selections retain their existing bounds.

An independent review found no remaining blocker in these changes. The guarded, metadata-only QA helper additionally rejects foreign/missing report ownership and hosted environments before writing. Native Windows/Mac installer registration and actual file-manager launch remain pre-release checks. The new native NTFS containment test is wired into Windows CI; the local attempt failed at fixture setup because this PC returned **“The request is not supported”** when enabling case sensitivity. That attempt is not counted as a pass or silently skipped. Draft CI was not triggered.

## Future rollout order

Deploy the backend before the dashboard: the UI uses the new selected-drive argument, bounded `scans.receiptsForJobs` query, `audit.failureDetails`, and enriched duplicate location metadata. Optional schema additions cover scan-job grouping and server-owned failure snapshots; existing records and agents remain compatible. The folder-opening feature also requires authenticated `agentIdentity` and a new Windows/Mac desktop installer with registered protocol support. Validate native installation/reveal, assign a new version, and coordinate installer rollout before advertising folder opening; do not replace published 1.2.5 assets. No new index or catalog migration is needed. This work does not deploy, install, or publish anything.

## Evidence and limitations

Each run prints an `evidence/summary.json` path. Its `functionalEvidence` directory contains the detailed result list, redacted CLI/browser logs, and screenshots for waiting, success, analysis interruption, multi-owner work, recovery, unconfirmed receipts, mobile layouts, zero findings, older linked receipts, current/expired leases, reported Activity failure details, and unavailable failure reasons. The parent summary records whether its owned process trees and listeners stopped.

This verification uses the built Windows agent CLI and an owned headless Chromium on Windows. It does not claim new native macOS/Linux installer validation. No production scan, production export, deployment, or production-record deletion is part of this command.
