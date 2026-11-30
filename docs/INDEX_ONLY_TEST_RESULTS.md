# Index-only release preparation: test results

Verified on Windows on 30 November 2026 with Node 24.19.0, npm 11.17.0 and
Convex 1.40.0. No hosted deployment or production document mutation/deletion was
performed. No installer release or agent rescan was dispatched.
The local Windows results are below. Native Linux and macOS validation on the
same date used Node 22.23.5 and npm 10.9.9; final workflow run links and outcomes
are recorded in PR 69's validation section.

## Results

| Check | Result |
| --- | --- |
| Full `npm test` | **369 passed:** 20 shared, 150 agent, 199 backend/UI/script regressions. No skips. |
| Prepared-release regressions | **13 passed**, included in the 369 total. |
| Interruption/cleanup regressions | **11 passed**, included in the 369 total. |
| Actual anonymous local seven-to-five-index transition | **6 checks passed** on ports 3230/3231. |
| Actual Convex harness interruption after backend readiness | **2 checks passed:** SIGINT/SIGTERM handler paths, failed evidence, exit 130/143, owned-tree shutdown, both ports released, credentials redacted. Windows used injected catchable signal events. |
| Main Convex TypeScript check | Passed. |
| Fresh isolated release installation | `npm ci --ignore-scripts --workspaces=false` passed against the pinned lockfile. |
| Isolated release Convex TypeScript check | Passed. |
| Production root backend baseline comparison | **53/53** paths, environments and source-plus-source-map hashes matched the 1.2.4 baseline. |
| `git diff --check` | Passed. |

Native Linux and macOS each passed **364 regressions**, including all 13 release
profile tests and all 11 lifecycle tests. The five Windows-only named-pipe and
long-path tests were skipped on Unix; all five passed in the Windows suite.
Both platforms also passed the Convex/desktop typechecks, dashboard/desktop
bundle builds, all six actual seven-to-five-index transition checks, and two
actual Convex interruptions using native SIGINT/SIGTERM. Those interruptions
returned 130/143, saved failed evidence, stopped their owned backend group,
released both ports, preserved an unrelated listener, and passed redaction
checks. No Unix interruption test was skipped.

CI retains the existing three-platform Node 22 matrix and checks out the
historical Git objects needed by the offline preparer. Manual dispatch runs only
Linux/macOS, adding the real localhost seven-to-five-index transition and native
SIGINT/SIGTERM interruption checks against the actual Convex harness. This manual
workflow has no deployment or installer-publication step. Preparation commits
use `[skip ci]`; explicitly requested platform checks are dispatched separately.

## What the local integration check proved

The harness creates a fresh anonymous app outside the source checkout, removes
inherited Convex/public deployment variables, and verifies its instance name,
configuration and loopback URLs before seeding synthetic metadata. The fixture
template is outside `convex/` and is never included in the release package.

It then tests the real pinned backend before and after applying the exact
three-file overlay:

1. A token-authenticated unchanged upload returns the same file ID and CAS receipt.
2. Dashboard lists, foreign project/drive ID checks, role checks and paginated
   analysis reads retain their baseline behavior.
3. The actual schema changes from seven file indexes to five. All seeded
   business documents, IDs, fingerprints, histories and references across 15
   tables remain byte-identical. The fixture contains nine file records.
4. The five-index backend preserves the same list results, cursor traversal,
   unchanged upload receipts and observation revisions.
5. Both active-catalog and deleted-only analysis workers reach `completed`
   before and after index removal; file records remain unchanged.
6. The existing bounded tenant backfill visits active and deleted legacy rows,
   changes only their missing tenant label, and leaves every other field intact.
   This mutation runs only in the disposable fixture, not in preparation or production.

The unchanged synthetic business-document digest across the index transition was
`48de3f765525d53a65a8f6fc7fb4528454e9492d1a2cd528788cdb0fb519bfef`.
The owned local backend process tree was stopped successfully. The test performs
zero managed-file operations and zero hosted calls.

## Review fixes and interruption coverage

The preparation CLI now canonicalizes both entry paths, so invoking it through a
Windows junction or Unix directory symlink creates the same complete artifact
instead of silently exiting. Subprocess tests compare the CLI manifest, source
bytes and five-index schema with the verified API artifact. Direct CLI execution
and importing the preparer from another executable module are also covered.

The harness installs shared signal handling before its first await or spawn.
Signals abort pending HTTP clients/polls and prevent delayed startup or overlay
writes. A single cleanup promise handles normal finally, repeated signals and
interruption during existing cleanup. Failed summaries and diagnostics are
redacted, and the signal-specific failure status is preserved after shutdown.

Eleven real-child regressions cover SIGINT/SIGTERM, startup before/after child
creation, cancelled pending work, repeated signals, concurrent cleanup, normal
completion, interruption during normal cleanup, stop throwing/returning false,
and evidence-save failure. They verify listener release, one stop/save attempt,
nonzero failure statuses and survival of a separate unrelated listener.

The actual Convex harness was also interrupted after its first successful
token-authenticated upload, once for each signal handler. Both runs saved failed
evidence, returned 130/143, stopped their owned backend tree and released ports
3230/3231. Raw local credentials were absent from stdout, stderr and saved
diagnostics. These Windows tests inject catchable signal events. The manual
Linux/macOS job instead sends real OS signals to the actual harness process and
checks the same outcomes, plus survival of a separate unrelated listener.

## Scope and baseline verification

The exact production-root comparison identified backend equivalence to
`58f43a1580ad713c3222defa28a09070ce42b3bc`. The later dashboard revision
`6616aced...` contains restore behavior absent from the deployed backend and was
excluded. The profile applies only the two schema index removals and their
tenant-prefix query replacements; it does not copy main's complete scans/schema
files or revert main.

The source-map-only CRLF detail and observed root hashes are recorded in
`rollouts/catalog-index-only/baseline-verification.json`. A future deployment
still requires a fresh comparison of the deployed root, component state and
runtime settings, plus separate authorization. The preparer remains offline and
marks every artifact `deploymentReady: false` and `backendBaselineVerified: false`.

Preparation also rejects existing output directories and deployment CLI flags,
checks every packaged source hash, and safely applies its patch even beneath an
unrelated Git checkout. The patch is pinned to LF for reproducibility on Windows
and Unix. Every unmodified packaged source is checked against the baseline's
Git blob bytes; the complete schema is compared with the baseline after removing
only the two named indexes.
