# Turso file store runbook (PR A + PR B)

This runbook covers the per-workspace Turso copy of DriveOS file rows: setup,
migrations, the `dual` mirror, switching single workspaces to Turso, backfill,
verify, credentials, the outbox, SQL analysis and rollback (the reverse run).

- PR A: Convex is authoritative; `dual` mirrors rows to Turso.
- PR B: a workspace can be **switched** to Turso. Its file rows then live only
  in Turso; Convex keeps everything else. Deleting the old Convex file rows is
  PR C and needs the owner's OK.

Every production step in section 13 needs the owner's OK first, and a
security review comes before any production step.

## 1. Where data lives

| Data | Where | Notes |
|---|---|---|
| Workspaces, members, machines, drives, projects, scans, duplicate groups, recommendations, cleanup jobs, quarantine, audit | Convex | Unchanged. |
| `files`, `cloudFiles` (one row per file), workspace in `convex` or `dual` mode | Convex (authoritative); in `dual` also one Turso database per workspace | Tables `files` and `cloud_files` in Turso. Row `id` = the Convex `_id`. |
| Same, workspace switched to Turso (`turso` mode) | Turso only | Convex rows stop changing at the switch (kept until PR C). Rows created in Turso get ids of `t` + 31 base32 characters. |
| Database registry (`filesStoreDatabases`), run state (`filesStoreRuns`) | Convex | Ids, statuses and counts only. Never a file path; never a plain token. |
| Server Turso tokens (`filesStoreServerTokens`) | Convex | One 12-hour token per database, AES-256-GCM encrypted with `FILES_STORE_TOKEN_KEY`. |
| File changes waiting for Turso (`catalogOutbox`), dashboard reload counter (`catalogVersions`) | Convex | See section 9. |

`analysisWorkspaces` / `analysisEntries` are temporary analysis state for the
Convex engine. Turso workspaces never use them (section 10); they are dropped
in PR C after `analysisWorkspace:drainTenant` empties them.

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

Missing or invalid Turso settings make the store `not_configured`: agents get
`mode: "convex"` and nothing is created.

**While any workspace is on Turso, never remove a `TURSO_*` variable or
`FILES_STORE_TOKEN_KEY`.** Without Turso configured, the code can no longer
reach those workspaces' rows. Changing the key only drops the cached tokens.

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
- `FILES_BACKEND=turso` behaves as `dual` for every workspace and allows the
  switch command for single workspaces.
- A switched workspace stays on Turso whatever `FILES_BACKEND` says (as long
  as Turso is configured). Setting `FILES_BACKEND=convex` does **not** move it
  back; only the reverse run does (section 12).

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
- **Dashboard** file lists and the cleanup preview use `filesRead.*` actions
  and reload when `filesRead:catalogState` moves. Old tabs get empty lists
  from the old queries, never stale rows. Duplicate Center reads the copy
  details stored on each group.
- **Never run on a Turso workspace:** backfill and verify (they refuse a named
  Turso workspace and skip it otherwise; **backfill's sweep would delete every
  row created since the switch**), `compaction:run` (skips its rows),
  `tenants:backfillExistingData`, `seed`, `filesStoreDevSeed` (all refuse).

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

`filesStoreJobs:measureWrites` (dev only):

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
  on Turso. Legacy Convex rows without a `tenantId` are not swept.
- After PR C deletes Convex rows, switching back needs a restore first (PR C
  runbook).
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

## 14. Dev cleanup

```
npx convex run filesStoreDevSeed:clear '{"tenantId":"<id>"}'   # repeat until done is true (dual workspaces only)
node scripts/files-store-run.mjs reverse --tenants <id> --confirm <deployment>:<tenantId>   # for any switched test workspace
npx convex env set FILES_BACKEND dual                            # leave dev in dual
```

Delete `driveos-dev-<tenantId>` test databases in the Turso dashboard if you no
longer need them. The dev-run state lives in the OS temp folder
`driveos-turso-dev-e2e`; delete it when finished.
