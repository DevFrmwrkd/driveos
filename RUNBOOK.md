# Turso file store runbook (PR A + PR B + PR C)

This runbook covers the per-workspace Turso copy of DriveOS file rows: setup,
migrations, the `dual` mirror, switching single workspaces to Turso, backfill,
verify, credentials, the outbox, SQL analysis, rollback (the reverse run) and
the purge of a switched workspace's old Convex file rows.

- PR A: Convex is authoritative; `dual` mirrors rows to Turso.
- PR B: a workspace can be **switched** to Turso. Its file rows then live only
  in Turso; Convex keeps everything else.
- PR C: the old Convex file rows of one switched workspace can be **purged**
  (section 15), only with the owner's OK. Workspaces in `convex` or `dual`
  mode, and new sign-ups, keep their Convex rows and code paths.

Every production step in section 13 needs the owner's OK first, and a
security review comes before any production step.

## 1. Where data lives

| Data | Where | Notes |
|---|---|---|
| Workspaces, members, machines, drives, projects, scans, duplicate groups, recommendations, cleanup jobs, quarantine, audit | Convex | Unchanged. |
| `files`, `cloudFiles` (one row per file), workspace in `convex` or `dual` mode | Convex (authoritative); in `dual` also one Turso database per workspace | Tables `files` and `cloud_files` in Turso. Row `id` = the Convex `_id`. |
| Same, workspace switched to Turso (`turso` mode) | Turso only | Convex rows stop changing at the switch and are kept until purged (section 15). Rows created in Turso get ids of `t` + 31 base32 characters. |
| Database registry (`filesStoreDatabases`), run state (`filesStoreRuns`) | Convex | Ids, statuses and counts only. Never a file path; never a plain token. |
| Server Turso tokens (`filesStoreServerTokens`) | Convex | One 12-hour token per database, AES-256-GCM encrypted with `FILES_STORE_TOKEN_KEY`. |
| File changes waiting for Turso (`catalogOutbox`), dashboard reload counter (`catalogVersions`) | Convex | See section 9. |

`analysisWorkspaces` / `analysisEntries` are temporary analysis state for the
Convex engine. Turso workspaces never use them (section 10). The tables stay in
the schema while any workspace is in `convex` or `dual` mode (new sign-ups
are); the purge (section 15) drains one workspace's leftovers with
`analysisWorkspace:drainTenant` before it deletes anything.

The data-access module is `packages/shared/src/filesStore/`: `pipeline.ts`
(the `/v2/pipeline` client, including `executeTransaction`), `rows.ts`,
`catalog.ts` (every Turso-mode statement), `migrate.ts`, the migrations and
`platform.ts` (Turso Platform API, imported by Convex only).

## 2. Environment variables (Convex env)

| Name | Secret | Set by | Value |
|---|---|---|---|
| `FILES_BACKEND` | no | operator | unset or `convex` (default), `dual`, or `turso` (= `dual`, and the switch command may run). Any other value behaves as `convex`. |
| `FILES_STORE_TOKEN_KEY` | **yes** | owner only | Base64 of 32 random bytes. Encrypts the server's cached Turso tokens. Required by the switch. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. |
| `TURSO_ORG` | no | owner | `frmwrkd` |
| `TURSO_API_TOKEN` | **yes** | owner only | Platform API token: create databases, mint and rotate database tokens, read usage. |
| `TURSO_GROUP` | no | operator | `default` on dev. |
| `TURSO_DB_PREFIX` | no | operator | `driveos-dev` on dev. Must match `^[a-z][a-z0-9-]{2,23}$`. Use a different prefix per environment. |
| `TURSO_MAX_DATABASES` | no | operator | Cap on registry rows (default 25). |
| `TURSO_AGENT_TOKEN_MINUTES` | no | operator | Agent token lifetime (`dual` only), default 60, clamped to 15–240. |
| `DRIVEOS_ENABLE_SYNTHETIC_SEED` | no | operator | `1` on dev only, for `filesStoreDevSeed`. Never on prod. |
| `FILES_STORE_PURGE_MIN_DAYS` | no | operator | Days a workspace must be on Turso before its purge (section 15): an integer 0–365, default 7; an invalid value means 7. Never below 7 outside dev and local (see below). Set `0` on dev only for the e2e run, then remove it. |

Missing or invalid Turso settings make the store `not_configured`: agents get
`mode: "convex"` and nothing is created.

**Production safeguards apply everywhere except dev and local.** A purge
minimum below 7 days, a real purge without `--backup-ref`,
`filesStoreDevSeed` and `measureWrites` are allowed only when the backend's
own `CONVEX_CLOUD_URL` names the dev deployment
(`nautical-giraffe-891.convex.cloud`) or a loopback backend (`127.0.0.1`,
`localhost`, `[::1]`). Every other deployment counts as production: prod,
any other `*.convex.cloud` name, a custom domain, and a missing or unreadable
URL (`isNonProdDeployment` in `convex/filesStoreConfig.ts`).

**While any workspace is on Turso, never remove a `TURSO_*` variable or
`FILES_STORE_TOKEN_KEY`.** A switched workspace stays in `turso` mode whatever
the configuration says (PR C, fail closed): without Turso configured, its
uploads, file lists, cleanup and analysis fail with "not configured" instead
of falling back to its old Convex rows. Changing the key only drops the cached
tokens.

**Never run `npx convex env list`, and never `npx convex env get` a secret.**
Both print values. The owner sets secrets in the Convex dashboard.

## 3. Provisioning

- Database name: `${TURSO_DB_PREFIX}-${tenantId}`, created in `TURSO_GROUP`.
  The code only touches names with its own prefix and has no delete function.
- A database is created lazily, only for a workspace that already has Convex
  file rows and only while the registry has fewer than `TURSO_MAX_DATABASES`
  rows (sign-up is open). By hand:

  ```
  npx convex run filesStoreActions:provisionTenant '{"tenantId":"<id>"}'
  npx convex run filesStoreActions:checkPlatformAccess
  ```

## 4. Migrations

- Add `packages/shared/src/filesStore/migrations/000N_name.sql`. **Either every
  statement can be re-run** (`IF NOT EXISTS`, idempotent updates; the version
  is recorded only when all succeeded), **or the migration is marked
  transactional**: its first line is exactly `-- driveos:transaction`, and the
  runner applies all its statements plus its version row in one transaction.
- Embed it: `node scripts/files-store-embed-migrations.mjs`.
- Deploy, then right away apply to every registered database (agents and the
  server only use databases at the latest version):

  ```
  npx convex run filesStoreActions:migrateAll
  ```
- Never edit an applied migration (checksum drift marks the database `failed`).

**0002 (`WITHOUT ROWID`)** rebuilds `files` as a `WITHOUT ROWID` table, drops
the unused `files_classification` index and adds `catalog_state` (the catalog
generation). It is transactional. On prod, apply it **before any copy**, while
`files` is still empty. Measured cost: see the PR B description.

## 5. Modes: `dual` and switching workspaces to Turso

- `convex` → `dual`: `npx convex env set FILES_BACKEND dual` (agents mirror
  accepted rows; Convex keeps every rule). Unchanged from PR A.
- Agents mirror only with files-mirror protocol 2: the header
  `X-DriveOS-Files-Mirror-Protocol: 2`, which `/api/filesStoreCredentials`
  names as `mirrorProtocol`. Protocol 2 sends non-integer numbers (file times)
  to Turso as text, because Turso stores some 17-digit float arguments as the
  neighbouring double (most Windows file times have 17 digits). Uploads with
  protocol 1 (agent builds from before this change; no released agent sent it)
  or without the header get no rows to write. The workspace is marked for a
  backfill instead, which copies those rows.
- `FILES_BACKEND=turso` behaves as `dual` for every workspace and allows the
  switch command for single workspaces.
- A switched workspace stays on Turso whatever `FILES_BACKEND` or the Turso
  settings say. Setting `FILES_BACKEND=convex` does **not** move it back; only
  the reverse run does (section 12). Every catalog call therefore does one
  indexed registry read, in every mode.

### The switch (`filesStore:cutover`)

```
node scripts/files-store-run.mjs cutover --tenants <id> --confirm <deployment>:<tenantId>
```

It changes nothing unless every check passes, and lists each failing check:

1. `FILES_BACKEND=turso`, Turso configured, `FILES_STORE_TOKEN_KEY` valid.
2. The database is ready at the latest schema version (`migrateAll`).
3. No backfill needed or running, no verify/backfill/reverse run for the
   workspace, empty outbox.
4. The last verify passed, ran within 30 minutes, and recorded the current
   catalog generation (verify keeps PASS only if the generation did not change
   while it ran).
5. No cleanup job approved, queued or running.
6. Every active quarantine item has a `machineId`
   (`npx convex run cleanup:backfillQuarantineMachines '{"tenantId":"<id>"}'`
   in `dual` mode, until `isDone`).
7. Every drive has a machine and the current identity version.
8. Every machine seen in the last 30 days runs agent 1.2.2 or newer.
9. `--confirm` names this deployment (from `CONVEX_CLOUD_URL`, see
   `filesStore:deploymentIdentity`) and the workspace.

On success, in one transaction: `primary = "turso"`, the catalog generation
moves, an analysis is queued (it stores Duplicate Center's copy details), the
database credentials are rotated (dual-mode agent tokens stop working) and an
audit entry is written.

### What changes for a workspace on Turso

- **Writers.** Only Convex server code writes to Turso. Agents get
  `mode: "convex", reason: "backend_convex", writer: "server"` from
  `/api/filesStoreCredentials` (agents up to 1.2.6 then do not mirror).
- **Agent uploads** (`uploadBatch`, `getCatalogReceipts`, `reportMissingFiles`)
  run the same rules from `convex/catalogPlanner.ts` as the Convex path, read
  and write Turso through `convex/catalogWrites.ts` in one transaction, and
  answer 409 to agents without receipt protocol 1 or a drive id, 503
  (Retry-After 300) during a write freeze, 503 (Retry-After 5) when rows kept
  changing.
- **Cleanup** (approve, agent poll, job reports, restore) reads file rows from
  Turso in an action first, then runs the same mutation code on that copy.
  Rows can be a few seconds old. Safety still holds: reservations and job
  state are transactional in Convex, pending outbox changes block approval,
  and the agent re-hashes the file and its keep copy before moving anything.
- **Drive registration** (`drives.register`) tells the agent whether the
  backend already has a drive's catalog (`hasCatalog`); without it the agent
  clears its upload stamps and re-sends the whole drive. A drive whose rows
  live in Turso carries `drives.tursoCatalogAt`: set by the first Turso upload
  that returns receipts (also when every file was unchanged) and by the purge
  gate for drives that still had their own Convex rows; cleared by the reverse
  run. The ownership safety checks still read Convex rows.
- **Dashboard** file lists and the cleanup preview use `filesRead.*` actions
  and reload when `filesRead:catalogState` moves. Old tabs get empty lists
  from the old queries, never stale rows. Duplicate Center reads the copy
  details stored on each group.
- **Never run on a Turso workspace:** backfill and verify (they refuse a named
  Turso workspace and skip it otherwise; **backfill's sweep would delete every
  row created since the switch**), `compaction:run` (skips its rows),
  `tenants:backfillExistingData`, `seed`, `filesStoreDevSeed` (all refuse).
- **Never run `tenants:backfillExistingData` on a deployment with several
  workspaces:** it assigns every row without a `tenantId` to the default
  workspace, whichever workspace actually owns it (flagged for the security
  review).

## 6. Backfill (= reconcile, `dual` workspaces only)

```
node scripts/files-store-run.mjs backfill --dry-run          # counts only, reads Convex, works in any mode
node scripts/files-store-run.mjs backfill                    # copy + sweep (needs FILES_BACKEND=dual or turso)
node scripts/files-store-run.mjs backfill --tenants a,b      # by id or slug
node scripts/files-store-run.mjs backfill --skip qa-1,qa-2   # skip wins over allow
node scripts/files-store-run.mjs resume --run <runId>
node scripts/files-store-run.mjs cancel --run <runId>
node scripts/files-store-run.mjs status
```

Per workspace a run provisions the database, copies legacy rows without a
`tenantId` (routed through their drive), copies the workspace's `files` and
`cloudFiles` in pages of 500, then sweeps Turso rows Convex no longer has.
Idempotent, resumable, 4-minute slices. Re-run until `needsBackfill: false`.

A backfill also rewrites rows whose file times Turso holds as the neighbouring
double (written as floats before protocol 2). They count as `upserted`, not
`unchanged`, and verify then passes.

A dry run reads every Convex file row once, makes no Platform API call,
creates no registry row and writes only its own run record.

## 7. Verify

```
node scripts/files-store-run.mjs verify [--tenants a,b] [--skip c]
```

Counts, checksums per drive, a 200-row field sample and the duplicate groups,
Convex vs Turso. PASS (0), FAIL (1), INCONCLUSIVE (2), error (3). A PASS is
recorded with the catalog generation it started at, and turns INCONCLUSIVE if
the generation changed while verify ran.

## 8. Credentials and tokens

- `dual`: `/api/filesStoreCredentials` mints a short-lived token for the
  machine's own workspace database (PR A behaviour).
- `turso`: agents get no token. The server mints one full-access 12-hour token
  per database and caches it encrypted (`FILES_STORE_TOKEN_KEY`, bound to
  `tenantId:dbName`). On a Turso 401 the cached token is dropped and one new
  token is minted. Without the key every call mints a token (slow; warns).
- Revoking or removing a machine, the switch, and the reverse run schedule
  `filesStoreActions:rotateTenantCredentials`, which also deletes the cached
  token. Rotation can affect the whole group outside AWS: other workspaces'
  agents get one 401 and fetch new credentials; the server re-mints.
- Every reset that reaches Turso is recorded on the workspace's registry row:
  `lastRotation` (the most recently started attempt: `startedAt`, taken just
  before the Turso call, `finishedAt`, `status` `rotated` or `failed`,
  `attempt`, sanitized `error`) and, separately, `lastRotationSuccess` (the
  most recently started success). `node scripts/files-store-run.mjs status`
  shows both per database. A failed reset retries 3 times (after 30, 60 and
  90 seconds).
- Reset one workspace's tokens by hand:

  ```
  node scripts/files-store-run.mjs rotate --tenants <id>
  ```

  Outside dev and local it needs `--allow-write <type:name>`, like every
  command that changes data. Prints status, attempt, start time and any
  error. Exit codes: 0 rotated, 1 failed (retries are scheduled), 3 not
  configured or no database.
- The purge (section 15, check 7) needs a successful reset that started at or
  after the switch. **Workspaces switched before resets were recorded need
  one manual `rotate` before their purge.**

## 9. The outbox (`turso` workspaces)

Mutations cannot call Turso. Finished quarantines and restores, drive
removals and dashboard cloud uploads queue a `catalogOutbox` row in the same
transaction; `catalogOutbox:drain` applies them in order, one Turso
transaction each (file changes also move `catalog_state.generation`), then
moves `catalogVersions`.

- Failures retry with backoff. After 10 attempts a change is **stuck**: an
  audit entry (`files_store_outbox_stuck`) is written, `filesStore:status`
  counts it under `outbox`, and later changes wait behind it (order matters).
- After fixing the cause:

  ```
  npx convex run catalogOutbox:retryStuck '{"tenantId":"<id>"}'
  ```
- Cleanup approval, every SQL analysis publish step, the reverse run and
  PR C wait for an empty outbox. The outbox pauses during a write freeze.

## 10. SQL analysis (`turso` workspaces)

`analysisRunner.begin` starts `convex/analysisSql.ts` for a Turso workspace:
count (file limit), exact and likely groups straight from SQL (ranked by the
same trust score, at most 512 listed copies, the first 20 stored on the group
for Duplicate Center), prune (user decisions kept), then recommendations
(cache/proxies, project moves and archives, cloud backups, duplicate removal)
with the same rules, caps and texts. Each step commits through a mutation that
checks ownership, deadline, the catalog generation and an empty outbox; any
change to the Turso catalog during the run stops it ("catalog changed"). On
an exact score tie SQL keeps the lower id; recommendations may list files in a
different order.

## 11. Measurement

`filesStoreJobs:measureWrites` (the dev deployment and loopback backends only; section 2):

```
npx convex run filesStoreJobs:measureWrites '{"tenantId":"<id>","scenario":"schema-compare","rows":1000}'
```

creates `measure_v1` (0001 schema) and `measure_v2` (0002 schema) in the
workspace database, writes the same rows to both, reports rows written per
step (insert, unchanged re-save, hash change, soft delete) and drops both.

## 12. Rollback

- **Code rollback** must keep every PR A/B table (`filesStoreDatabases`,
  `filesStoreRuns`, `filesStoreServerTokens`, `catalogOutbox`,
  `catalogOutboxLeases`, `catalogVersions`) in `convex/schema.ts` while they
  hold documents, or the schema push fails. It must not ship while any
  workspace is on Turso.
- **`dual` workspaces:** `npx convex env set FILES_BACKEND convex` (PR A
  behaviour; Turso data stays in place).
- **A workspace on Turso: the reverse run.** Changing `FILES_BACKEND` does not
  switch it back.

  ```
  node scripts/files-store-run.mjs reverse --tenants <id> --confirm <deployment>:<tenantId> --dry-run   # counts only
  node scripts/files-store-run.mjs reverse --tenants <id> --confirm <deployment>:<tenantId>
  ```

  Requires the workspace on Turso, no active cleanup jobs and an empty outbox.
  It sets a write freeze (agent uploads get 503, cleanup approvals, restores,
  drive removals and cloud uploads refuse, the outbox pauses), waits 2 minutes
  for in-flight writes, deletes the workspace's Convex rows Turso no longer
  has, patches the rest from Turso and inserts Turso-created rows with new
  Convex ids (files and cloud files), points active quarantine items at the new
  ids, then clears the switch and the freeze, moves the generation, queues an
  analysis and marks the workspace as needing a copy. **Then run backfill and
  verify.** Cancelling a reverse run lifts its freeze and leaves the workspace
  on Turso. Legacy Convex rows without a `tenantId` are not swept; the copy
  stamps them with the workspace instead of inserting a second row.
- The copy is idempotent: a Turso row matches its Convex row by id (stamped or
  legacy) or else by its natural key ((drive, path) for files with a drive,
  (provider, providerFileId) for cloud files), so a retried page or a resumed
  run never inserts duplicates. File rows without a drive are inserted.
- The copy skips a Turso row whose drive (files) or cloud connection (cloud
  files) exists in Convex but is not this workspace's, before any match,
  patch or insert and in dry runs too. Such a row is neither inserted nor used
  to move one of the workspace's rows onto that drive. The run totals and the
  CLI output count them (`skippedForeign`, `cloudSkippedForeign`); the
  backfill after the reverse run sweeps them from Turso. Rows whose drive or
  connection no longer exists are copied as before.
- The copy then clears a row's project when that project is missing in Convex
  or belongs to another workspace, before any match, patch or insert and in
  dry runs too, so another workspace's project never lists the row. The row
  itself is copied without the project. The run totals and the CLI output
  count them (`clearedForeignProject`, `cloudClearedForeignProject`); the
  backfill after the reverse run clears the project in Turso too.
- **After a purge (section 15)** no restore is needed. The reverse run gives
  every row a new Convex id (Convex never reuses ids), remaps every active
  quarantine item and keep proof whose ids no longer resolve (looked up in
  Turso by id, then by drive and path), and clears the purge marker and the
  drive markers. Duplicate groups and recommendations stay hidden until the
  queued analysis finishes; groups are keyed by content hash, so "ignore"
  decisions survive. The backfill afterwards reports `healed` roughly equal
  to the row count (each Turso row still holds its old id; the batched heal
  replaces them 100 rows at a time), then verify passes.
- Turso databases are never deleted by code.

## 13. Production checklist (each step needs the owner's OK)

0. **Security review** of PR B (writer model, token cache, write freeze and
   outbox, the new public actions' limits, the confirm strings).
1. Owner creates the prod group and a group-scoped API token without
   `db:delete`; sets `TURSO_API_TOKEN`, `TURSO_ORG`, `TURSO_GROUP`,
   `TURSO_DB_PREFIX` (e.g. `driveos-prod`) and `FILES_STORE_TOKEN_KEY` on prod.
2. Prepare the prod overlay (prod runs a composed rollout profile). PR B
   touches many files that overlay also covers; reconcile them first.
3. Deploy, then `migrateAll` so new databases start at schema v2 before any
   copy.
4. Dry run (counts only; reads every prod file row once):
   `node scripts/files-store-run.mjs backfill --dry-run --deployment prod:<name>`.
   On any non-dev deployment the script runs only `status` and
   `backfill --dry-run` unless a command also passes `--allow-write prod:<name>`.
5. `dual`, backfill (optionally `--skip` QA workspaces), verify until PASS.
6. Switch single workspaces with `cutover` (`--allow-write prod:<name>`).
7. Purge single workspaces (section 15), each at least 7 days after its
   switch, only after the **security review of PR A + B + C**. For each
   workspace, in this order:
   1. `status`: the workspace's `lastRotationSuccess.startedAt` is at or after
      its `cutoverAt`. If not (it was switched before resets were recorded),
      run `node scripts/files-store-run.mjs rotate --tenants <id> --deployment prod:<name> --allow-write prod:<name>`
      and check `status` again.
   2. Dry run:
      `node scripts/files-store-run.mjs purge --tenants <id> --confirm <name>:<id> --deployment prod:<name> --allow-write prod:<name> --dry-run`.
   3. Take a Convex backup export, then confirm it exists (section 15,
      "Before a real purge": open the prod backups page, find the export by
      its exact name, check that it finished after the workspace's switch).
   4. Only then the same purge command with `--backup-ref "<that exact name>"`
      instead of `--dry-run`.

## 14. Dev cleanup

```
npx convex run filesStoreDevSeed:clear '{"tenantId":"<id>"}'   # repeat until done is true (dual workspaces only)
node scripts/files-store-run.mjs reverse --tenants <id> --confirm <deployment>:<tenantId>   # for any switched test workspace
npx convex env remove FILES_STORE_PURGE_MIN_DAYS                 # after the purge e2e run
npx convex env set FILES_BACKEND dual                            # leave dev in dual
```

The PR C e2e run (`node scripts/files-store-dev-e2e.mjs turso-purge-e2e`)
needs `FILES_BACKEND=turso`, `FILES_STORE_TOKEN_KEY` and
`npx convex env set FILES_STORE_PURGE_MIN_DAYS 0` on dev. It ends with
workspace B reversed to `dual`; run backfill and verify again after the
reverse's analysis has published if verify skipped the group check. Each run
first adds its own duplicate pair to B while B is still `dual` and leaves one
copy of it quarantined, so runs can repeat. If Duplicate Center does not group
that pair, the run stops before switching B. `purge-pair` runs only that
first part, to check the fixture without switching anything. The e2e scans
with the built agent (`apps/agent/dist`), so after pulling run
`npm run build --workspace=packages/shared` and then
`npm run build --workspace=apps/agent`.

Delete `driveos-dev-<tenantId>` test databases in the Turso dashboard if you no
longer need them. The dev-run state lives in the OS temp folder
`driveos-turso-dev-e2e`; delete it when finished.

## 15. Purging a switched workspace's old Convex rows (PR C)

A workspace on Turso never reads its old Convex `files` / `cloudFiles` rows.
The purge deletes them for **one** workspace, after proving that Turso holds
every one of them. It touches no other workspace, no Turso data and no table
definition.

```
node scripts/files-store-run.mjs purge --tenants <id> --confirm <deployment>:<tenantId> --dry-run
node scripts/files-store-run.mjs purge --tenants <id> --confirm <deployment>:<tenantId> [--backup-ref "<Convex backup export>"]
node scripts/files-store-run.mjs resume --run <runId>
node scripts/files-store-run.mjs cancel --run <runId>
```

Outside dev and local the command needs `--allow-write <type:name>` (even a
dry run mints a Turso token), and a real run there also needs `--backup-ref`
naming the Convex backup export taken just before (3–120 letters, digits,
spaces or `: . _ / -`). "Dev and local" means the dev deployment or a loopback
backend only (section 2). Output: failures, totals and ids, never paths. Exit
codes: 0 purged or dry run PASS, 1 refused (checks or backup check), 3 failed.

**Before a real purge: confirm the backup export.** The purge only checks
that `--backup-ref` is well formed; it cannot see the export. Outside dev and
local, before every real run:

1. Open the prod deployment in the Convex dashboard and go to its backups page
   (Settings, Backup & Restore).
2. Find the export by its exact name, the text you will pass as
   `--backup-ref`.
3. Check that it finished, and that it finished after the workspace switched
   to Turso. `status` shows the switch as `cutoverAt` (milliseconds, UTC);
   `node -e "console.log(new Date(<cutoverAt>).toString())"` prints it in
   local time to compare with the dashboard.
4. Only then pass that exact name as `--backup-ref`. If any step fails, take a
   new export and start again at step 1.

**Checks** (each failure is listed, nothing is written; the gate re-checks 1–7):

1. Turso configured, `FILES_STORE_TOKEN_KEY` valid.
2. The workspace is on Turso (otherwise only this failure is listed); its
   database is ready at the latest schema.
3. No write freeze, no reverse run for the workspace, no purge run anywhere.
4. The outbox is empty, stuck changes included.
5. No cleanup job approved, queued or running.
6. On Turso for at least `FILES_STORE_PURGE_MIN_DAYS` days (default 7; never
   below 7 outside dev and local).
7. A database token reset that started at or after the switch has succeeded
   (`lastRotationSuccess`, section 8), so no token from `dual` mode still
   works. Fix with `files-store-run.mjs rotate --tenants <id>`.
8. `--confirm` names this deployment and the workspace.
9. `--backup-ref` well-formed when given; required for a real run outside dev
   and local.

**Phases** (a run keeps a lease, saves its position after every page and
works in 4-minute slices):

1. **drain** (real runs): `analysisWorkspace:drainTenant` until done. If an
   analysis workspace is still active, the run fails with "N analysis
   workspace(s) still active; resume after they expire" (resume later). A dry
   run reports these leftovers instead.
2. **check**: every row of four segments, 500 per page, against Turso;
   nothing is deleted. Segments: rows stamped with the workspace (all
   `deletedAt` values), legacy file rows without a `tenantId` on its drives,
   cloud file rows stamped with it, legacy cloud rows on its connections.
3. **gate**: re-checks 1–7, records `filesStoreDatabases.convexPurge`
   (run id, start, `backupRef`), sets `drives.tursoCatalogAt` on every drive
   that still has its own Convex rows (at most 2,000 drives), and records the
   gate time on the run. From here on rows are deleted.
4. **delete**: the segments again; each page is checked against Turso again
   first. If any row on a page is no longer accounted for, the run fails
   before deleting that page. Each row is re-read and deleted only if the
   workspace still owns it the segment's way.
5. **finish**: only when no row stamped with the workspace and no legacy file
   row on its drives is left; completes `convexPurge` and writes the audit
   entry `files_store_purge` (counts, run id, `backupRef`).

**The backup check** (per Convex row):

| Turso | Result |
|---|---|
| same id, same identity (files: drive + path; cloud: provider + provider file id) | present |
| same id, different identity | mismatch: refuse |
| id absent, the row's drive is deleted in Convex and Turso has no row for that drive | removed drive: explained |
| anything else (another workspace's drive explains nothing) | unexplained: refuse |

Turso deletes rows only when a drive is removed (the outbox's `purgeDrive`),
never cloud rows; verify PASS at the switch proved both copies equal; Convex
never reuses ids. Any refusal completes the run with `verdict: REFUSED`,
lists up to 100 ids per kind, writes `files_store_purge_refused`, and deletes
nothing. Investigate (backfill and verify cannot run on a Turso workspace;
the reverse run can bring it back to `dual`), then purge again.

**Cancel, failure and partial state.** A failed or cancelled run leaves the
workspace on Turso, partly purged and still reversible; nothing reads the
deleted rows. Resume continues from the saved page; a new purge run finishes
the job (a run after completion finds 0 rows and completes). A purge and a
reverse run block each other. Only the run named in `convexPurge` deletes:
a reverse run clears it and a newer purge's gate replaces it, so a stale run
resumed later stops with "purge gate is no longer current".

**After a purge:** `backfill --dry-run` reports 0 rows for the workspace (it
counts Convex rows only). Removing a machine counts its drives from drive rows
(`agentAuth.machineDriveCount`); its legacy-row fallback only covers drives
without a machine, which a switched workspace never has (switch check 7, and
nothing clears `drives.machineId`).

**What stays behind:** legacy rows without a `tenantId` whose drive or
connection is gone (they belong to no workspace), `analysisWorkspaces` /
`analysisEntries` (other workspaces use them), the Turso database, and every
table definition.

**Switching back after a purge:** the reverse run (section 12); no restore
is needed.
