import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createFakeTurso, tursoFloatArg } from "./lib/fake-turso.mjs";
import { generatedFile, generatedSource, readMigrations } from "./files-store-embed-migrations.mjs";

// SQL-level checks for the Turso file store: migrations, upsert fences,
// value encoding and the duplicate-group SQL, run on node:sqlite through the
// real pipeline client (built by `npm run build --workspace=packages/shared`).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const store = require(path.join(root, "packages/shared/dist/filesStore/index.js"));
const platform = require(path.join(root, "packages/shared/dist/filesStore/platform.js"));
const { createPipelineClient, applyMigrations, upsertFileRowsStatements, upsertCloudFileRowsStatements, validateFileRow, fileRowFromSql,
  canonicalFileRow, duplicateGroupsOf, DUPLICATE_GROUPS_SQL, decodeSqlValue, encodeSqlValue, FilesStoreError, LATEST_SCHEMA_VERSION, MIGRATIONS } = store;

function fileRow(patch = {}) {
  return {
    id: "k17abc0000000000000000000000001", driveId: "drive1", machineId: "machine1", projectId: null, source: "local",
    path: "/Volumes/Media/a.mov", name: "a.mov", extension: "mov", sizeBytes: 5_000_000,
    createdAtFile: 1_700_000_000_000.25, modifiedAtFile: 1_700_000_123_456.789, lastSeenAt: 1_700_000_200_000, deletedAt: null,
    observationRevision: 1, quickHash: "q1", fullHash: null, classification: "RAW", riskLevel: "red", storageTier: "hot",
    isGenerated: false, isRaw: true, isFinal: false, isProjectFile: false, metadata: null, syncedAt: 1000, ...patch,
  };
}

async function migrated() {
  const turso = createFakeTurso();
  const db = turso.standalone("driveos-test-t1");
  const client = createPipelineClient({ url: db.url, token: db.token, fetch: turso.fetch });
  await applyMigrations(client, 1);
  return { turso, db, client };
}
const rowsOf = async (client, sql, args = []) => (await client.execute([{ sql, args }]))[0].rows;

// Exact file times and the doubles Turso stored for them when they were sent
// as Hrana floats (dev, PR 85: B's two purge-pair rows, then four probe values).
const DEV_LOSSY_TIMES = [[1797221013210.6707, 1797221013210.671], [1797221294227.3901, 1797221294227.39],
  [1600689327717.4045, 1600689327717.4043], [1642522817850.1445, 1642522817850.1443], [1712831115722.8975, 1712831115722.8977],
  [1640772914887.1157, 1640772914887.1155]];

/** Windows-style file times: milliseconds with a 100 ns fraction, 2020 to 2027. */
function windowsFileTimes(count, seed = 42) {
  let x = seed;
  const random = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  return Array.from({ length: count }, () => (Math.floor((1.6e12 + random() * 2.5e11) * 1e4) + Math.floor(random() * 1e4)) / 1e4);
}

/** A statement sent the way protocol 1 agents and earlier backends sent it: non-integer numbers as Hrana floats. */
async function executeAsProtocol1(turso, db, stmt) {
  const args = (stmt.args ?? []).map(value => typeof value === "number" && !Number.isSafeInteger(value) ? { type: "float", value } : encodeSqlValue(value));
  const response = await turso.fetch(`${db.url}/v2/pipeline`, { method: "POST", redirect: "manual",
    headers: { Authorization: `Bearer ${db.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requests: [{ type: "execute", stmt: { sql: stmt.sql, args } }, { type: "close" }] }) });
  const [result] = JSON.parse(await response.text()).results;
  assert.equal(result.type, "ok", JSON.stringify(result));
  return result.response.result;
}

test("migrations apply twice, keep the same schema and create the required indexes", async () => {
  const turso = createFakeTurso();
  const db = turso.standalone("driveos-test-m");
  const client = createPipelineClient({ url: db.url, token: db.token, fetch: turso.fetch });
  const first = await applyMigrations(client, 1);
  assert.deepEqual(first, { applied: [1, 2], version: LATEST_SCHEMA_VERSION });
  assert.equal(LATEST_SCHEMA_VERSION, 2);
  const master = () => db.sqlite.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const before = master();
  const second = await applyMigrations(client, 2);
  assert.deepEqual(second, { applied: [], version: LATEST_SCHEMA_VERSION });
  assert.deepEqual(master(), before);
  const indexes = Object.fromEntries(db.sqlite.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all().map(row => [row.name, row.sql]));
  assert.match(indexes.files_drive_path, /CREATE UNIQUE INDEX .*files\(drive_id, path\)/);
  assert.match(indexes.files_full_hash, /files\(full_hash\)/);
  assert.match(indexes.files_quick_hash_size, /files\(quick_hash, size_bytes\)/);
  assert.match(indexes.files_project, /files\(project_id\)/);
  assert.equal(indexes.files_classification, undefined, "v2 drops the unused classification index");
  assert.match(indexes.cloud_files_provider_file, /CREATE UNIQUE INDEX .*cloud_files\(provider, provider_file_id\)/);
  assert.equal(Object.keys(indexes).filter(name => name.startsWith("files_")).length, 4, "keep the files index list minimal");
  const filesSql = db.sqlite.prepare("SELECT sql FROM sqlite_master WHERE name = 'files'").get().sql;
  assert.match(filesSql, /WITHOUT ROWID\s*$/);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'sqlite_autoindex_files%'").get().n, 0,
    "a WITHOUT ROWID table needs no separate primary-key index");
  assert.deepEqual(db.sqlite.prepare("SELECT id, generation FROM catalog_state").all().map(row => ({ ...row })), [{ id: 1, generation: 0 }]);
  assert.deepEqual(db.sqlite.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all().map(row => ({ ...row })),
    [{ version: 1, name: "0001_init" }, { version: 2, name: "0002_without_rowid" }]);
});

test("every statement of a non-transactional migration can be re-run; transactional ones are marked by their first line", async () => {
  assert.deepEqual(MIGRATIONS.map(m => [m.version, Boolean(m.transactional)]), [[1, false], [2, true]]);
  const turso = createFakeTurso();
  const db = turso.standalone("driveos-test-rerun");
  const client = createPipelineClient({ url: db.url, token: db.token, fetch: turso.fetch });
  const v1 = MIGRATIONS.filter(m => m.version === 1);
  await applyMigrations(client, 1, v1);
  const master = () => db.sqlite.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const before = master();
  for (const migration of v1) await client.execute(migration.statements.map(sql => ({ sql })));
  assert.deepEqual(master(), before);
  for (const migration of readMigrations()) {
    const firstLine = fs.readFileSync(path.join(root, "packages/shared/src/filesStore/migrations", `${migration.name}.sql`), "utf8").split("\n", 1)[0].trim();
    assert.equal(Boolean(migration.transactional), firstLine === "-- driveos:transaction", migration.name);
  }
});

test("the embedded migrations equal the .sql files, and checksum drift is refused", async () => {
  const actual = fs.readFileSync(generatedFile, "utf8").replace(/\r\n/g, "\n");
  assert.equal(actual, generatedSource(), "Run node scripts/files-store-embed-migrations.mjs");
  assert.deepEqual(MIGRATIONS.map(m => m.checksum), readMigrations().map(m => m.checksum));
  const { client, db } = await migrated();
  db.sqlite.prepare("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 1").run();
  await assert.rejects(applyMigrations(client, 3), /migration checksum drift v1/);
});

test("upserts: higher revisions win, lower ones are ignored, equal revisions need a newer sync and a real change", async () => {
  const { client } = await migrated();
  const write = async row => (await client.execute(upsertFileRowsStatements([row])))[0];
  const read = async () => fileRowFromSql((await rowsOf(client, "SELECT * FROM files"))[0]);
  assert.equal((await write(fileRow())).affectedRowCount, 1);
  assert.equal((await write(fileRow({ observationRevision: 2, sizeBytes: 6_000_000, syncedAt: 900 }))).affectedRowCount, 1, "a higher revision wins even with an older sync time");
  assert.equal((await read()).sizeBytes, 6_000_000);
  assert.equal((await write(fileRow({ observationRevision: 1, sizeBytes: 1, syncedAt: 5000 }))).affectedRowCount, 0, "a lower revision is ignored");
  assert.equal((await read()).sizeBytes, 6_000_000);
  // Quarantine sets deletedAt without a revision bump: the newer sync wins.
  assert.equal((await write(fileRow({ observationRevision: 2, sizeBytes: 6_000_000, deletedAt: 1_700_000_300_000, syncedAt: 2000 }))).affectedRowCount, 1);
  assert.equal((await read()).deletedAt, 1_700_000_300_000);
  assert.equal((await write(fileRow({ observationRevision: 2, sizeBytes: 6_000_000, deletedAt: null, syncedAt: 1500 }))).affectedRowCount, 0, "an older sync at the same revision is ignored");
  // An unchanged row writes nothing, whatever its sync time.
  const unchanged = await write(fileRow({ observationRevision: 2, sizeBytes: 6_000_000, deletedAt: 1_700_000_300_000, syncedAt: 9000 }));
  assert.equal(unchanged.affectedRowCount, 0);
  assert.equal(unchanged.rowsWritten, 0);
});

test("a UNIQUE (drive_id, path) conflict fails only its statement, with kind constraint", async () => {
  const { client } = await migrated();
  await client.execute(upsertFileRowsStatements([fileRow()]));
  const clash = fileRow({ id: "k17abc0000000000000000000000002" });
  const other = fileRow({ id: "k17abc0000000000000000000000003", path: "/Volumes/Media/b.mov" });
  const settled = await client.executeSettled([...upsertFileRowsStatements([clash]), ...upsertFileRowsStatements([other])]);
  assert.ok(settled[0] instanceof FilesStoreError);
  assert.equal(settled[0].kind, "constraint");
  assert.equal(settled[0].statementIndex, 0);
  assert.equal(settled[1].affectedRowCount, 1, "the next statement still runs");
  await assert.rejects(client.execute(upsertFileRowsStatements([clash])), error => error.kind === "constraint");
  // NULL drive ids are not constrained by the unique index.
  await client.execute(upsertFileRowsStatements([fileRow({ id: "n1", driveId: null }), fileRow({ id: "n2", driveId: null })]));
  assert.equal((await rowsOf(client, "SELECT COUNT(*) AS n FROM files WHERE drive_id IS NULL"))[0].n, 2);
});

test("multi-row statements hold at most 100 rows and cloud files use the synced_at fence", async () => {
  const rows = Array.from({ length: 250 }, (_, i) => fileRow({ id: `id${i}`, path: `/p/${i}` }));
  const statements = upsertFileRowsStatements(rows);
  assert.deepEqual(statements.map(s => s.args.length / 25), [100, 100, 50]);
  assert.throws(() => upsertFileRowsStatements(rows, 101), /1 to 100/);
  const { client } = await migrated();
  await client.execute(statements);
  assert.equal((await rowsOf(client, "SELECT COUNT(*) AS n FROM files"))[0].n, 250);
  const cloud = { id: "c1", provider: "google_drive", providerFileId: "p1", cloudConnectionId: "conn", name: "a", path: "/a", parentId: "root",
    sizeBytes: 10, mimeType: "video/mp4", md5Checksum: null, modifiedTime: 1.5, trashed: false, projectId: null, classification: "RAW", metadata: null, syncedAt: 10 };
  assert.equal((await client.execute(upsertCloudFileRowsStatements([cloud])))[0].affectedRowCount, 1);
  assert.equal((await client.execute(upsertCloudFileRowsStatements([{ ...cloud, name: "b", syncedAt: 5 }])))[0].affectedRowCount, 0);
  assert.equal((await client.execute(upsertCloudFileRowsStatements([{ ...cloud, name: "b", syncedAt: 20 }])))[0].affectedRowCount, 1);
  assert.equal((await client.execute(upsertCloudFileRowsStatements([{ ...cloud, name: "b", syncedAt: 30 }])))[0].affectedRowCount, 0);
});

test("fractional times round-trip exactly; NaN, unsafe integers and bad metadata are refused", async () => {
  const { client } = await migrated();
  const row = fileRow({ createdAtFile: 1_700_000_000_000.123, modifiedAtFile: 1_733_912_345_678.9012, lastSeenAt: 0.1 + 0.2,
    metadata: JSON.stringify({ a: 1, nested: { b: [1, 2] } }) });
  await client.execute(upsertFileRowsStatements([row]));
  const back = fileRowFromSql((await rowsOf(client, "SELECT * FROM files"))[0]);
  assert.ok(Object.is(back.modifiedAtFile, row.modifiedAtFile));
  assert.ok(Object.is(back.createdAtFile, row.createdAtFile));
  assert.ok(Object.is(back.lastSeenAt, row.lastSeenAt));
  assert.equal(canonicalFileRow(back), canonicalFileRow(row));
  assert.throws(() => validateFileRow(fileRow({ sizeBytes: Number.NaN })), /sizeBytes/);
  assert.throws(() => validateFileRow(fileRow({ modifiedAtFile: Infinity })), /modifiedAtFile/);
  assert.throws(() => validateFileRow(fileRow({ sizeBytes: 2 ** 60 })), /sizeBytes/);
  assert.throws(() => validateFileRow(fileRow({ observationRevision: 1.5 })), /observationRevision/);
  assert.throws(() => validateFileRow(fileRow({ metadata: "{not json" })), /metadata/);
  assert.throws(() => validateFileRow(fileRow({ isRaw: 1 })), /isRaw/);
  assert.throws(() => validateFileRow({ ...fileRow(), id: undefined }), /id/);
  assert.throws(() => encodeSqlValue(Number.NaN), /finite/);
  assert.throws(() => decodeSqlValue({ type: "integer", value: "9007199254740993" }), /safe range/);
  assert.throws(() => decodeSqlValue({ type: "blob", base64: "AA==" }), /blob/);
  assert.equal(decodeSqlValue({ type: "integer", value: "9007199254740991" }), Number.MAX_SAFE_INTEGER);
  // The CHECK constraint is the last line of defence for direct SQL writes.
  await assert.rejects(client.execute([{ sql: "UPDATE files SET metadata = ?", args: ["{bad"] }]), /CHECK constraint failed/);
  assert.deepEqual(Object.keys(validateFileRow({ ...fileRow(), extra: 1 })).includes("extra"), false, "unknown fields are dropped");
});

test("17-digit file times round-trip exactly: non-integer numbers go to Turso as text, not as floats it parses lossily", async () => {
  // The fake parses float arguments the way Turso does.
  for (const [exact, stored] of DEV_LOSSY_TIMES) assert.equal(tursoFloatArg(exact), stored, String(exact));
  assert.deepEqual(encodeSqlValue(1797221013210.6707), { type: "text", value: "1797221013210.6707" });
  assert.deepEqual(encodeSqlValue(-0.5), { type: "text", value: "-0.5" });
  assert.deepEqual(encodeSqlValue(1_797_221_013_210), { type: "integer", value: "1797221013210" });
  assert.deepEqual(encodeSqlValue(false), { type: "integer", value: "0" });
  const { client } = await migrated();
  const times = [...DEV_LOSSY_TIMES.map(([exact]) => exact), ...windowsFileTimes(2000)];
  assert.ok(times.filter(time => tursoFloatArg(time) !== time).length >= 50, "the sweep holds values a float argument would change");
  const rows = times.map((time, i) => fileRow({ id: `t${i}`, path: `/times/${i}.mov`, createdAtFile: time, modifiedAtFile: times[(i + 1) % times.length] }));
  await client.execute(upsertFileRowsStatements(rows));
  const back = new Map((await rowsOf(client, "SELECT * FROM files")).map(raw => [raw.id, fileRowFromSql(raw)]));
  const changed = rows.filter(row => !Object.is(back.get(row.id)?.createdAtFile, row.createdAtFile) || !Object.is(back.get(row.id)?.modifiedAtFile, row.modifiedAtFile));
  assert.deepEqual(changed.map(row => row.createdAtFile), [], "every time reads back as the same double");
  assert.deepEqual(await rowsOf(client, "SELECT DISTINCT typeof(created_at_file) AS t, typeof(modified_at_file) AS m FROM files"), [{ t: "real", m: "real" }]);
  // A deletion receipt compares its 17-digit modifiedAtFile with the stored REAL value.
  const [first] = rows;
  const fingerprint = { path: first.path, sizeBytes: first.sizeBytes, modifiedAtFile: first.modifiedAtFile, quickHash: first.quickHash, fullHash: first.fullHash };
  assert.equal(fingerprint.modifiedAtFile, 1797221294227.3901);
  const [deleted] = await client.execute([store.casDeleteFile({ id: first.id, expectedRevision: 1, fingerprint, deletedAt: 50, syncedAt: 60 })]);
  assert.equal(deleted.affectedRowCount, 1);
});

test("a row Turso holds as the neighbouring double (a protocol 1 write) is rewritten by the next upsert, then left alone", async () => {
  const { turso, db, client } = await migrated();
  const row = fileRow({ createdAtFile: 1797221013210.6707, modifiedAtFile: 1797221294227.3901, syncedAt: 1000 });
  await executeAsProtocol1(turso, db, upsertFileRowsStatements([row])[0]);
  const stored = async () => { const back = fileRowFromSql((await rowsOf(client, "SELECT * FROM files"))[0]); return [back.createdAtFile, back.modifiedAtFile]; };
  assert.deepEqual(await stored(), [1797221013210.671, 1797221294227.39], "what dev workspace B holds");
  // Sent as floats again, the values parse to the stored doubles, so the upsert sees no change.
  assert.equal((await executeAsProtocol1(turso, db, upsertFileRowsStatements([{ ...row, syncedAt: 2000 }])[0])).affected_row_count, 0);
  const [healed] = await client.execute(upsertFileRowsStatements([{ ...row, syncedAt: 3000 }]));
  assert.equal(healed.affectedRowCount, 1);
  assert.deepEqual(await stored(), [row.createdAtFile, row.modifiedAtFile]);
  const [again] = await client.execute(upsertFileRowsStatements([{ ...row, syncedAt: 4000 }]));
  assert.equal(again.affectedRowCount, 0, "an exact row is unchanged");
});

test("the duplicate SQL matches duplicateKey on a randomized catalog", async () => {
  const { client } = await migrated();
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = list => list[Math.floor(random() * list.length)];
  const hashes = ["", "h1", "h2", "h3", "x".repeat(512), "y".repeat(513), null];
  const rows = Array.from({ length: 600 }, (_, i) => fileRow({
    id: `id${String(i).padStart(4, "0")}`, path: `/p/${i}`, sizeBytes: pick([0, 0, 1, 10, 1000, 5_000_000]),
    fullHash: pick(hashes), quickHash: pick(hashes), deletedAt: random() < 0.15 ? 5 : null,
  }));
  await client.execute(upsertFileRowsStatements(rows));
  const sql = (await rowsOf(client, DUPLICATE_GROUPS_SQL)).map(r => ({ k: r.k, n: r.n, minId: r.min_id, maxId: r.max_id, bytes: r.bytes }));
  const js = duplicateGroupsOf(rows);
  assert.ok(js.length >= 5, "the fixture must produce several groups");
  assert.deepEqual(sql, js);
  assert.ok(js.every(group => !group.k.endsWith("y".repeat(513))), "hashes longer than 512 never group");
  assert.ok(js.some(group => group.k === `exact:${"x".repeat(512)}` || group.k === `likely:${"x".repeat(512)}`), "a 512-character hash still groups");
});

test("the duplicate key logic in convex/duplicates.ts is unchanged (source pin)", () => {
  const source = fs.readFileSync(path.join(root, "convex/duplicates.ts"), "utf8").replace(/\r\n/g, "\n");
  for (const line of [
    "if (!(file.sizeBytes > 0)) continue;",
    'const type = file.fullHash ? "exact" : file.quickHash ? "likely" : null;',
    "if (!type) continue;",
    "const hash = (file.fullHash || file.quickHash)!;",
    "if (hash.length > MAX_DUPLICATE_HASH_LENGTH) continue;",
    "const key = `${type}:${hash}`;",
  ]) assert.ok(source.includes(line), `duplicates.ts changed; update rows.ts duplicateKey and DUPLICATE_GROUPS_SQL first: ${line}`);
  assert.match(source, /const MAX_DUPLICATE_HASH_LENGTH = 512;/);
  assert.match(source, /withIndex\("by_tenant_active", q =>\s*q\.eq\("tenantId", work\.tenantId\)\.eq\("deletedAt", undefined\)\)/);
});

test("pipeline errors never contain the token or SQL arguments, and redirects are refused", async () => {
  const turso = createFakeTurso();
  const db = turso.standalone("driveos-test-e");
  const secretArg = "secret-argument-value-123";
  const client = createPipelineClient({ url: db.url, token: db.token, fetch: turso.fetch });
  const failures = [];
  const capture = async promise => { try { await promise; } catch (error) { failures.push(error); } };
  await capture(client.execute([{ sql: "SELECT * FROM missing_table WHERE x = ?", args: [secretArg] }]));
  turso.fault(() => true, () => turso.response(307, { location: "https://elsewhere.example" }));
  await capture(client.execute([{ sql: "SELECT ?", args: [secretArg] }]));
  turso.fault(() => true, () => turso.response(500, `internal error for ${db.token} ${secretArg}`));
  await capture(client.execute([{ sql: "SELECT ?", args: [secretArg] }]));
  turso.fault(() => true, () => { throw new Error(`socket closed ${db.token}`); });
  await capture(client.execute([{ sql: "SELECT ?", args: [secretArg] }]));
  const wrong = createPipelineClient({ url: db.url, token: "not-the-token", fetch: turso.fetch });
  await capture(wrong.execute([{ sql: "SELECT 1" }]));
  assert.deepEqual(failures.map(error => error.kind), ["sql", "http", "http", "network", "unauthorized"]);
  for (const error of failures) {
    assert.ok(error instanceof FilesStoreError);
    assert.ok(error.message.length <= 200);
    assert.equal(error.message.includes(db.token), false);
    assert.equal(error.message.includes(secretArg), false);
    assert.equal(String(error.stack).includes(db.token), false);
  }
  assert.match(failures[1].message, /redirect/);
  assert.ok(turso.calls.every(call => call.redirect === "manual"));
  assert.equal(turso.calls.filter(call => call.url.includes("elsewhere")).length, 0);
  assert.throws(() => createPipelineClient({ url: "https://host.turso.io/path?x=1", token: "t" }), /invalid/);
});

test("platform names are prefix-checked and the client has no delete operation", async () => {
  const { tenantDatabaseName, createPlatformClient } = platform;
  assert.equal(tenantDatabaseName("driveos-dev", "k17abc0000000000000000000000001"), "driveos-dev-k17abc0000000000000000000000001");
  for (const [prefix, tenant] of [["Driveos", "k17abc0000000000"], ["dr", "k17abc0000000000"], ["driveos-dev", "short"], ["driveos-dev", "UPPERCASE00000000"],
    ["driveos-dev", "k17abc0000000000/../x"], ["driveos-dev-very-long-prefix", "k17abc0000000000000000000000001"]])
    assert.throws(() => tenantDatabaseName(prefix, tenant), /invalid|cannot|64/);
  const turso = createFakeTurso();
  const client = createPlatformClient({ org: "frmwrkd", apiToken: "api-token", group: "default", dbPrefix: "driveos-dev", fetch: turso.fetch });
  await assert.rejects(client.createDatabase("driveos-prod-k17abc0000000000"), /outside the configured prefix/);
  await assert.rejects(client.mintToken("other-db", { authorization: "full-access", expirationMinutes: 60 }), /outside the configured prefix/);
  const created = await client.createDatabase("driveos-dev-k17abc0000000000");
  assert.equal(created.existed, false);
  assert.deepEqual(await client.createDatabase("driveos-dev-k17abc0000000000"), { hostname: created.hostname, existed: true });
  const source = fs.readFileSync(path.join(root, "packages/shared/src/filesStore/platform.ts"), "utf8");
  assert.equal(/"DELETE"|'DELETE'|db:delete/.test(source), false);
  assert.equal(Object.keys(client).some(key => /delete|destroy|remove/i.test(key)), false);
  assert.equal(/api\.turso\.tech/.test(source) && !/process\.env/.test(source), true, "the API base URL has no env override");
  const index = fs.readFileSync(path.join(root, "packages/shared/src/filesStore/index.ts"), "utf8") + fs.readFileSync(path.join(root, "packages/shared/src/index.ts"), "utf8");
  assert.equal(/from\s+["'][^"']*platform["']/.test(index), false, "platform.ts must never be re-exported to the agent");
});

// ---- PR B: transactions, migration 0002 and the catalog statements ----------

test("executeTransaction commits every statement, or rolls all of them back when one fails mid-batch", async () => {
  const { client, db, turso } = await migrated();
  const results = await client.executeTransaction([
    store.insertFile(fileRow({ id: "a1", path: "/p/a" })), store.insertFile(fileRow({ id: "a2", path: "/p/b" })), store.BUMP_GENERATION,
  ]);
  assert.deepEqual(results.map(r => r.affectedRowCount), [1, 1, 1]);
  assert.equal((await rowsOf(client, "SELECT COUNT(*) AS n FROM files"))[0].n, 2);
  // Statement 2 of 3 violates the primary key: nothing of the batch remains.
  await assert.rejects(client.executeTransaction([
    store.insertFile(fileRow({ id: "b1", path: "/p/c" })),
    { sql: "INSERT INTO files (id, source, path, name, extension, size_bytes, created_at_file, modified_at_file, last_seen_at, classification, risk_level, storage_tier, is_generated, is_raw, is_final, is_project_file, synced_at) SELECT id, source, '/p/z', name, extension, size_bytes, created_at_file, modified_at_file, last_seen_at, classification, risk_level, storage_tier, is_generated, is_raw, is_final, is_project_file, synced_at FROM files WHERE id = 'a1'" },
    store.BUMP_GENERATION,
  ]), error => error instanceof FilesStoreError && error.kind === "constraint" && error.statementIndex === 1);
  assert.deepEqual((await rowsOf(client, "SELECT id FROM files ORDER BY id")).map(r => r.id), ["a1", "a2"]);
  assert.equal(store.generationOf(await rowsOf(client, store.READ_GENERATION.sql)), 1, "the generation bump was rolled back too");
  // A failing COMMIT also leaves nothing behind.
  turso.failStatement(db.url.slice(8).split("-frmwrkd")[0], /^COMMIT$/);
  await assert.rejects(client.executeTransaction([store.insertFile(fileRow({ id: "c1", path: "/p/d" }))]), /did not commit/);
  assert.equal((await rowsOf(client, "SELECT COUNT(*) AS n FROM files"))[0].n, 2);
  assert.deepEqual(await client.executeTransaction([]), []);
});

test("0002 rebuilds a populated v1 database with identical rows; a re-run does nothing; a failed run leaves v1 intact", async () => {
  const turso = createFakeTurso();
  const db = turso.standalone("driveos-test-v1");
  const client = createPipelineClient({ url: db.url, token: db.token, fetch: turso.fetch });
  const v1 = MIGRATIONS.filter(m => m.version === 1);
  await applyMigrations(client, 1, v1);
  const rows = Array.from({ length: 120 }, (_, i) => fileRow({ id: `k${String(i).padStart(4, "0")}`, path: `/p/${i}`, driveId: i % 7 ? "d1" : null,
    modifiedAtFile: 1_733_912_345_678.9012 + i, fullHash: i % 3 ? null : `f${i % 5}`, deletedAt: i % 11 ? null : 1_700_000_300_000.5,
    metadata: i % 13 ? null : JSON.stringify({ i }), observationRevision: i }));
  await client.execute(upsertFileRowsStatements(rows));
  const snapshot = () => db.sqlite.prepare("SELECT * FROM files ORDER BY id").all().map(row => ({ ...row }));
  const before = snapshot();
  const v1Master = db.sqlite.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all().map(row => ({ ...row }));

  turso.failStatement("driveos-test-v1", /^ALTER TABLE files_v2 RENAME TO files$/);
  await assert.rejects(applyMigrations(client, 2), FilesStoreError);
  assert.deepEqual(db.sqlite.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all().map(row => ({ ...row })), v1Master, "the failed run left v1 untouched");
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(db.sqlite.prepare("SELECT version FROM schema_migrations").all().map(r => r.version), [1]);

  assert.deepEqual(await applyMigrations(client, 3), { applied: [2], version: 2 });
  assert.deepEqual(snapshot(), before, "every row and value survives the rebuild");
  for (const [a, b] of before.map((row, i) => [row, snapshot()[i]])) assert.ok(Object.is(a.modified_at_file, b.modified_at_file));
  assert.match(db.sqlite.prepare("SELECT sql FROM sqlite_master WHERE name = 'files'").get().sql, /WITHOUT ROWID/);
  assert.deepEqual(await applyMigrations(client, 4), { applied: [], version: 2 });
  assert.deepEqual(snapshot(), before);
  // The unique key still holds after the rebuild.
  const [clash] = await client.executeSettled([store.insertFile(fileRow({ id: "zz", path: "/p/1", driveId: "d1" }))]);
  assert.equal(clash.affectedRowCount, 0);
});

test("catalog statements: conditional insert, revision-checked update and delete, quarantine, restore, purge", async () => {
  const { client } = await migrated();
  const one = async stmt => (await client.execute([stmt]))[0];
  const get = async id => fileRowFromSql((await one(store.selectFilesByIds([id])[0])).rows[0]);
  assert.equal((await one(store.insertFile(fileRow({ id: "r1" })))).affectedRowCount, 1);
  assert.equal((await one(store.insertFile(fileRow({ id: "r2" })))).affectedRowCount, 0, "same drive and path: nothing inserted");

  assert.equal((await one(store.casUpdateFile(fileRow({ id: "r1", observationRevision: 2, sizeBytes: 7 }), 5))).affectedRowCount, 0, "stale revision");
  assert.equal((await one(store.casUpdateFile(fileRow({ id: "r1", observationRevision: 2, sizeBytes: 7, fullHash: "fh" }), 1))).affectedRowCount, 1);
  assert.deepEqual([(await get("r1")).sizeBytes, (await get("r1")).fullHash, (await get("r1")).observationRevision], [7, "fh", 2]);

  const fingerprint = { path: "/Volumes/Media/a.mov", sizeBytes: 7, modifiedAtFile: 1_700_000_123_456.789, quickHash: "q1", fullHash: "fh" };
  const del = patch => store.casDeleteFile({ id: "r1", expectedRevision: 2, fingerprint: { ...fingerprint, ...patch }, deletedAt: 50, syncedAt: 60 });
  assert.equal((await one(del({ quickHash: "other" }))).affectedRowCount, 0);
  assert.equal((await one(del({ fullHash: null }))).affectedRowCount, 0, "a missing hash never matches a stored one");
  assert.equal((await one(store.casDeleteFile({ id: "r1", expectedRevision: 1, fingerprint, deletedAt: 50, syncedAt: 60 }))).affectedRowCount, 0);
  assert.equal((await one(del({}))).affectedRowCount, 1);
  assert.deepEqual([(await get("r1")).deletedAt, (await get("r1")).observationRevision], [50, 3]);
  assert.equal((await one(del({}))).affectedRowCount, 0, "already deleted");

  assert.equal((await one(store.restoreFile("r1", 70, 71))).affectedRowCount, 1);
  assert.deepEqual([(await get("r1")).deletedAt, (await get("r1")).observationRevision, (await get("r1")).lastSeenAt], [null, 4, 70]);
  assert.equal((await one(store.markQuarantined("r1", 80, 81))).affectedRowCount, 1);
  assert.deepEqual([(await get("r1")).deletedAt, (await get("r1")).observationRevision], [80, 4], "quarantine does not bump the revision");
  assert.equal((await one(store.markQuarantined("r1", 90, 91))).affectedRowCount, 0);

  await client.execute(Array.from({ length: 7 }, (_, i) => store.insertFile(fileRow({ id: `p${i}`, path: `/purge/${i}`, driveId: "gone" }))));
  assert.equal((await one(store.purgeDrivePage("gone", 5))).affectedRowCount, 5);
  assert.equal((await one(store.purgeDrivePage("gone", 5))).affectedRowCount, 2);
  assert.equal((await one(store.purgeDrivePage("gone", 5))).affectedRowCount, 0);
});

test("catalog reads: ids and drive paths chunk at 200, active lists filter, order by id and clamp their limit", async () => {
  const ids = Array.from({ length: 450 }, (_, i) => `id${i}`);
  assert.deepEqual(store.selectFilesByIds([...ids, "id1"]).map(s => s.args.length), [200, 200, 50]);
  assert.deepEqual(store.selectFilesByDrivePaths("d", ids).map(s => s.args.length), [201, 201, 51]);
  const { client } = await migrated();
  await client.execute(Array.from({ length: 30 }, (_, i) => store.insertFile(fileRow({ id: `f${String(i).padStart(2, "0")}`, path: `/l/${i}`,
    driveId: i % 2 ? "odd" : "even", projectId: i % 3 ? null : "proj", classification: i % 5 ? "RAW" : "FINAL", riskLevel: i < 10 ? "red" : "green",
    deletedAt: i === 4 ? 1 : null }))));
  const list = async filter => (await client.execute([store.listActiveFiles(filter)]))[0].rows.map(r => r.id);
  assert.equal((await list({ limit: 100 })).length, 29, "deleted rows are excluded");
  assert.deepEqual(await list({ limit: 3 }), ["f00", "f01", "f02"]);
  assert.deepEqual(await list({ limit: 3, afterId: "f02" }), ["f03", "f05", "f06"]);
  assert.ok((await list({ driveId: "odd", limit: 100 })).every(id => Number(id.slice(1)) % 2 === 1));
  assert.deepEqual(await list({ projectId: "proj", classification: "FINAL", limit: 100 }), ["f00", "f15"]);
  assert.equal((await list({ riskLevel: "red", limit: 100 })).length, 9);
  assert.equal(store.listActiveFiles({ limit: 10_000 }).args.at(-1), 500);
  assert.equal(store.listActiveFiles({ limit: -5 }).args.at(-1), 1);
  assert.equal(store.listActiveFiles({ limit: Number.NaN }).args.at(-1), 1);
  const [count] = await client.execute([store.COUNT_ACTIVE_FILES]);
  assert.deepEqual([count.rows[0].n, count.rows[0].generation], [29, 0]);
  // Values never reach the SQL text.
  const hostile = "x' OR 1=1 --";
  const stmt = store.listActiveFiles({ driveId: hostile, classification: hostile, limit: 5 });
  assert.equal(stmt.sql.includes(hostile), false);
  assert.deepEqual(await list({ driveId: hostile, limit: 5 }), []);
});

test("cloud upserts key on (provider, provider_file_id); new catalog ids are not Convex ids", async () => {
  const { client } = await migrated();
  const cloud = { id: "c1", provider: "google_drive", providerFileId: "p1", cloudConnectionId: "conn", name: "a", path: "/a", parentId: "root",
    sizeBytes: 10, mimeType: "video/mp4", md5Checksum: null, modifiedTime: 1.5, trashed: false, projectId: null, classification: "RAW", metadata: null, syncedAt: 10 };
  await client.execute(store.upsertCloudFiles([cloud, { ...cloud, id: "c2", providerFileId: "p2" }]));
  await client.execute([{ sql: "UPDATE cloud_files SET trashed = 1 WHERE id = 'c2'" }]);
  await client.execute(store.upsertCloudFiles([{ ...cloud, id: "ignored", name: "renamed", cloudConnectionId: "other", trashed: false },
    { ...cloud, id: "ignored2", providerFileId: "p2", name: "b" }]));
  // Like the Convex patch: name and metadata fields change; id, connection and trashed stay.
  assert.deepEqual((await rowsOf(client, "SELECT id, name, cloud_connection_id, trashed FROM cloud_files ORDER BY id")).map(r => ({ ...r })),
    [{ id: "c1", name: "renamed", cloud_connection_id: "conn", trashed: 0 }, { id: "c2", name: "b", cloud_connection_id: "conn", trashed: 1 }]);
  assert.deepEqual((await client.execute([store.listCloudFiles({ connectionId: "conn", limit: 10 })]))[0].rows.map(r => r.id), ["c1"]);
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const id = store.newCatalogId();
    assert.ok(store.isCatalogId(id), id);
    assert.equal(id.length, 32);
    seen.add(id);
  }
  assert.equal(seen.size, 200);
  assert.equal(store.isCatalogId("k17abc0000000000000000000000001"), false);
});

test("duplicate group pages: at most 32 groups, about 8,000 member rows, ranked members capped at 512, generation on every row", async () => {
  const { client } = await migrated();
  const rows = [];
  for (let g = 0; g < 40; g++) for (let i = 0; i < 2; i++) rows.push(fileRow({ id: `g${String(g).padStart(2, "0")}-${i}`, path: `/s/${g}/${i}`, fullHash: `h${String(g).padStart(2, "0")}` }));
  for (let g = 0; g < 20; g++) for (let i = 0; i < 520; i++) rows.push(fileRow({ id: `b${String(g).padStart(2, "0")}-${String(i).padStart(3, "0")}`, path: `/b/${g}/${i}`,
    fullHash: `z${String(g).padStart(2, "0")}`, modifiedAtFile: 1_700_000_000_000 + i, storageTier: i === 7 ? "cold" : "hot" }));
  rows.push(fileRow({ id: "q1", path: "/q/1", fullHash: "", quickHash: "qq" }), fileRow({ id: "q2", path: "/q/2", fullHash: null, quickHash: "qq" }));
  for (let i = 0; i < rows.length; i += 100) await client.execute(upsertFileRowsStatements(rows.slice(i, i + 100)));
  const page = async (kind, after) => (await client.execute([store.duplicateGroupPage(kind, after)]))[0].rows;
  const first = await page("exact", "");
  const groups = rows => [...new Set(rows.map(r => r.h))];
  assert.equal(groups(first).length, 32);
  assert.deepEqual([first[0].keyed_groups, first[0].page_groups, first[0].generation], [32, 32, 0]);
  // A group is included while the rows before it stay under 8,000: 8 small groups (16 rows), then 16 large ones (16 + 15 x 512 = 7,696).
  const second = await page("exact", first.at(-1).h);
  assert.deepEqual([groups(second)[0], groups(second).length, second[0].keyed_groups, second[0].page_groups], ["h32", 24, 28, 24]);
  const big = await page("exact", "h39");
  assert.equal(groups(big).length, 16, "15 x 512 = 7,680 rows precede the 16th group");
  const z00 = big.filter(r => r.h === "z00");
  assert.equal(z00.length, 512, "at most 512 listed copies");
  assert.equal(z00[0].total, 520);
  assert.equal(z00[0].id, "b00-007", "the cold copy ranks first");
  assert.equal(z00[1].id, "b00-519", "then the newest");
  assert.ok(z00.every((r, i) => r.rank === i + 1));
  const likely = await page("likely", "");
  assert.deepEqual(likely.map(r => r.id).sort(), ["q1", "q2"], "an empty full hash groups by quick hash");
  assert.equal((await page("exact", "z99")).length, 0);
});
