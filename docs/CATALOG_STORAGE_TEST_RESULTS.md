# Catalog identity and index verification

Verified on Windows against an anonymous, disposable local Convex backend on
30 November 2026. No hosted deployment, installer release, production record
cleanup, retention change, or catalog migration is included.

## Changes

- Replayed legacy uploads without a drive ID find the record belonging to the
  authenticated workspace and machine, even when another workspace or machine
  has the same path. Repeated paths within a batch reuse the same record.
- Explicit drive and project ownership is validated before file writes. An
  explicitly empty drive ID is rejected rather than creating a second legacy
  identity. Conflicting drive-scoped rows fail instead of causing another insert.
- Legacy path lookups cap accepted buckets at 100 candidates per path within a
  1,000-row batch lookup budget, reserving point reads for each input. A single
  extra candidate detects overflow. Existing ambiguous duplicates, unassigned
  local records, and oversized buckets fail before file writes. This is prevention,
  not automatic consolidation of existing records.
- Equivalent path-derived Windows drive roots reuse the existing drive ID and
  exact stored catalog prefix. Case, slash, trailing separator, and dot aliases
  do not create another drive or another set of full file paths. Scanner and
  nested watcher paths agree. Before adopting a differently spelled root, the
  agent checks device, inode, and birth time. Distinct case-sensitive Windows
  folders or unavailable identities cannot redirect a scan or watcher.
  Forgetting a root removes its literal spelling and physically proven Windows
  aliases so the next scheduled scan cannot silently recreate the catalog.
  Distinct or unavailable aliases remain untouched.
- Existing exact receipt paths, file IDs, deletion revisions, full-hash
  invalidation, cleanup reservations, and unchanged-upload behavior are preserved.
- Removed only `files.by_project` and `files.by_tenant`: seven custom file indexes
  become five. Analysis existence checks and legacy tenant backfill use the
  tenant prefix of `by_tenant_active`, including deleted rows where required.
  `by_drive_catalog_owner` remains for ownership checks.

## Follow-up review fixes

- Forgetting uses a read-only authenticated `resolveDrive` lookup before an
  alias can select a catalog. The agent validates physical identity, then sends
  the stored literal volume ID and expected drive ID. Unverified backend alias
  deletion and replacement-ID races are refused. Configuration is saved after
  validation and an acknowledged removal/absence. Authentication, ownership,
  malformed identity, and redirect failures preserve it. Older/offline backends
  retain safe literal-root fallback, with a warning when remote removal cannot
  be confirmed.
- Nested watcher paths retain the scanner's lexical junction names. Actual
  child casing is resolved by streaming directory entries; ambiguous case
  matches, physical redirection, and outside-root junction targets are rejected.
- An unchanged valid Windows namespace prefix is accepted without alias folding.
  Differing namespace prefixes remain distinct. Drive-letter and UNC namespace
  watchers use a verified ordinary filesystem transport path and map events back
  to the exact namespace catalog prefix before cache/receipt reconciliation.

All three reviewed failures were reproduced against the initial PR commit
`247c739`: a distinct directory's configured root was removed, a real junction's
watch path changed from `Link` to `Target`, and an unchanged valid namespace root
was rejected. The corrected fixtures assert those specific results rather than
accepting arbitrary loader errors.

## Automated checks

| Check | Result |
| --- | --- |
| Shared classification, protection, and namespace tests | 20 passed |
| Agent regression tests | 150 passed |
| Backend and dashboard regression scripts | 175 passed |
| Total regression tests (`npm test`) | 345 passed |
| Convex and desktop TypeScript checks | Passed |
| Production dashboard build, including TypeScript | Passed |
| Desktop main/preload and agent bundles | Passed |
| Git whitespace check | Passed |
| Live HTTP catalog identity checks | 9 passed |
| Real Windows scanner/watcher/removal checks | 9 passed |
| Native case-sensitive-folder scenario | 1 skipped: Windows denied the fixture flag |
| Existing full local application flow | 20 passed |

The updated 25-test watch/catalog suite was also run against the original
`origin/main` file implementation through a process-local source overlay.
Ten new regression cases failed against that implementation; all 25 pass with
the fix. The overlay did not modify the working tree or deployed functions.

New tests cover colliding tenant and machine paths, repeated batch paths,
unchanged replays, explicit project/drive spoofing, empty drive IDs, ambiguous
records, bounded reads before writes, Windows/UNC root identity, mixed catalog
ownership, old/new protocol compatibility, nested watcher containment, scheduled
root removal, all retained list indexes, and paginated legacy backfill. Follow-up
tests cover distinct physical identities, literal backend removal, replacement
ID races, old/offline backend CLI compatibility, junction names, and namespace
watch transport. Actual compiled CLI tests scan synthetic RAW and final files,
verify protected classification flags and red risk, then reconcile an exact
namespace deletion receipt from the acknowledged scan cache. A real chokidar
transport test handles a root longer than 260 characters and literal brackets.

## Real end-to-end evidence

`npm run test:local:catalog-identity` uses the real HTTP routes and database with
two fresh workspaces and three machines. Thirteen valid interleaved legacy
uploads retain exactly one record per owning machine/path. Empty drive IDs and
foreign project IDs are rejected without changing those records. Windows alias
registration reuses the stored prefix and file ID. Real watcher receipts reject
stale deletion revisions, preserve pending cleanup reservations, and keep the
same ID when a deleted file reappears. All fixture machine tokens are revoked
in cleanup.

`npm run test:local:catalog-roots` runs the compiled agent on actual synthetic
Windows files. A transparent loopback observer forwards requests unchanged to
the local backend and records catalog counts without recording authorization
headers. The checks exercise a preexisting uppercase root, ordinary alias scans,
forced full metadata replay, dashboard scan jobs, a differently cased nested
watcher, deletion/recreation, stale receipt rejection, and forgetting an alias.
After forgetting, another `scan-now` emits no registration or file upload and
the catalog stays absent. Unverified alias removal is refused. A real junction
watcher deletes/recreates the scanner's `Link` record while leaving the `Target`
record unchanged. Namespace scanning, forced replay, and real watcher
deletion/recreation preserve the original ID and exact prefix for a
332-character child path. Protected files retain their checksums. All nine
available physical checks passed; the native case-sensitive-folder case is
explicitly skipped for the host limitation described below.

The optimized dashboard build was served locally after a manual server start.
A browser signed into the successful physical fixture and clicked Dashboard,
Drives, the namespace drive detail, and Search. It showed two drives and exactly
three files: the separate lexical `Link`/`Target` records and the long namespace
record, with automatic classifications and scan history. The sign-out completed
and browser warning/error logs were empty. The fixture machine token was revoked
after this verification.

The index transition was also exercised on the real disposable database. The
original seven-index schema was loaded, six file documents were captured, and
the proposed five-index schema was applied. All six documents and IDs were
byte-for-byte unchanged by index removal. Tenant backfill then used batch size
one across active and deleted legacy records: patched counts were `1, 1, 0`.
Only their tenant fields changed, and analysis pagination returned the active
record through the retained index. No file record was deleted by this check.

The existing `scripts/test-local-flows.mjs` harness runs against that same local
backend with a separate fresh workspace and real agent files. It waits through
the actual five-minute analysis cooldowns; no helper changes scheduled times.
All 20 checks passed: classification and hash invalidation, pause, settings,
protected-file rejection, atomic cleanup reservation, same-name quarantine,
physical restore and deletion, restore-triggered analysis, duplicate keep-copy
protection, duplicate group pruning and automatic rebuilding after restoration,
dashboard scans, project folder creation, relative CLI manifests, archive
generation/verification, and changed-file archive rejection. Fixture tokens
were revoked after verification and owned agent/watcher processes stopped.

## Reproduction and limits

Build shared code and the agent, then point the catalog harnesses at a separate
anonymous local fixture app whose `.env.local` and `.convex/local/default`
configuration match the loopback backend and site ports:

```powershell
npm test
npx tsc -p convex/tsconfig.json --noEmit
npm run typecheck --workspace=apps/desktop
npm run build:web
npm run build --workspace=apps/desktop
$env:DRIVEOS_TEST_CATALOG_FIXTURE = '<absolute disposable local app directory>'
npm run test:local:catalog-identity
npm run test:local:catalog-roots
# After browser review, revoke the owned roots fixture token:
node scripts/test-local-catalog-roots.mjs --revoke '<owned evidence directory>'
```

Both new live harnesses reject hosted URLs, credentials embedded in URLs, and
mismatched local fixture ports before making requests. Private login/config
artifacts stay outside the repository.

Windows execution is verified locally. Linux and macOS execution and installer
packaging were not repeated for this branch. Draft commits use `[skip ci]` to
avoid hosted Actions until review. Before merging, a commit without that marker
is needed to run the required hosted checks under the existing workflow.

Windows denied enabling case sensitivity on the newly owned disposable test
directory. That native case-distinct-folder scenario is explicitly skipped;
injected distinct directory identities, the backend removal guard, and actual
CLI failure/compatibility tests cover the safety decisions. No host security
policy was changed. No existing SMB share targets the fixture, so UNC transport
mapping is covered by runtime tests rather than a live share. Volume-GUID watch
roots require filesystem resolution to an ordinary drive/UNC directory with
matching physical identity; an unavailable mapping is rejected without guessing.

New agents advertise catalog-root support in a registration header, preserving
compatibility with older backends that reject unknown body fields. Old agents
can use the exact original root against the updated backend; an alias is
rejected before writes unless the agent supports adopting the stored prefix.
The complete Windows alias fix therefore needs a later backend and agent
rollout. This branch does not publish installers or bump their version.

POSIX paths and opaque volume identifiers keep their existing case-sensitive
semantics. Actual child-file case renames, changed mount locations, and existing
duplicate consolidation are outside this change. More than 200 drive candidates
per workspace/machine scope, ambiguous root aliases, or mixed catalog ownership
fail closed for administrator review.

The reported production figures (59.83 GB and 10.29 million records) were supplied
in the investigation. This work did not measure production duplicate counts or
per-index bytes. Removing two of seven custom indexes is a 28.6% reduction in
index count; it is not a measured storage saving. No production space has been
reclaimed by this draft.
