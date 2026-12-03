# Production analysis memory fix — December 3, 2026

The production manual analyzer failed on December 3 at 17:17 PHT with `JavaScript execution ran out of memory (maximum memory usage: 64 MB)`. The frontend V2 release did not deploy Convex. Production was still the November 30 backend: the 1.2.4 baseline plus the catalog index-only overlay, without the paged analyzer from PR 71.

## Scope and deployment parity

A fresh read-only check matched all 53 compiled production module paths, environments and SHA-256 hashes to the pinned backend plus the existing index-only profile. The result is recorded in `rollouts/catalog-analysis-memory/baseline-verification.json`. Credentials and application data are excluded.

The analysis release composes that baseline with an exact seven-file patch. It adds durable paged analysis, scratch storage, run/generation checkpoints, publication fences, bounded duplicate lookups and a recommendation project-read bound. It preserves deployed upload, HTTP, file ownership, authentication, agent and restore behavior. Ordinary `main` includes separate ownership and restore changes and is not the production backend artifact for this fix.

No files-table indexes are rebuilt or removed. The only new indexes are on the new `analysisWorkspaces` and `analysisEntries` scratch tables. The release retains the default explicit limit of 250,000 active catalog files, the five-minute manual cooldown, disabled-by-default automatic analysis and existing approval requirements. It does not delete media or approve cleanup operations.

## Reproduce the artifact

From a checkout containing the pinned Git history:

```powershell
node scripts/prepare-analysis-memory-backend.mjs --output 'D:\Open Source\driveos-analysis-memory-candidate'
```

The output must be a fresh directory outside the checkout. The preparer uses pinned Git objects, verifies both patches and every source hash, rejects scope expansion and never loads credentials or contacts Convex. Its `deploymentReady: false` marker means preparation alone does not verify the current production state or perform a deployment. Install the original locked dependencies in the candidate before bundling or deployment.

```powershell
$env:DRIVEOS_TEST_BACKEND_ROOT='D:\Open Source\driveos-analysis-memory-candidate'
node --test scripts/analysis-workspace.test.mjs scripts/recommendation-bounds.test.mjs rollouts/catalog-analysis-memory/tests/*.test.mjs
node scripts/run-local-scan-analysis.mjs --backend-source 'D:\Open Source\driveos-analysis-memory-candidate' --memory-only
```

The memory runner copies the candidate into an anonymous localhost application, strips inherited hosted credentials and endpoints, inserts QA helpers only in that disposable copy, verifies its local identity and stops its owned processes/listeners. No QA helper is included in the deployable candidate.

## Validation

- Exact production baseline: 53/53 compiled root modules matched before the fix.
- Prepared candidate: Convex TypeScript passed; 81 actual-handler regressions passed, zero failures/skips.
- Preparer: 11 regressions passed, covering reproducibility, source hashes, inventory, tampering, scope and filesystem boundaries.
- Actual scheduled analyzer: 6,000 unique-hash records with 104,880,000 metadata bytes (100 MiB) completed in 156.7 seconds. The expected 4,000 unique cache IDs and 16,384,000 selected bytes matched; scratch storage returned to zero. Explicit low-budget failures preserved published results. All processes/listeners stopped. No production data was used.
- A maximum-size-project regression rejects the former 64-row recommendation collector at 17.5 MB of transaction reads. The new collector processes eight file rows per transaction without skipping file progress. Other phases retain their existing page and byte limits.

The eight-row bound increases recommendation transaction count for large catalogs. A 250,000-file throughput result has not been established; the existing runtime and staging guards remain explicit failure boundaries. `dirtyCount` is an invalidation counter, and scan-report file totals are not catalog cardinality.

## Production verification

Before deployment, compare fresh production modules with the recorded baseline and inspect a dry run against `determined-anaconda-827`. Abort if the baseline has drifted or an unexpected schema/index change appears. Deploy the prepared artifact, not the ordinary checkout, with an audit message naming the source revision and patch hash. Verify deployed module hashes and presence of the new internal checkpoint functions afterward.

Keep the historical failed run intact. A real authenticated Request analysis action is the appropriate way to start the replacement run: it preserves role checks, cooldown, run ownership and the configured file budget. Do not impersonate a teammate, clear the error to imply success, or call a standalone analyzer to bypass those controls. The result is verified only when the new run reports completed/current or an explicit safe limit outcome.

Rollback requires a forward-compatible backend. After a successful new run, the scratch tables and publication fields are part of the stored schema; do not blindly push the earlier schema over them.

## Resumable throughput follow-up

The production run completed duplicate analysis of all246,622 active tenant files and published11,974 groups. The fixed eight-row recommendation step was progressing too slowly for the orchestration runtime, so the collector now uses64-row pages with at most eight distinct project document lookups per transaction. Pages containing more projects resume from an atomic offset; only processed rows advance file-budget counters. Shared-project and unassigned files process a full page. Existing eight-row cursors resume with an absent offset treated as zero; no job restart or owner manipulation is needed.

The follow-up profile records its verified predecessor (PR73,55-module set) in manifest.previousArtifact. Before updating production, compare against that deployed predecessor rather than the historical53-module baseline. Exactly one deployed source file changes; the remaining six analysis changes and every protected baseline file are preserved. Review tests cover legacy continuation, heavy projects, partial-page replay, budget/generation rollback and64-row throughput.
