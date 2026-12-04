# Scan tracker backend rollout

The production backend is the verified catalog-analysis-memory profile, not
ordinary `main`. The PR 78 overlay changes exactly nine backend files. It adds
scan batches and fenced receipts, bounded failure details and immutable failure
snapshots, duplicate location metadata, and the read-only agent identity route.
The schema adds optional fields only; all five file indexes stay unchanged.

Fresh read-only verification on December 4 reproduced all 55 live root modules
exactly from the existing profile using the original locked dependencies. The
baseline module-set and schema hashes are recorded in the rollout manifest.
No catalog records were read or exported. The overlay preserves intentionally
withheld ownership, upload, restore, and duplicate lifecycle changes, as well as
the working paged analysis pipeline and existing retention cron.

Prepare a fresh directory outside the checkout:

```powershell
node scripts/prepare-scan-tracker-backend.mjs --output 'D:\Open Source\driveos-scan-tracker-backend-candidate'
```

This command is local, uses pinned Git objects and patches, and does not load
credentials, install dependencies, or deploy. Install the candidate's original
locked dependencies before bundling. Do not use a dependency junction: bundling
through another checkout changes dependency source paths and chunk hashes.

Preparation deliberately reports `deploymentReady: false`. Before deployment,
compare freshly read production module/runtime/component/schema metadata with
the verified predecessor, review a dry run against `determined-anaconda-827`,
and stop for any unexpected change. Deploy the prepared artifact, never main.
Do not export the production catalog or manually trigger retention/analysis.
Rollback must retain the new optional schema fields if any records now use
them; restore predecessor logic with a forward-compatible schema.

Run actual handler tests against the prepared source:

```powershell
$env:DRIVEOS_TEST_BACKEND_ROOT='D:\Open Source\driveos-scan-tracker-backend-candidate'
node --test scripts/scan-tracker-backend.test.mjs scripts/activity-failure-backend.test.mjs
```
