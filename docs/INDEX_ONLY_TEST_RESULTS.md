# Index-only release preparation: test results

Verified on Windows on 30 November 2026 with Node 24.19.0, npm 11.17.0 and
Convex 1.40.0. No hosted deployment or production document mutation/deletion was
performed. No workflow, installer release, or agent rescan was dispatched.

## Results

| Check | Result |
| --- | --- |
| Full `npm test` | **355 passed:** 20 shared, 150 agent, 185 backend/UI/script regressions. No skips. |
| New prepared-release regressions | **10 passed**, included in the 355 total. |
| Actual anonymous local seven-to-five-index transition | **6 checks passed** on ports 3230/3231. |
| Main Convex TypeScript check | Passed. |
| Fresh isolated release installation | `npm ci --ignore-scripts --workspaces=false` passed against the pinned lockfile. |
| Isolated release Convex TypeScript check | Passed. |
| Production root backend baseline comparison | **53/53** paths, environments and source-plus-source-map hashes matched the 1.2.4 baseline. |
| `git diff --check` | Passed. |

Linux/macOS and Node 22 were not run for this draft. CI retains the existing
three-platform Node 22 matrix and now checks out the historical Git objects
needed by the offline preparer. The draft's head commit uses `[skip ci]` to avoid
spending Actions minutes until further checks are requested. Required GitHub
checks can remain pending until a later commit runs them.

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
`0366906487a50da85d8de353c708e6acd476a64da5b2a41510fab6b3b1b2f8f9`.
The owned local backend process tree was stopped successfully. The test performs
zero managed-file operations and zero hosted calls.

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
