# Prepare-only analysis and Activity backend profile

Production currently runs the verified 57-root-module `scan-tracker` profile
published with DriveOS 1.2.6. Ordinary main also contains intentionally withheld
ownership, upload, restore and duplicate-lifecycle changes. This profile starts
with `prepareScanTrackerBackend` and applies only the current task's eight-file
overlay. It never copies whole main backend files into production composition.
The scan enqueue hunk retains production's scan/manual/automatic mode expression;
main's held restore mode and request fields are not introduced by this overlay.

The overlay contains the bounded analysis coordinator and its workspace,
publication, scan and schema changes, plus the Activity queue-message helper,
audit projection and job insertion change. File counts are unknown when scans
are queued; a read projection corrects the old generated wording without
rewriting stored Activity records. Real completion and file-operation counts
remain unchanged.

The observed analyzer failure was "Your request timed out performing too many
system operations" after 512.676 seconds in duplicate collection. This is a
different failure from the earlier heap limit. The coordinator advances one
bounded page per scheduled mutation, committing the next checkpoint together
with its successor. A fixed two-hour deadline, owner tokens and cancellation
checks fence stale work. Existing file/page/byte/staging limits and cooldowns
remain in force. Scratch cleanup is scheduled at the absolute deadline plus
ten minutes, or sooner when retired. The tradeoff is more scheduled records and
transactions; passing synthetic checks does not establish full production
throughput at 250,000 files.

Scheduled mutations remain `pending` while their transaction executes. A
validated checkpoint finisher therefore releases ownership without canceling
its own scheduler row. External/legacy completion still cancels unrelated
pending work. The checkpoint token is passed through success, expected failure
and stale-generation follow-up settlement; wrong or old tokens stay fenced.

The profile pins its predecessor patch, reviewed scope, before/after source
hashes, patch bytes and historical production module-metadata evidence. The
evidence is a recorded observation, not a new production comparison or approval.
Both patches and evidence use explicit LF attributes so a Windows checkout
reproduces the same bytes.

Prepare a fresh directory outside the checkout:

```powershell
node scripts/prepare-analysis-timeout-backend.mjs --output 'D:\Open Source\fresh-analysis-timeout-backend-candidate'
```

This command loads no credentials, performs no network calls, installs no
dependencies, and cannot deploy. It rejects an existing output and unrelated
patch scope, then verifies the entire source inventory. The output includes
`analysis-timeout-release.json` with `deploymentReady: false` and
`backendBaselineVerified: false`. A failed preparation is not a deployable
artifact; preserve or discard only its specifically owned output directory.

Use the candidate as `DRIVEOS_TEST_BACKEND_ROOT` for actual handler tests and
as the backend source for the disposable localhost end-to-end harness. Local
tests use synthetic data only. Do not point them at a hosted deployment.

`node --test scripts/analysis-timeout-rollout.test.mjs` checks patch tampering,
scope, source hashes, Windows checkout parity, all eight durable-owner cases,
all seven additional pending-mutation/self-cancellation checks, and 84
production analysis/cleanup regressions against the composed source. The
coordinator suite contains 15 passing checks including its four terminal
manual/automatic success/failure subtests. The adapted production fixture also
models running mutations as pending and rejects self-cancellation.
The adapted catalog harness is
`rollouts/analysis-timeout/tests/catalog-analysis.test.mjs`; the predecessor
catalog harness remains unchanged as historical evidence. Keep-copy protection
continues to use `rollouts/catalog-analysis-memory/tests/keep-copy-safety.test.mjs`.

No merge, deployment, production record deletion, installer publication or
production cleanup is part of preparing this profile. Before any future
deployment, separately compare fresh root modules, schema, runtime and component
metadata with the recorded predecessor and review the exact dry-run diff.
Preserve held handlers, the five file indexes and existing retention behavior.
Rollback must keep any schema fields/tables already used by deployed records.

The final reviewed overlay SHA-256 is
`36283576e72216dcd33f1e8b951c04e8044152f56b737a23d084cd8b9938e5d2`.
Its eight-file scope, source inventory and disabled deployment markers are
unchanged by the self-cancellation fix.
