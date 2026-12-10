# Prepare-only partial-scan Activity backend profile

**Deploying this profile needs the owner's approval.** Preparing it does not
deploy anything.

## What it fixes

Agents up to 1.2.6 report a partial scan job as failed with the scan counts
(`partial`, `errorsCount`, `fileCount`, `uploadedCount`) but no `error` text.
A scan is partial when some files could not be read or when catalog uploads
stopped (rate limit or a failed batch). The backend saved those failures with
a null reason, so Activity showed "Reason unavailable in this activity record",
for example job `j97331bvf2x07mx89t3bbv4g6h8kv26d` on Dec 10, 2026, 3:01 PM PHT.

This overlay changes one file, `convex/activityFailure.ts`:

- `partialScanReason` builds a bounded message from the counts only, for
  example "Partial scan: the agent reported 3 errors while reading or
  uploading files. 1,234 files read, 1,200 uploaded. Analysis was skipped.
  Files that did not sync are retried on the next sync." With zero errors it
  says catalog uploads stopped. Counts are accepted only as safe integers
  from 0 to 1,000,000,000, and `partial` only as boolean `true`.
- New failure snapshots use the agent's error text when it is present
  (redacted as before), and the counts-only message otherwise. Snapshot keys
  are unchanged.
- A saved **scan** snapshot with a null reason is no longer final. The read
  falls through to the existing exact-job check (same job, machine and tenant,
  status `failed`, `updatedAt` equal to the event time) and also requires the
  job action to be `scan`. If the check fails, the result is `unavailable` and
  keeps the snapshot's drive ID. `audit.list` (at most 8 job reads) and
  `audit.failureDetails` already fetch the job for `unavailable`, so
  `convex/audit.ts` is unchanged. Null-reason snapshots for other operations
  are returned as saved, without job reads.

No schema, index, handler or stored-record change is part of this overlay.
Reading never rewrites an Activity record.

The web app (`apps/web/src/app/v2/live-model.ts`) keeps an identical copy of
the wording and explains these jobs from its own loaded job rows, so the
History tab and the current production backend already benefit when the web
app ships. The next agent release sends its own `Partial scan:` error text,
which takes priority over the counts-only text.

## Composition

The profile starts from `prepareScanTrackerBackend` (the verified
scan-tracker profile, patch SHA-256
`31ce270305b4b157c256cc85f828dd5d8d1dcba5a7fb0b391bd108aa2a5c8b92`). Its
input `convex/activityFailure.ts` hash is
`4b92a172bac51e0e9aaea427ef8a1fbd9c39a8711e037bce32bbf28415854450`; the
output hash and the LF patch hash are pinned in
`rollouts/activity-partial-scan/manifest.json`. `.gitattributes` keeps the
patch and manifest bytes identical on Windows checkouts.

The `analysis-timeout` profile also builds on scan-tracker and does not touch
`convex/activityFailure.ts`. The two overlays touch separate files, so they
apply in either order. **Whichever of this profile and `analysis-timeout`
deploys second must include the other's patch**, or it would roll the first
one back.

## Prepare a candidate

Prepare into a fresh directory outside the checkout:

```powershell
node scripts/prepare-activity-partial-scan-backend.mjs --output 'D:\Open Source\fresh-activity-partial-scan-candidate'
```

The command loads no credentials, makes no network calls, installs nothing and
cannot deploy. It rejects an existing output, a modified patch or manifest, and
any patch scope other than `convex/activityFailure.ts`, then verifies the whole
source inventory. The output includes `activity-partial-scan-release.json` with
`deploymentReady: false` and `backendBaselineVerified: false`. A failed
preparation is not a deployable artifact.

## Tests

`node --test scripts/activity-partial-scan-rollout.test.mjs` checks the patch
hash, the one-file scope, that no schema or `.index(` lines change, the
prepared source hashes, tampering, that `analysis-timeout` leaves
`convex/activityFailure.ts` alone, and that the overlay matches this checkout's
`convex/activityFailure.ts`. It also runs the partial scan backend regressions
against the composed candidate.

To run those regressions by hand against a scan-tracker candidate, select only
the partial scan group. The scan-tracker profile has no `activityMessage.ts`,
so the other tests in that file expect behavior it does not have:

```powershell
$env:DRIVEOS_TEST_BACKEND_ROOT = 'D:\Open Source\fresh-activity-partial-scan-candidate'
node --test --test-name-pattern "partial scan" scripts/activity-failure-backend.test.mjs
```

Local tests use synthetic data only. Do not point them at a hosted deployment.

## Before any deployment

Get the owner's approval. Compare fresh root modules, schema, runtime and
component metadata with the recorded scan-tracker baseline, and review the
exact dry-run diff; it must show only `convex/activityFailure.ts` (plus the
`analysis-timeout` files if that profile is already live). Rolling back means
redeploying the previous `convex/activityFailure.ts`; no data migration is
involved.
