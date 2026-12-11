// Applies the embedded migrations to ONE database. Turso's multi-db schema
// feature is deprecated, so Convex runs this for every registered database.
import { FilesStoreError, type PipelineClient } from "./pipeline";
import { MIGRATIONS, type FilesStoreMigration } from "./migrations.generated";

export class MigrationDriftError extends Error {
  constructor(readonly version: number) {
    super(`migration checksum drift v${version}`);
    this.name = "MigrationDriftError";
  }
}

const LEDGER = "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)";

/** Reads the applied versions and fails on checksum drift. */
export async function appliedMigrations(client: PipelineClient, migrations: FilesStoreMigration[] = MIGRATIONS) {
  const [, ledger] = await client.execute([{ sql: LEDGER }, { sql: "SELECT version, checksum FROM schema_migrations ORDER BY version" }]);
  const applied = new Map<number, string>();
  for (const row of ledger.rows) {
    if (typeof row.version !== "number" || typeof row.checksum !== "string")
      throw new FilesStoreError("invalid_response", "schema_migrations holds a malformed row.");
    applied.set(row.version, row.checksum);
  }
  for (const [version, checksum] of applied) {
    const known = migrations.find(migration => migration.version === version);
    if (known && known.checksum !== checksum) throw new MigrationDriftError(version);
  }
  return applied;
}

/**
 * Applies every pending migration in order. Either every statement can be
 * re-run (the version is recorded only after all of them succeeded, so a retry
 * after a partial failure is safe), or the migration is marked transactional
 * and its statements run in one transaction together with the version row.
 */
export async function applyMigrations(client: PipelineClient, now: number, migrations: FilesStoreMigration[] = MIGRATIONS):
  Promise<{ applied: number[]; version: number }> {
  const done = await appliedMigrations(client, migrations);
  const applied: number[] = [];
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (done.has(migration.version)) continue;
    const record = {
      sql: "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?) ON CONFLICT(version) DO NOTHING",
      args: [migration.version, migration.name, migration.checksum, Math.floor(now)],
    };
    if (migration.transactional) {
      await client.executeTransaction([...migration.statements.map(sql => ({ sql })), record]);
    } else {
      await client.execute(migration.statements.map(sql => ({ sql })));
      await client.execute([record]);
    }
    done.set(migration.version, migration.checksum);
    applied.push(migration.version);
  }
  let version = 0;
  while (done.has(version + 1)) version++;
  return { applied, version };
}
