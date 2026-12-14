-- driveos:transaction
-- DriveOS per-workspace file store, schema v2.
-- Runs as ONE transaction together with its schema_migrations row (the first
-- line marks it), so a failure leaves v1 untouched and a re-run after success
-- does nothing. Statements here need not be re-runnable on their own.
--
-- 1. files becomes a WITHOUT ROWID table clustered on its TEXT primary key,
--    which removes the automatic primary-key index that a rowid table needs.
-- 2. files_classification is dropped: no query reads it.
-- Together: 7 -> 5 b-tree rows written per inserted file (measured on dev,
-- see the PR B description).
-- 3. catalog_state holds the catalog generation that every catalog write
--    bumps in the same transaction, so SQL analysis can detect changes.
CREATE TABLE files_v2 (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 64),
  drive_id TEXT,
  machine_id TEXT,
  project_id TEXT,
  source TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  extension TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at_file REAL NOT NULL,
  modified_at_file REAL NOT NULL,
  last_seen_at REAL NOT NULL,
  deleted_at REAL,
  observation_revision INTEGER NOT NULL DEFAULT 0,
  quick_hash TEXT,
  full_hash TEXT,
  classification TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  storage_tier TEXT NOT NULL,
  is_generated INTEGER NOT NULL CHECK (is_generated IN (0, 1)),
  is_raw INTEGER NOT NULL CHECK (is_raw IN (0, 1)),
  is_final INTEGER NOT NULL CHECK (is_final IN (0, 1)),
  is_project_file INTEGER NOT NULL CHECK (is_project_file IN (0, 1)),
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
  synced_at INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO files_v2 (id, drive_id, machine_id, project_id, source, path, name, extension, size_bytes, created_at_file, modified_at_file,
  last_seen_at, deleted_at, observation_revision, quick_hash, full_hash, classification, risk_level, storage_tier, is_generated, is_raw,
  is_final, is_project_file, metadata, synced_at)
SELECT id, drive_id, machine_id, project_id, source, path, name, extension, size_bytes, created_at_file, modified_at_file,
  last_seen_at, deleted_at, observation_revision, quick_hash, full_hash, classification, risk_level, storage_tier, is_generated, is_raw,
  is_final, is_project_file, metadata, synced_at FROM files;
DROP TABLE files;
ALTER TABLE files_v2 RENAME TO files;
CREATE UNIQUE INDEX files_drive_path ON files(drive_id, path);
CREATE INDEX files_full_hash ON files(full_hash);
CREATE INDEX files_quick_hash_size ON files(quick_hash, size_bytes);
CREATE INDEX files_project ON files(project_id);
CREATE TABLE IF NOT EXISTS catalog_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL
);
INSERT OR IGNORE INTO catalog_state (id, generation) VALUES (1, 0);
