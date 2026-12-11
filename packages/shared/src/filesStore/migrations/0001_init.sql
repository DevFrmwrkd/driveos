-- DriveOS per-workspace file store, schema v1.
-- Every statement must be safe to re-run: a Hrana pipeline does not stop after
-- a failed statement, and the runner records the version only after every
-- statement succeeded. Keep that rule for all future migrations.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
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
);
CREATE UNIQUE INDEX IF NOT EXISTS files_drive_path ON files(drive_id, path);
CREATE INDEX IF NOT EXISTS files_full_hash ON files(full_hash);
CREATE INDEX IF NOT EXISTS files_quick_hash_size ON files(quick_hash, size_bytes);
CREATE INDEX IF NOT EXISTS files_project ON files(project_id);
CREATE INDEX IF NOT EXISTS files_classification ON files(classification);
CREATE TABLE IF NOT EXISTS cloud_files (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  provider TEXT NOT NULL,
  provider_file_id TEXT NOT NULL,
  cloud_connection_id TEXT NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  md5_checksum TEXT,
  modified_time REAL NOT NULL,
  trashed INTEGER NOT NULL CHECK (trashed IN (0, 1)),
  project_id TEXT,
  classification TEXT NOT NULL,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
  synced_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cloud_files_provider_file ON cloud_files(provider, provider_file_id);
