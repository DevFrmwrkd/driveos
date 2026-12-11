# Turso file store runbook (PR A)

This runbook covers the per-workspace Turso copy of DriveOS file rows: setup,
migrations, switching the backend, backfill, verify, credentials and rollback.
PR A keeps Convex authoritative. Reads still come from Convex; Turso reads and
SQL duplicate analysis arrive in PR B, and deleting Convex rows in PR C.

Every production step in section 10 needs the owner's OK first.

## 1. Where data lives

| Data | Where | Notes |
|---|---|---|
| Workspaces, members, machines, drives, projects, scans, duplicate groups, recommendations, cleanup jobs, quarantine, audit | Convex | Unchanged. |
| `files`, `cloudFiles` (one row per file) | Convex (authoritative) **and**, in `dual` mode, one Turso database per workspace | Tables `files` and `cloud_files` in Turso. Row `id` = the Convex `_id`. |
| Database registry (`filesStoreDatabases`) and run state (`filesStoreRuns`) | Convex | Ids, statuses and counts only. Never a token or a file path. |

Only `files` and `cloudFiles` hold one row per file in `convex/schema.ts`.
`analysisWorkspaces` / `analysisEntries` are temporary analysis state; PR B
removes them instead of moving them.

The single data-access module is `packages/shared/src/filesStore/`:
`pipeline.ts` (the `/v2/pipeline` client), `rows.ts`, `migrate.ts`, the
migrations and `platform.ts` (Turso Platform API, imported by Convex only).

## 2. Environment variables (Convex env)

| Name | Secret | Set by | Value |
|---|---|---|---|
| `FILES_BACKEND` | no | operator | unset or `convex` (default), `dual`. `turso` behaves as `dual` until PR B; any other value behaves as `convex`. |
| `TURSO_ORG` | no | owner | `frmwrkd` |
| `TURSO_API_TOKEN` | **yes** | owner only | Platform API token: create databases, mint and rotate database tokens, read usage. |
| `TURSO_GROUP` | no | operator | `default` on dev. |
| `TURSO_DB_PREFIX` | no | operator | `driveos-dev` on dev. Must match `^[a-z][a-z0-9-]{2,23}$`. Use a different prefix per environment. |
| `TURSO_MAX_DATABASES` | no | operator | Cap on registry rows (default 25). |
| `TURSO_AGENT_TOKEN_MINUTES` | no | operator | Agent token lifetime, default 60, clamped to 15–240. |
| `DRIVEOS_ENABLE_SYNTHETIC_SEED` | no | operator | `1` on dev only, for `filesStoreDevSeed`. Never on prod. |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | yes | owner | For the shared `driveos-dev` database. Not used by the code. |

Missing or invalid Turso settings make the store `not_configured`: agents get
`mode: "convex"` and nothing is created.

**Never run `npx convex env list`, and never `npx convex env get` a `TURSO_*`
secret.** Both print values. To change a secret, the owner sets it in the
Convex dashboard (Settings → Environment Variables).

## 3. Provisioning

- Database name: `${TURSO_DB_PREFIX}-${tenantId}` (lowercase, at most 64
  characters), created in `TURSO_GROUP`. The code only touches names with its
  own prefix and has no delete function.
- A database is created lazily, only for a workspace that already has Convex
  file rows and only while the registry has fewer than `TURSO_MAX_DATABASES`
  rows (sign-up is open). Triggers: an agent asking for credentials in `dual`
  mode, a backfill, or by hand:

  ```
  npx convex run filesStoreActions:provisionTenant '{"tenantId":"<id>"}'
  ```
- Provisioning is claimed for 2 minutes per workspace. A failed attempt is
  retried after 5 minutes; `lastError` holds a sanitized reason.
- Check Platform API access (prints statuses only):

  ```
  npx convex run filesStoreActions:checkPlatformAccess
  ```
  A `unauthorized (HTTP 403)` result means the owner must issue a new API token
  (group-scoped, scopes `read`, `db:create`, `db:mint-token`, `db:rotate-creds`).

## 4. Migrations

- Add `packages/shared/src/filesStore/migrations/000N_name.sql`. **Every
  statement must be safe to re-run** (`IF NOT EXISTS`, idempotent updates): a
  pipeline keeps going after a failed statement, and the version is recorded
  only when all statements succeeded.
- Embed it: `node scripts/files-store-embed-migrations.mjs` (the SQL test fails
  if the embedded file differs from the `.sql` files).
- Deploy, then apply to every registered database:

  ```
  npx convex run filesStoreActions:migrateAll
  ```
- Credentials are only issued for databases at the latest schema version, so
  agents stay on Convex for a database until its migration finished. A changed
  checksum of an applied migration marks the database `failed` with
  `migration checksum drift vN`; never edit an applied migration.

## 5. Switching the backend

- `convex` → `dual`: `npx convex env set FILES_BACKEND dual`. Takes effect on the
  next function call; no deploy needed.
  - Agents 1.2.x+ with this change ask `/api/filesStoreCredentials` at scan and
    watch start, then write the rows Convex accepted to their workspace
    database. Older agents keep working; their uploads mark the workspace
    "needs backfill".
  - Convex keeps every upload rule (sub-1 MB skip, scan-root check, project
    matching, `observationRevision` fence) and returns the accepted rows.
- `turso` is not available until PR B (it behaves as `dual`).
- While in `dual`, do not run `compaction:run` or `tenants:backfillExistingData`:
  both change Convex rows without the mirror. If you must, run a backfill after.

### What marks a workspace "needs backfill"

`mirrorDirtySince` is set (once) by uploads from agents without the mirror
protocol, a failed agent mirror write (`/api/filesMirrorStatus`), restore,
quarantine, drive removal (purge), cloud metadata uploads, and the dev seed.

**Accepted gap:** if an agent crashes after Convex accepted a batch but before
its Turso write, nothing marks the workspace. Verify (section 7) is the gate
that catches this; always verify before any switch.

## 6. Backfill (= reconcile)

```
node scripts/files-store-run.mjs backfill --dry-run          # counts only, reads Convex, works in any mode
node scripts/files-store-run.mjs backfill                    # copy + sweep (needs FILES_BACKEND=dual)
node scripts/files-store-run.mjs backfill --tenants a,b      # by id or slug
node scripts/files-store-run.mjs backfill --skip qa-1,qa-2   # skip wins over allow
node scripts/files-store-run.mjs resume --run <runId>
node scripts/files-store-run.mjs cancel --run <runId>
node scripts/files-store-run.mjs status
```

In PR A the script refuses every deployment except `dev:nautical-giraffe-891`
and loopback backends. Without the script, the same functions are
`filesStore:startBackfill`, `filesStore:runStatus`, `filesStore:resumeRun`,
`filesStore:cancelRun`.

Per workspace a run: provisions the database, opens a pass (clears the dirty
mark; later marks need another pass), copies legacy rows without a `tenantId`
(routed through their drive; rows with no known drive are `orphans`), copies
the workspace's `files` and `cloudFiles` in pages of 500, then sweeps:
drives that have rows in Turso but none in Convex are removed, and for drives
where Turso has more rows than Convex, older rows Convex no longer has are
deleted. Rows written at or after the pass started are never swept.

- Idempotent: unchanged rows write nothing (a second run shows `upserted 0`).
- Resumable: the run saves its position after every page and works in
  4-minute slices. If it fails, fix the cause and `resume`.
- Totals per workspace: read, upserted, rowsWritten, unchanged, conflicts,
  invalid, healed, swept. Logs carry ids and counts only.
- `conflicts` are two Convex rows with the same `(drive, path)`. They fail
  verify until resolved. A stale Turso row holding the same key (deleted in
  Convex) is removed automatically and counted as `healed`.
- Re-run until `filesStore:status` shows `needsBackfill: false` for every
  workspace in scope (exit code 1 means "another pass needed or issues").
- `--write-factor f` adds `rows × f` to a dry run when index writes count
  (from the measurement in section 10).

## 7. Verify

```
node scripts/files-store-run.mjs verify [--tenants a,b] [--skip c]
```

For each workspace: row counts, active counts and a SHA-256 checksum over every
copied field of every row, per drive (Convex vs Turso); a 200-row field-by-field
sample; the duplicate groups (Convex rows grouped by the same key as
`convex/duplicates.ts` vs `GROUP BY` SQL on Turso); and, when the published
analysis is current, every open Duplicate Center group must exist in SQL with
the same size.

| Verdict | Exit | Meaning |
|---|---|---|
| PASS | 0 | Everything matches. |
| FAIL | 1 | A mismatch that activity does not explain. The report lists ids and field names, never values. |
| INCONCLUSIVE | 2 | Mismatches only where there was activity after verify started (a later scan, a later dirty mark, rows mirrored later). Re-run in a quiet window. |
| error | 3 | Precondition or run failure. |

Cost: verify reads every Convex file row about twice (digests and duplicate
groups) and every Turso row once. Run it deliberately, not on a schedule.

## 8. Credentials and rotation

- `POST /api/filesStoreCredentials` (machine token required): re-reads the
  machine row (revoked, removed, re-issued or foreign tokens get 401), applies a
  per-machine limit (12/hour, burst 6), mints a full-access token for that
  workspace's database only, checks the machine again, and returns it. The
  token is never stored, logged or passed between Convex functions; the agent
  keeps it in memory only.
- Revoking or removing a machine schedules `filesStoreActions:rotateTenantCredentials`,
  which invalidates every token of that workspace's database (on AWS only that
  database). Other machines in the workspace get a 401 from Turso, fetch new
  credentials once and continue. By hand:

  ```
  npx convex run filesStoreActions:rotateTenantCredentials '{"tenantId":"<id>"}'
  ```
- A database token can run any SQL on its own workspace database. Convex stays
  authoritative in PR A, and verify gates any switch.

## 9. Rollback

- `npx convex env set FILES_BACKEND convex` takes effect at once: Convex stops
  returning rows to mirror and stops marking workspaces, and agents get
  `mode: "convex"` at their next credentials request. Turso data stays in place.
- A code rollback must keep `filesStoreDatabases` and `filesStoreRuns` in
  `convex/schema.ts` while they hold documents, or the schema push fails.
- Turso databases are never deleted by code. Delete test databases by hand in
  the Turso dashboard if wanted.

## 10. Production checklist (not run in PR A; each step needs the owner's OK)

1. Owner creates a separate prod group and a group-scoped API token without
   `db:delete`; sets `TURSO_API_TOKEN`, `TURSO_ORG`, `TURSO_GROUP`,
   `TURSO_DB_PREFIX` (for example `driveos-prod`) on prod.
2. Prepare the prod overlay: prod runs a composed rollout profile, so these
   changes ship as an overlay on that profile, not as `main`.
3. Dry run on prod (counts) and share the measured rows-written factor:
   `node scripts/files-store-run.mjs backfill --dry-run` (after the script's
   prod support lands in PR B).
4. Switch prod to `dual`, backfill (optionally `--skip` the QA workspaces).
5. Verify until PASS.

## 11. Dev cleanup

```
npx convex run filesStoreDevSeed:clear '{"tenantId":"<id>"}'   # repeat until done is true
npx convex env set FILES_BACKEND convex                          # optional
```

Delete the `driveos-dev-<tenantId>` test databases in the Turso dashboard if
you no longer need them. The dev-run state (synthetic logins) lives in the OS
temp folder `driveos-turso-dev-e2e`; delete it when finished.
