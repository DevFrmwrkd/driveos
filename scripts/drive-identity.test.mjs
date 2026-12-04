import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url), modules = new Map();
const reference = parts => new Proxy(() => {}, { get: (_target, name) => name === Symbol.toPrimitive ? () => parts.join(".") : reference([...parts, name]) });
function load(filename) {
  filename = path.resolve(filename);
  if (modules.has(filename)) return modules.get(filename);
  const exports = {}; modules.set(filename, exports);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const require = name => {
    if (name.endsWith("/_generated/server")) return Object.fromEntries(["query", "mutation", "internalQuery", "internalMutation", "httpAction"].map(key => [key, value => value]));
    if (name.endsWith("/_generated/api")) return { internal: reference([]) };
    if (name === "convex/server") return { httpRouter: () => ({ routes: [], route(route) { this.routes.push(route); } }) };
    if (name === "./auth") return { auth: { addHttpRoutes() {} } };
    if (name === "./agentAuth") return { hashToken: async token => `synthetic-hash:${token}` };
    if (name.startsWith(".")) return load(path.resolve(path.dirname(filename), `${name}.ts`));
    return nodeRequire(name);
  };
  new Function("require", "exports", code)(require, exports);
  return exports;
}
const drives = load(path.join(repository, "convex/drives.ts"));
const files = load(path.join(repository, "convex/files.ts"));
const http = load(path.join(repository, "convex/http.ts")).default;
const { registeredCatalogRoot, windowsCatalogRoot } = load(path.join(repository, "packages/shared/src/index.ts"));

function fixture() {
  let sequence = 0;
  const tables = new Map(), documents = new Map(), scheduled = [], reads = [];
  const add = (table, data) => {
    const row = { ...structuredClone(data), _id: `${table}:${++sequence}`, _creationTime: sequence };
    if (!tables.has(table)) tables.set(table, []);
    tables.get(table).push(row); documents.set(row._id, row); return row;
  };
  // Convex orders absent optional fields before strings in an index.
  const compare = (a, b) => a === b ? 0 : a === undefined ? -1 : b === undefined ? 1 : a < b ? -1 : 1;
  const db = {
    normalizeId: (table, id) => typeof id === "string" && id.startsWith(`${table}:`) ? id : null,
    get: async id => structuredClone(documents.get(id) ?? null),
    insert: async (table, data) => add(table, data)._id,
    patch: async (id, patch) => {
      const row = documents.get(id); assert.ok(row);
      for (const [key, value] of Object.entries(patch)) if (value === undefined) delete row[key]; else row[key] = structuredClone(value);
    },
    delete: async id => {
      documents.delete(id);
      for (const [table, rows] of tables) tables.set(table, rows.filter(row => row._id !== id));
    },
    query(table) {
      const predicates = [];
      const selected = () => (tables.get(table) ?? []).filter(row => predicates.every(predicate => predicate(row)));
      const chain = {
        withIndex(index, configure) {
          reads.push({ table, index }); const q = {};
          for (const op of ["eq", "lt", "gt"]) q[op] = (field, expected) => {
            predicates.push(row => op === "eq" ? row[field] === expected : op === "lt" ? compare(row[field], expected) < 0 : compare(row[field], expected) > 0);
            return q;
          };
          configure(q); return chain;
        },
        async take(count) { return structuredClone(selected().slice(0, count)); },
        async first() { return (await chain.take(1))[0] ?? null; },
        async collect() { return chain.take(Infinity); },
      }; return chain;
    },
  };
  const tenantId = "tenants:own", machineA = add("machines", { tenantId, name: "Issued A", location: "Studio" })._id;
  const machineB = add("machines", { tenantId, name: "Issued B" })._id;
  const member = add("teamMembers", { tenantId, email: "synthetic@driveos.test", role: "admin" });
  const user = add("users", { tenantId, teamMemberId: member._id, email: member.email });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: `${user._id}|session` }) },
    scheduler: { runAfter: async (delay, ref, args) => { scheduled.push({ delay, ref: String(ref), args: structuredClone(args) }); return "scheduled:1"; } } };
  const meta = { path: "C:\\Studio\\preview.dat", name: "preview.dat", extension: "dat", sizeBytes: 2 * 1024 * 1024,
    createdAtFile: 1, modifiedAtFile: 20, quickHash: "synthetic-quick", fullHash: "a".repeat(64), classification: "CACHE", riskLevel: "green",
    isGenerated: true, isRaw: false, isFinal: false, isProjectFile: false };
  const registration = (machineId = machineA, extra = {}) => ({ tenantId, machineId, ownerId: "synthetic", label: "Studio", volumeId: "win32:C:\\Studio",
    mountPath: "C:\\Studio", capacityBytes: 1000, freeBytes: 900, usedBytes: 100, tier: "hot", ...extra });
  const legacy = (extra = {}) => add("drives", registration(machineA, extra));
  const catalog = (driveId, extra = {}) => add("files", { ...meta, tenantId, machineId: machineA, driveId, source: "local", ...extra });
  const register = (machineId, extra) => drives.register.handler(ctx, registration(machineId, extra));
  const upload = (machineId, driveId, modern = false) => {
    const session = modern ? add("scanSessions", { tenantId, machineId, driveId, rootPath: "C:\\Studio", status: "running" }) : null;
    return files.uploadBatch.handler(ctx, { tenantId, machineId, driveId, files: [meta],
      ...(modern ? { catalogReceiptProtocol: 1, scanSessionId: session._id } : {}) });
  };
  ctx.runQuery = async (ref, args) => {
    if (String(ref) === "drives.resolveDrive") return drives.resolveDrive.handler(ctx, args);
    if (String(ref) === "agentAuth.verifyMachineToken") {
      const machineId = args.tokenHash === "synthetic-hash:A" ? machineA : args.tokenHash === "synthetic-hash:B" ? machineB : null;
      return machineId ? { tenantId, machineId } : null;
    }
    throw new Error(`Unexpected test query ${String(ref)}`);
  };
  ctx.runMutation = async (ref, args) => {
    const name = String(ref);
    if (name.startsWith("rateLimits.")) return { ok: true };
    if (name === "drives.register") return drives.register.handler(ctx, args);
    if (name === "drives.registerMachine") return drives.registerMachine.handler(ctx, args);
    if (name === "drives.removeByVolumeId") return drives.removeByVolumeId.handler(ctx, args);
    if (name === "files.uploadBatch") return files.uploadBatch.handler(ctx, args);
    throw new Error(`Unexpected test mutation ${name}`);
  };
  const request = async (route, body, token = "A", headers = {}) => {
    const target = http.routes.find(item => item.path === `/api/${route}`); assert.ok(target);
    return target.handler(ctx, new Request(`https://synthetic.invalid/api/${route}`, { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) }));
  };
  return { ctx, db, tenantId, machineA, machineB, add, registration, legacy, catalog, register, upload, request, scheduled, reads,
    rows: table => tables.get(table) ?? [] };
}

test("identical paths on two machines retain separate drive IDs and accept old/new upload protocols", async () => {
  const f = fixture(), a = await f.register(f.machineA);
  await f.upload(f.machineA, a.driveId);
  const b = await f.register(f.machineB);
  const uploaded = await f.upload(f.machineB, b.driveId, true);
  assert.notEqual(a.driveId, b.driveId);
  assert.equal(uploaded.receipts[0].machineId, f.machineB);
  assert.equal(uploaded.receipts[0].driveId, b.driveId);
  assert.equal(f.rows("drives").find(row => row._id === a.driveId).machineId, f.machineA);
  assert.equal((await f.register(f.machineA)).driveId, a.driveId);
  assert.equal(f.rows("files").length, 2);
});

test("clean legacy catalogs preserve IDs and cache baselines, including provably owned unassigned drives", async () => {
  for (const machineId of ["assigned", undefined]) {
    const f = fixture(), old = f.legacy({ machineId: machineId ? f.machineA : undefined });
    const file = f.catalog(old._id), before = structuredClone(file);
    const result = await f.register(f.machineA);
    assert.deepEqual(result, { driveId: old._id, isNew: false, hasCatalog: true, mountPath: old.mountPath });
    assert.equal(old.identityVersion, 1); assert.equal(old.machineId, f.machineA);
    assert.deepEqual(f.rows("files")[0], before);
    assert.ok(f.reads.some(read => read.index === "by_drive_catalog_owner"));
    assert.ok(!f.reads.some(read => read.index === "by_drive_path"));
  }
});

test("empty legacy catalog preserves its drive ID but requests replay instead of trusting stale cache", async () => {
  const f = fixture(), old = f.legacy();
  assert.deepEqual(await f.register(f.machineA), { driveId: old._id, isNew: true, hasCatalog: false, mountPath: old.mountPath });
  await f.upload(f.machineA, old._id);
  assert.equal((await f.register(f.machineA)).isNew, false);
});

test("foreign and unassigned ownership beyond the first catalog row prevents legacy adoption", async () => {
  for (const ownership of [{ tenantId: "tenants:foreign" }, { machineId: "machines:foreign" }, { machineId: undefined }, { tenantId: undefined }]) {
    const f = fixture(), old = f.legacy();
    for (let i = 0; i < 210; i++) f.catalog(old._id, { path: `C:\\Studio\\own-${i}.dat` });
    f.catalog(old._id, { ...ownership, path: "C:\\Studio\\last.dat" });
    const before = structuredClone(old), allFiles = structuredClone(f.rows("files"));
    await assert.rejects(f.register(f.machineA), /Drive catalog ownership conflict/);
    assert.equal(f.rows("drives").length, 1);
    assert.deepEqual(old, before); assert.deepEqual(f.rows("files"), allFiles);
  }
});

test("a different machine never adopts a legacy drive, even when empty", async () => {
  const f = fixture(), old = f.legacy(), before = structuredClone(old);
  assert.notEqual((await f.register(f.machineB)).driveId, old._id);
  assert.deepEqual(old, before);
});

test("agent removal and its bounded purge affect only the calling machine's same-path drive", async () => {
  const f = fixture(), a = await f.register(f.machineA), b = await f.register(f.machineB);
  await f.upload(f.machineA, a.driveId); await f.upload(f.machineB, b.driveId, true);
  const response = await f.request("removeDrive", { ...f.registration(f.machineB), tenantId: "tenants:spoof" });
  assert.equal(response.status, 200); assert.equal((await response.json()).removed, true);
  assert.deepEqual(f.rows("drives").map(row => row._id), [b.driveId]);
  assert.equal(f.scheduled[0].args.machineId, f.machineA);
  await drives.purgeDriveFiles.handler(f.ctx, f.scheduled[0].args);
  assert.deepEqual(f.rows("files").map(row => row.driveId), [b.driveId]);
  assert.equal((await drives.removeByVolumeId.handler(f.ctx, f.registration(f.machineA))).removed, false);
});

test("ambiguous legacy removal refuses deletion, including an empty unassigned drive", async () => {
  for (const empty of [false, true]) {
    const f = fixture(), old = f.legacy({ machineId: empty ? undefined : f.machineA });
    if (!empty) { f.catalog(old._id); f.catalog(old._id, { machineId: f.machineB, path: "C:\\Studio\\other.dat" }); }
    const before = structuredClone(f.rows("files"));
    const result = await drives.removeByVolumeId.handler(f.ctx, f.registration(f.machineA));
    assert.deepEqual(result, { removed: false, reason: "legacy_catalog_ownership_conflict" });
    assert.equal(f.rows("drives")[0]._id, old._id); assert.deepEqual(f.rows("files"), before); assert.equal(f.scheduled.length, 0);
  }
});

test("canonical ownership corruption fails closed instead of producing another identity", async () => {
  const f = fixture(), registered = await f.register(f.machineA);
  f.catalog(registered.driveId, { machineId: f.machineB });
  await assert.rejects(f.register(f.machineA), /Drive catalog ownership conflict/);
  assert.equal(f.rows("drives").length, 1);
  assert.equal((await drives.removeByVolumeId.handler(f.ctx, f.registration(f.machineA))).removed, false);
});

test("HTTP registration binds machine identity to the token despite forged labels, IDs and tenants", async () => {
  const f = fixture();
  const machine = await f.request("registerMachine", { name: "Issued B", machineId: f.machineB, tenantId: "tenants:spoof", ownerId: "synthetic", agentVersion: "1.2.1", platform: "win32" });
  assert.equal(machine.status, 200); assert.equal((await machine.json()).machineId, f.machineA);
  assert.equal(f.rows("machines").length, 2); assert.equal(f.rows("machines")[0].name, "Issued A");
  const response = await f.request("registerDrive", f.registration(f.machineB, { tenantId: "tenants:spoof" }));
  assert.equal(response.status, 200);
  assert.equal(f.rows("drives")[0].machineId, f.machineA); assert.equal(f.rows("drives")[0].tenantId, f.tenantId);
  const unauthenticated = await f.request("registerDrive", f.registration(f.machineA), "unknown");
  assert.equal(unauthenticated.status, 401);
});

test("internal agent mutations reject absent, unknown and cross-tenant machine identities", async () => {
  const f = fixture(), foreign = f.add("machines", { tenantId: "tenants:foreign" });
  for (const machineId of [undefined, "machines:missing", foreign._id]) {
    await assert.rejects(f.register(machineId, { machineId }), /Unknown authenticated machine/);
    await assert.rejects(drives.removeByVolumeId.handler(f.ctx, f.registration(machineId, { machineId })), /Unknown authenticated machine/);
  }
  assert.equal(f.rows("drives").length, 0);
});

test("dashboard exact-ID removal purges all tenant-owned legacy rows while preserving foreign tenant rows", async () => {
  const f = fixture(), old = f.legacy();
  f.catalog(old._id); f.catalog(old._id, { machineId: f.machineB });
  f.catalog(old._id, { tenantId: "tenants:foreign", machineId: "machines:foreign" });
  assert.deepEqual(await drives.remove.handler(f.ctx, { driveId: old._id }), { removed: true });
  assert.equal(f.scheduled[0].args.machineId, undefined);
  await drives.purgeDriveFiles.handler(f.ctx, f.scheduled[0].args);
  assert.deepEqual(f.rows("files").map(row => row.tenantId), ["tenants:foreign"]);
});

test("new scoped purges reschedule with identical ownership and old scheduled purges remain executable", async () => {
  const f = fixture(), old = f.legacy();
  for (let i = 0; i < 501; i++) f.catalog(old._id);
  f.catalog(old._id, { machineId: f.machineB });
  const args = { driveId: old._id, tenantId: f.tenantId, machineId: f.machineA, deleted: 0 };
  await drives.purgeDriveFiles.handler(f.ctx, args);
  assert.equal(f.rows("files").length, 2); assert.deepEqual(f.scheduled[0].args, { ...args, deleted: 500 });
  await drives.purgeDriveFiles.handler(f.ctx, f.scheduled[0].args);
  assert.equal(f.rows("files")[0].machineId, f.machineB);
  await drives.purgeDriveFiles.handler(f.ctx, { driveId: old._id, deleted: 0 });
  assert.equal(f.rows("files").length, 0);
});

test("Windows root case and slash variants reuse the drive, catalog prefix and file receipt IDs on replay", async () => {
  const f = fixture(), originalRoot = "D:\\StuDio\\Project";
  const scan = async root => {
    const response = await f.request("registerDrive", f.registration(f.machineA, { volumeId: `win32:${root}`, mountPath: root }), "A",
      { "X-DriveOS-Catalog-Root-Protocol": "1" });
    assert.equal(response.status, 200);
    const registration = await response.json();
    const catalogRoot = registeredCatalogRoot(root, registration.mountPath, "win32");
    const filePath = path.win32.join(catalogRoot, "Preview.dat");
    const session = f.add("scanSessions", { tenantId: f.tenantId, machineId: f.machineA, driveId: registration.driveId, rootPath: catalogRoot, status: "running" });
    const result = await files.uploadBatch.handler(f.ctx, { tenantId: f.tenantId, machineId: f.machineA, driveId: registration.driveId,
      scanSessionId: session._id, catalogReceiptProtocol: 1, files: [{ path: filePath, name: "Preview.dat", extension: "dat", sizeBytes: 2 * 1024 * 1024,
        createdAtFile: 1, modifiedAtFile: 20, quickHash: "quick", fullHash: "a".repeat(64), classification: "CACHE", riskLevel: "green",
        isGenerated: true, isRaw: false, isFinal: false, isProjectFile: false }] });
    return { registration, receipt: result.receipts[0], result };
  };
  const initial = await scan(originalRoot), before = structuredClone(f.rows("files"));
  for (const root of ["d:/studio/project", "D:/STUDIO/PROJECT/", "d:\\studio\\.\\project", "D:\\STUDIO\\Unused\\..\\PROJECT"]) {
    const replay = await scan(root);
    assert.equal(replay.registration.driveId, initial.registration.driveId);
    assert.equal(replay.registration.mountPath, originalRoot);
    assert.equal(replay.registration.hasCatalog, true); assert.equal(replay.registration.isNew, false);
    assert.equal(replay.receipt.fileId, initial.receipt.fileId);
    assert.deepEqual(replay.receipt, initial.receipt);
    assert.deepEqual(f.rows("files"), before);
  }
  assert.equal(f.rows("drives").length, 1);
  assert.equal(f.rows("drives")[0].volumeId, `win32:${originalRoot}`);
  assert.ok(!f.reads.some(read => read.table === "files" && !["by_drive_catalog_owner", "by_drive_path"].includes(read.index)));
});

test("Windows legacy root aliases adopt clean IDs without changing their original mount or volume spelling", async () => {
  for (const assigned of [true, false]) {
    const f = fixture(), old = f.legacy({ machineId: assigned ? f.machineA : undefined });
    const file = f.catalog(old._id), before = structuredClone(file);
    const result = await f.register(f.machineA, { volumeId: "win32:c:/STUDIO/", mountPath: "c:/STUDIO/", catalogRootProtocol: 1 });
    assert.equal(result.driveId, old._id); assert.equal(result.mountPath, "C:\\Studio");
    assert.equal(old.volumeId, "win32:C:\\Studio"); assert.equal(old.mountPath, "C:\\Studio");
    assert.equal(result.isNew, false); assert.deepEqual(file, before);
  }
});

test("UNC root aliases match within a machine while distinct Windows roots and POSIX casing remain distinct", async () => {
  const f = fixture();
  const a = await f.register(f.machineA, { volumeId: "win32:\\\\Server\\Share\\Studio", mountPath: "\\\\Server\\Share\\Studio" });
  const alias = await f.register(f.machineA, { volumeId: "win32://server/share/STUDIO/", mountPath: "//server/share/STUDIO/", catalogRootProtocol: 1 });
  assert.equal(alias.driveId, a.driveId); assert.equal(alias.mountPath, "\\\\Server\\Share\\Studio");
  const otherShare = await f.register(f.machineA, { volumeId: "win32://server/Other/Studio", mountPath: "//server/Other/Studio" });
  assert.notEqual(otherShare.driveId, a.driveId);
  const upper = await f.register(f.machineA, { volumeId: "linux:/media/Studio", mountPath: "/media/Studio" });
  const lower = await f.register(f.machineA, { volumeId: "linux:/media/studio", mountPath: "/media/studio" });
  assert.notEqual(upper.driveId, lower.driveId);
  assert.equal(registeredCatalogRoot("/media/Studio", upper.mountPath, "linux"), "/media/Studio");
  assert.throws(() => registeredCatalogRoot("/media/studio", upper.mountPath, "linux"), /different catalog root/);
});

test("Windows root aliases retain token machine and tenant isolation", async () => {
  const f = fixture(), original = await f.register(f.machineA);
  const alias = { volumeId: "win32:c:/STUDIO", mountPath: "c:/STUDIO", catalogRootProtocol: 1 };
  const otherMachine = await f.register(f.machineB, alias);
  const foreignTenant = "tenants:other", foreignMachine = f.add("machines", { tenantId: foreignTenant });
  const otherTenant = await drives.register.handler(f.ctx, f.registration(foreignMachine._id, { ...alias, tenantId: foreignTenant }));
  assert.equal(new Set([original.driveId, otherMachine.driveId, otherTenant.driveId]).size, 3);
  assert.equal((await f.register(f.machineA, alias)).driveId, original.driveId);
});

test("ambiguous Windows aliases and candidate overflow fail before creating or updating identities", async () => {
  const f = fixture(), first = f.legacy(), second = f.legacy({ volumeId: "win32:c:/studio", mountPath: "c:/studio" });
  f.catalog(first._id); f.catalog(second._id);
  const before = structuredClone(f.rows("drives"));
  await assert.rejects(f.register(f.machineA), /Drive catalog ownership conflict/);
  assert.deepEqual(f.rows("drives"), before); assert.equal(f.rows("auditLogs").length, 0);
  const capped = fixture();
  for (let i = 0; i < 201; i++) capped.legacy({ volumeId: `win32:D:\\Other-${i}`, mountPath: `D:\\Other-${i}` });
  await assert.rejects(capped.register(capped.machineA), /Drive catalog ownership conflict/);
  assert.equal(capped.rows("drives").length, 201); assert.equal(capped.rows("auditLogs").length, 0);
  assert.ok(!capped.reads.some(read => read.table === "files"));
});

test("root matching cannot redirect a scan and refuses malformed Windows roots", async () => {
  const f = fixture();
  await assert.rejects(f.register(f.machineA, { mountPath: "C:\\Other" }), /Drive root identity does not match/);
  assert.throws(() => registeredCatalogRoot("C:\\Studio", "C:\\Other", "win32"), /different catalog root/);
  assert.throws(() => registeredCatalogRoot("C:\\Studio", null, "win32"), /invalid catalog root/);
  assert.equal(registeredCatalogRoot("C:\\Studio", undefined, "win32"), "C:\\Studio");
  assert.equal(windowsCatalogRoot("C:\\..\\Studio"), null);
  assert.equal(windowsCatalogRoot("C:Studio"), null);
  assert.equal(windowsCatalogRoot("\\\\?\\C:\\Studio"), null);
  assert.equal(f.rows("drives").length, 0);
});

test("verified agent drive removal resolves Windows aliases without affecting another machine", async () => {
  const f = fixture(), a = await f.register(f.machineA), b = await f.register(f.machineB);
  await f.upload(f.machineA, a.driveId); await f.upload(f.machineB, b.driveId, true);
  const alias = { volumeId: "win32:c:/STUDIO/", machineId: f.machineB, tenantId: "tenants:spoof" };
  const resolveResponse = await f.request("resolveDrive", alias);
  assert.equal(resolveResponse.status, 200);
  const resolved = await resolveResponse.json();
  assert.deepEqual(resolved.drive, { driveId: a.driveId, volumeId: "win32:C:\\Studio", mountPath: "C:\\Studio" });
  const result = await drives.removeByVolumeId.handler(f.ctx, { tenantId: f.tenantId, machineId: f.machineA,
    volumeId: resolved.drive.volumeId, expectedDriveId: resolved.drive.driveId });
  assert.deepEqual(result, { removed: true });
  assert.deepEqual(f.rows("drives").map(row => row._id), [b.driveId]);
  assert.equal(f.scheduled[0].args.driveId, a.driveId); assert.equal(f.scheduled[0].args.machineId, f.machineA);
});

test("unverified Windows aliases cannot remove another physical folder's catalog", async () => {
  const f = fixture(), a = await f.register(f.machineA);
  await f.upload(f.machineA, a.driveId);
  const before = { drives: structuredClone(f.rows("drives")), files: structuredClone(f.rows("files")), audit: structuredClone(f.rows("auditLogs")) };
  const alias = { volumeId: "win32:c:/STUDIO", machineId: f.machineA, tenantId: f.tenantId };
  assert.deepEqual(await drives.removeByVolumeId.handler(f.ctx, alias), { removed: false, reason: "catalog_root_verification_required" });
  // Supplying an ID alone is not proof that a differently spelled path is safe.
  assert.deepEqual(await drives.removeByVolumeId.handler(f.ctx, { ...alias, expectedDriveId: a.driveId }),
    { removed: false, reason: "catalog_root_verification_required" });
  const resolved = await drives.resolveDrive.handler(f.ctx, alias);
  assert.deepEqual(resolved, { drive: { driveId: a.driveId, volumeId: "win32:C:\\Studio", mountPath: "C:\\Studio" } });
  assert.deepEqual(f.rows("drives"), before.drives); assert.deepEqual(f.rows("files"), before.files);
  assert.deepEqual(f.rows("auditLogs"), before.audit); assert.equal(f.scheduled.length, 0);
  assert.equal((await drives.removeByVolumeId.handler(f.ctx, { ...alias, volumeId: resolved.drive.volumeId })).removed, true);
});

test("resolved removal cannot delete a replacement catalog or a foreign machine's drive", async () => {
  const f = fixture(), a = await f.register(f.machineA), b = await f.register(f.machineB);
  const resolved = await drives.resolveDrive.handler(f.ctx, { tenantId: f.tenantId, machineId: f.machineA, volumeId: "win32:C:\\Studio" });
  await f.db.delete(a.driveId);
  const replacement = await f.register(f.machineA);
  f.catalog(replacement.driveId);
  const before = structuredClone(f.rows("files"));
  for (const expectedDriveId of [resolved.drive.driveId, b.driveId]) {
    assert.deepEqual(await drives.removeByVolumeId.handler(f.ctx, { tenantId: f.tenantId, machineId: f.machineA,
      volumeId: resolved.drive.volumeId, expectedDriveId }), { removed: false, reason: "drive_identity_changed" });
  }
  assert.equal(f.rows("drives").length, 2); assert.deepEqual(f.rows("files"), before); assert.equal(f.scheduled.length, 0);
});

test("read-only drive resolution is token-scoped and preserves ambiguous catalogs", async () => {
  const f = fixture(), b = await f.register(f.machineB);
  const body = { volumeId: "win32:C:\\Studio", machineId: f.machineB, tenantId: "tenants:spoof" };
  const absent = await f.request("resolveDrive", body);
  assert.deepEqual(await absent.json(), { success: true, drive: null });
  const a = await f.register(f.machineA);
  f.catalog(a.driveId, { machineId: f.machineB });
  const conflict = await f.request("resolveDrive", body);
  assert.deepEqual(await conflict.json(), { success: true, drive: null, reason: "legacy_catalog_ownership_conflict" });
  const unauthenticated = await f.request("resolveDrive", body, "invalid");
  assert.equal(unauthenticated.status, 401);
  assert.equal(f.rows("drives").length, 2); assert.equal(f.rows("files").length, 1);
  assert.ok(f.rows("drives").some(drive => drive._id === b.driveId)); assert.equal(f.scheduled.length, 0);
});

test("agent identity ignores supplied IDs and reads only the authenticated machine without catalog writes", async () => {
  const f = fixture();
  const snapshots = () => Object.fromEntries(["machines", "drives", "files", "auditLogs", "cleanupJobs"].map(table => [table, structuredClone(f.rows(table))]));
  const before = snapshots(), calls = [];
  f.ctx.runQuery = async (reference, args) => {
    calls.push([String(reference), args]);
    assert.equal(String(reference), "agentAuth.verifyMachineToken");
    return args.tokenHash === "synthetic-hash:A" ? { tenantId: f.tenantId, machineId: f.machineA, name: "Verified machine" } : null;
  };
  f.ctx.runMutation = async (reference) => {
    assert.equal(String(reference), "rateLimits.checkAgentRateLimit", "Only the existing transport rate limiter may mutate");
    return { ok: true };
  };
  const response = await f.request("agentIdentity", { tenantId: "foreign", machineId: f.machineB, name: "Spoofed" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, tenantId: f.tenantId, machineId: f.machineA, name: "Verified machine" });
  assert.equal((await f.request("agentIdentity", {}, "invalid")).status, 401);
  assert.deepEqual(snapshots(), before);
  assert.equal(f.scheduled.length, 0);
  assert.equal(calls.length, 2);
});

test("agent identity rejects an unlinked workspace and respects the shared rate limit", async () => {
  const f = fixture();
  f.ctx.runQuery = async () => ({ machineId: f.machineA, tenantId: "", name: "Unlinked" });
  assert.equal((await f.request("agentIdentity", {})).status, 401);
  f.ctx.runMutation = async reference => {
    assert.equal(String(reference), "rateLimits.checkAgentRateLimit");
    return { ok: false, retryAfter: 2500 };
  };
  const response = await f.request("agentIdentity", {});
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "3");
  assert.equal(f.scheduled.length, 0);
});

test("published agents retain exact-root compatibility but cannot reuse a differently spelled catalog prefix", async () => {
  const f = fixture(), original = await f.register(f.machineA);
  await f.upload(f.machineA, original.driveId);
  assert.equal((await f.register(f.machineA)).driveId, original.driveId);
  const aliases = [
    { volumeId: "win32:c:/STUDIO/", mountPath: "c:/STUDIO/" },
    { volumeId: "win32:C:\\Studio", mountPath: "c:\\studio" },
  ];
  for (const alias of aliases) {
    const beforeDrives = structuredClone(f.rows("drives")), beforeFiles = structuredClone(f.rows("files"));
    const beforeAudit = structuredClone(f.rows("auditLogs"));
    const response = await f.request("registerDrive", f.registration(f.machineA, alias));
    assert.equal(response.status, 500); assert.match((await response.json()).error, /Update the DriveOS agent or use the drive's original root spelling/);
    assert.deepEqual(f.rows("drives"), beforeDrives);
    assert.deepEqual(f.rows("files"), beforeFiles); assert.deepEqual(f.rows("auditLogs"), beforeAudit);
    const updated = await f.request("registerDrive", f.registration(f.machineA, { ...alias, catalogRootProtocol: 1 }));
    assert.equal(updated.status, 200);
    const accepted = await updated.json();
    assert.equal(accepted.driveId, original.driveId); assert.equal(accepted.mountPath, original.mountPath);
  }
});

test("unsupported catalog root protocols are rejected without registration writes", async () => {
  const f = fixture();
  for (const catalogRootProtocol of [0, 2, -1, "1"]) {
    await assert.rejects(f.register(f.machineA, { catalogRootProtocol }), /Unsupported catalog root protocol/);
    assert.equal(f.rows("drives").length, 0); assert.equal(f.rows("auditLogs").length, 0);
  }
  assert.equal(drives.register.args.catalogRootProtocol.kind, "literal");
  assert.equal(drives.register.args.catalogRootProtocol.value, 1);
});

test("HTTP root capabilities accept header-only and compatible body flags and reject unsupported or conflicting declarations", async () => {
  const f = fixture(), original = await f.register(f.machineA);
  await f.upload(f.machineA, original.driveId);
  const alias = { volumeId: "win32:c:/STUDIO/", mountPath: "c:/STUDIO/" };
  for (const [headers, bodyFlag] of [
    [{ "X-DriveOS-Catalog-Root-Protocol": "1" }, undefined],
    [{}, 1],
    [{ "X-DriveOS-Catalog-Root-Protocol": "1" }, 1],
  ]) {
    const response = await f.request("registerDrive", f.registration(f.machineA, { ...alias, ...(bodyFlag === undefined ? {} : { catalogRootProtocol: bodyFlag }) }), "A", headers);
    assert.equal(response.status, 200);
    const accepted = await response.json();
    assert.equal(accepted.driveId, original.driveId); assert.equal(accepted.mountPath, original.mountPath);
  }
  for (const [headers, bodyFlag] of [
    [{ "X-DriveOS-Catalog-Root-Protocol": "2" }, undefined],
    [{ "X-DriveOS-Catalog-Root-Protocol": "1, 1" }, undefined],
    [{ "X-DriveOS-Catalog-Root-Protocol": "1" }, 2],
    [{ "X-DriveOS-Catalog-Root-Protocol": "2" }, 1],
    [{}, "1"],
  ]) {
    const beforeDrives = structuredClone(f.rows("drives")), beforeAudit = structuredClone(f.rows("auditLogs"));
    const response = await f.request("registerDrive", f.registration(f.machineA, { ...alias, ...(bodyFlag === undefined ? {} : { catalogRootProtocol: bodyFlag }) }), "A", headers);
    assert.equal(response.status, 400); assert.match((await response.json()).error, /Unsupported or conflicting catalog root protocol/);
    assert.deepEqual(f.rows("drives"), beforeDrives); assert.deepEqual(f.rows("auditLogs"), beforeAudit);
  }
});
