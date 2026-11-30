# Catalog index-only release preparation

Production still has seven custom `files` indexes. The index changes are already
on main in PR 68, together with identity and Windows agent changes. The catalog
audit found legacy ownership conflicts, so an ordinary deployment from main is
not an isolated index update.

This profile prepares a separate, unlinked backend candidate from pinned commit
`58f43a1580ad713c3222defa28a09070ce42b3bc` (the 1.2.4 release baseline). It applies only
`rollouts/catalog-index-only/index-only.patch`. It neither deploys nor contacts
Convex, installs dependencies, runs migrations, or requests scans/analysis.

## Exact backend changes

| File | Change |
| --- | --- |
| `convex/schema.ts` | Remove `files.by_project` and `files.by_tenant`; retain the other five indexes and every document validator. |
| `convex/scans.ts` | Use the tenant-only prefix of `by_tenant_active` for the catalog-existence probe. This still includes tombstones. |
| `convex/tenants.ts` | Use that same prefix for the existing files backfill helper. Other tables retain their current index. |

The backfill helper is not executed by preparation. Its bounded pages may visit
rows in a different order because the replacement index sorts by `deletedAt`
before creation time. The eventual eligible set and patch contents are unchanged.
File-list ordering and analysis pagination already use active composite indexes.

Every other packaged backend/shared file is byte-identical to the pinned
baseline, including upload, drive ownership, HTTP, authorization, receipt,
cleanup and retention handlers. This PR leaves main's runtime and agent code
unchanged; it adds a release profile rather than reverting merged fixes.

## Prepare and validate locally

The checkout must contain the pinned commit's Git objects. CI uses full history;
a shallow local checkout must acquire that historical commit separately.
Preparation itself performs only local Git reads and patch application.

Choose an output directory that does not exist and is outside the source checkout:

```sh
node scripts/prepare-index-only-backend.mjs --output ../driveos-index-only-candidate
cd ../driveos-index-only-candidate
npm ci --ignore-scripts --workspaces=false
node node_modules/typescript/bin/tsc -p convex/tsconfig.json --noEmit
```

Workspace manifests and the original lockfile are included for reproducible root
dependency installation. Lifecycle scripts are disabled. Dependencies are not
copied from the developer's checkout. The output excludes working-tree `.env`,
`.convex`, dependency folders, agent configuration and user data.

The preparer verifies the patch SHA-256, each input/output file hash, the exact
three-file change set and the complete output inventory. It rejects existing
output directories, output paths inside the source tree, unsafe paths and
unexpected files. `index-only-release.json` records all packaged source hashes.
The LF attribute for the patch preserves its hash on Windows and Unix.

Run the prepared-handler regressions from the source checkout:

```sh
node --test scripts/index-only-rollout.test.mjs
node --test scripts/index-only-lifecycle.test.mjs
npm test
node scripts/test-local-index-only.mjs
# Linux/macOS: real SIGINT and SIGTERM after a token-authenticated upload.
node scripts/test-native-index-only-interruptions.mjs
```

The CLI supports invoking the checkout through a Windows junction or Unix
directory symlink. It compares canonical entrypoint paths while keeping normal
module imports free of CLI side effects.

The localhost harness handles SIGINT/SIGTERM before starting its backend.
Interruption aborts pending clients and polling, stops only the process tree or
group it created, verifies listener release, and saves redacted failed evidence
before exiting with status 130/143. Normal completion and repeated signals join
the same cleanup. The lifecycle regression uses real owned loopback listeners;
Windows injects catchable signal events, while Unix delivers native OS signals.
The manual `Regression Checks` workflow runs the Node 22 suite on Linux/macOS,
the actual schema transition, and both native interruptions. Its artifacts
include only redacted evidence. It does not deploy or publish installers.

## Deployment readiness

**This is a preparation-only profile, not deployment authorization.** Its manifest
always records `deploymentReady: false` and `backendBaselineVerified: false`.
No deployment command or production credential is included.

The read-only backend check on 30 November 2026 confirmed SDK 1.40.0, 53 deployed
root bundle hashes and seven file indexes. A pure local build of the pinned
baseline matches **all 53 root module paths, environments and bundle hashes**,
including functions, schema, dependencies and the component definition. The later dashboard commit contains
undeployed restore changes and must not be substituted for this backend baseline.
Application source maps omitted their original TypeScript contents, so the
comparison uses compiled source plus source-map hashes rather than a guessed
Git revision.

`rollouts/catalog-index-only/baseline-verification.json` records the observed
root hashes without credentials or application data. The component definition's
source map embeds the original Windows CRLF source text. Reproducing those line
endings gives an exact source-map hash match; compiled JavaScript is unchanged.
The preparer intentionally extracts deterministic raw Git LF bytes, so that
known source-map-only difference must be distinguished from a code change when
comparing local bundles. Other Git revisions with the same backend tree cannot
be distinguished by this proof. It is not a claim about child-component state.

Before a separately approved deployment, compare a pristine local baseline's
complete bundled modules, schema, dependencies and runtime settings with fresh
read-only Convex metadata. Abort on any unaccounted drift or baseline mismatch.
Review the resulting artifact manifest and confirm that only the three intended
backend files differ. Deploying the ordinary main checkout would bypass this
isolation and include the ownership/agent work.

At the audited document size, dropping the two indexes is estimated to reduce
the `files` table's billed logical storage from **59.80 GiB to 44.85 GiB**, saving
**14.95 GiB (25%)** while preserving all **10,293,718 file records**. This estimate
uses [Convex's documented index storage model](https://docs.convex.dev/understanding/best-practices/#check-for-redundant-indexes).
No production schema change, field compaction, ownership repair, deduplication,
record deletion, installer release, or agent rescan was performed by this PR.
