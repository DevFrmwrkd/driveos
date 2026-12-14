// Agent-safe parts of the Turso file store. platform.ts (the org API client)
// is intentionally not exported here; only Convex imports it directly.
export { createPipelineClient, decodeSqlValue, encodeSqlValue, FILES_MIRROR_PROTOCOL, FilesStoreError } from "./pipeline";
export type { FetchLike, FetchResponseLike, FilesStoreErrorKind, PipelineClient, SqlValue, Stmt, StmtResult } from "./pipeline";
export {
  CLOUD_FILE_COLUMNS, CLOUD_FILE_FIELDS, DUPLICATE_GROUPS_SQL, FILE_COLUMNS, FILE_FIELDS, FileRowError, MAX_DUPLICATE_HASH_LENGTH,
  canonicalCloudFileRow, canonicalFileRow, cloudFileRowFromSql, differingFields, duplicateGroupsOf, duplicateKey, fileRowFromSql,
  isTursoDatabaseUrl, isTursoHostname, upsertCloudFileRowsStatements, upsertFileRowsStatements, validateCloudFileRow, validateFileRow,
} from "./rows";
export type { CloudFileRow, DuplicateGroup, FileRow } from "./rows";
export {
  BUMP_GENERATION, COUNT_ACTIVE_FILES, GENERATION_SUBQUERY, MAX_IDS_PER_SELECT, MAX_LIST_LIMIT, READ_GENERATION, casDeleteFile, casUpdateFile,
  generationOf, insertFile, isCatalogId, listActiveFiles, listCloudFiles, markQuarantined, newCatalogId, purgeDrivePage, restoreFile,
  selectFilesByDrivePaths, selectFilesByIds, upsertCloudFiles,
  duplicateGroupPage, MAX_GROUP_MEMBERS, MAX_PAGE_GROUPS, MAX_PAGE_MEMBER_ROWS, MAX_SELECTED_FILES, projectSelection, projectTotals,
  recommendationCandidates, trustScoreSql,
} from "./catalog";
export type { ActiveFilesFilter, CatalogFingerprintArgs, CloudFilesFilter } from "./catalog";
export { applyMigrations, appliedMigrations, MigrationDriftError } from "./migrate";
export { LATEST_SCHEMA_VERSION, MIGRATIONS } from "./migrations.generated";
export type { FilesStoreMigration } from "./migrations.generated";
