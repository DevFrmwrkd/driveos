import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

// Execute the real agentAuth/drives handlers against a small two-tenant
// database, and the real Settings components against stubbed hooks.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url), modules = new Map();
const ref = parts => new Proxy(() => {}, { get: (_target, key) => key === Symbol.toPrimitive ? () => parts.join(".") : ref([...parts, key]) });
function load(filename) {
  filename = path.resolve(filename);
  if (modules.has(filename)) return modules.get(filename);
  const exports = {}; modules.set(filename, exports);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const require = name => {
    if (name === "./_generated/server") return Object.fromEntries(["query", "mutation", "internalQuery", "internalMutation", "internalAction"].map(key => [key, value => value]));
    if (name === "./_generated/api") return { internal: ref([]) };
    // The real limiter needs the deployed component; token issue is not under test.
    if (name === "./rateLimits") return { rateLimiter: { limit: async () => ({ ok: true }) } };
    if (name.startsWith(".")) return load(path.resolve(path.dirname(filename), name + ".ts"));
    return nodeRequire(name);
  };
  new Function("require", "exports", code)(require, exports);
  return exports;
}
const agentAuth = load(path.join(root, "convex/agentAuth.ts"));
const drives = load(path.join(root, "convex/drives.ts"));
const { MACHINE_REMOVED_JOB_ERROR, hashToken } = agentAuth;

const OWN = "tenants:own", FOREIGN = "tenants:foreign";
const MANAGERS = ["admin", "producer", "editor", "assistant_editor"];

function fixture() {
  let serial = 0;
  const docs = new Map(), tables = new Map(), writes = [];
  function add(table, value) {
    const row = { ...structuredClone(value), _id: `${table}:${++serial}`, _creationTime: serial };
    docs.set(row._id, row); if (!tables.has(table)) tables.set(table, []); tables.get(table).push(row); return row;
  }
  const db = {
    normalizeId: (table, id) => typeof id === "string" && id.startsWith(table + ":") ? id : null,
    async get(id) { return structuredClone(docs.get(id) ?? null); },
    async insert(table, value) { writes.push(["insert", table]); return add(table, value)._id; },
    async patch(id, patch) {
      writes.push(["patch", id]);
      const row = docs.get(id); assert.ok(row, `patch of missing ${id}`);
      for (const [key, value] of Object.entries(patch)) if (value === undefined) delete row[key]; else row[key] = structuredClone(value);
    },
    async delete(id) {
      writes.push(["delete", id]);
      const row = docs.get(id); assert.ok(row, `delete of missing ${id}`);
      docs.delete(id); const table = id.split(":")[0]; tables.set(table, tables.get(table).filter(other => other._id !== id));
    },
    query(table) {
      const filters = [];
      // A missing field reads as undefined, matching Convex's eq(field, undefined).
      const selected = () => (tables.get(table) || []).filter(row => filters.every(fn => fn(row)));
      const chain = {
        withIndex(_index, build) { const q = { eq(key, value) { filters.push(row => row[key] === value); return q; } }; build(q); return chain; },
        order() { return chain; },
        async first() { return structuredClone(selected()[0] ?? null); },
        async take(count) { return structuredClone(selected().slice(0, count)); },
        async collect() { return structuredClone(selected()); },
      }; return chain;
    },
  };
  const users = {};
  for (const [tenantId, roles] of [[OWN, [...MANAGERS, "viewer"]], [FOREIGN, ["admin"]]]) {
    for (const role of roles) {
      const email = `${role}.${tenantId.split(":")[1]}@driveos.test`;
      const member = add("teamMembers", { tenantId, email, role, name: `Synthetic ${role}` });
      users[`${tenantId}/${role}`] = { user: add("users", { tenantId, email, teamMemberId: member._id }), email };
    }
  }
  let current = users[`${OWN}/admin`];
  const ctx = { db, auth: { getUserIdentity: async () => current ? { subject: current.user._id + "|local-test" } : null } };
  const as = (role, tenantId = OWN) => { current = role ? users[`${tenantId}/${role}`] : null; return current?.email; };
  async function issue(machineName, tenantId = OWN) {
    const previous = current; as("admin", tenantId);
    try { return await agentAuth.issueMachineToken.handler(ctx, { machineName }); } finally { current = previous; }
  }
  const remove = machineId => agentAuth.removeMachine.handler(ctx, { machineId });
  const verify = tokenHash => agentAuth.verifyMachineToken.handler(ctx, { tokenHash });
  const rows = table => structuredClone(tables.get(table) || []);
  const job = (machineId, action, status, patch = {}) => add("cleanupJobs", { tenantId: OWN, machineId, requestedBy: "admin.own@driveos.test",
    action, status, affectedFileIds: [], affectedBytes: 0, createdAt: 1, updatedAt: 1, ...patch });
  const quarantineItem = (machineId, status, patch = {}) => add("quarantineItems", { tenantId: OWN, ...(machineId ? { machineId } : {}),
    cleanupJobId: "cleanupJobs:old", originalPath: "/Volumes/Media/a.mov", quarantinePath: "/Volumes/Media/.driveos-quarantine/a.mov",
    fileId: "files:missing", sizeBytes: 10, movedAt: 1, rollbackUntil: 2, status, ...patch });
  return { ctx, docs, add, writes, as, issue, remove, verify, rows, job, quarantineItem };
}

async function twoMachines(f) {
  const target = await f.issue("Editing-Bay-1"), other = await f.issue("Editing-Bay-2");
  f.writes.length = 0;
  return { target, other, hash: f.docs.get(target.machineId).authTokenHash };
}
const unknownMachine = err => err?.data === "Unknown machine.";
function assertIntact(f, machineId, hash, auditCount) {
  assert.equal(f.docs.get(machineId)?.authTokenHash, hash);
  assert.equal(f.rows("auditLogs").length, auditCount);
  assert.equal(f.rows("auditLogs").some(row => row.action === "machine_removed"), false);
}

test("viewers and signed-out callers cannot remove a machine", async () => {
  const f = fixture(), { target, hash } = await twoMachines(f), audits = f.rows("auditLogs").length;
  f.as("viewer");
  await assert.rejects(f.remove(target.machineId), err => /requires one of: admin, producer, editor, assistant_editor/.test(err.data));
  f.as(null);
  await assert.rejects(f.remove(target.machineId), err => /not linked to a DriveOS workspace/.test(err.data));
  assertIntact(f, target.machineId, hash, audits);
  assert.deepEqual(f.writes, []);
});

test("foreign, malformed and wrong-table ids all fail with the same Unknown machine error", async () => {
  const f = fixture(), { target, hash } = await twoMachines(f);
  const foreign = await f.issue("Editing-Bay-1", FOREIGN), foreignRow = structuredClone(f.docs.get(foreign.machineId));
  f.writes.length = 0;
  const audits = f.rows("auditLogs").length;
  for (const role of MANAGERS) {
    f.as(role);
    for (const id of [foreign.machineId, "not-an-id", "", "drives:1", "machines:999"]) await assert.rejects(f.remove(id), unknownMachine, `${role} ${id}`);
  }
  // A foreign admin cannot remove this tenant's machine either.
  f.as("admin", FOREIGN);
  await assert.rejects(f.remove(target.machineId), unknownMachine);
  assert.deepEqual(f.docs.get(foreign.machineId), foreignRow);
  assertIntact(f, target.machineId, hash, audits);
  assert.deepEqual(f.writes, []);
});

test("each manager role may remove an unblocked machine in its own tenant", async () => {
  for (const role of MANAGERS) {
    const f = fixture(), { target, other } = await twoMachines(f), email = f.as(role);
    const result = await f.remove(target.machineId);
    assert.deepEqual(result, { removed: true, machineName: "Editing-Bay-1", cancelledJobs: 0, unlinkedProjects: 0 });
    assert.equal(f.docs.has(target.machineId), false);
    assert.ok(f.docs.has(other.machineId));
    assert.equal(f.rows("auditLogs").at(-1).actorId, email);
  }
});

const blockerCases = [
  ["a drive linked to the machine", (f, m) => { f.add("drives", { tenantId: OWN, machineId: m, volumeId: "vol-1", identityVersion: 1, label: "Media", mountPath: "/Volumes/Media" }); }, { drives: 1, jobs: 0, quarantined: 0 }],
  ["a legacy unassigned drive cataloged by the machine", (f, m) => {
    const drive = f.add("drives", { tenantId: OWN, volumeId: "vol-legacy", label: "Legacy", mountPath: "/Volumes/Legacy" });
    f.add("files", { tenantId: OWN, driveId: drive._id, machineId: m, path: "/Volumes/Legacy/a.mov" });
  }, { drives: 1, jobs: 0, quarantined: 0 }],
  ["quarantine jobs in every open status", (f, m) => {
    for (const status of ["draft", "pending_approval", "approved", "queued", "running"]) f.job(m, "quarantine", status);
  }, { drives: 0, jobs: 5, quarantined: 0 }],
  ["open purge and restore jobs", (f, m) => { f.job(m, "purge", "approved"); f.job(m, "restore", "running", { claimToken: "claim-restore" }); }, { drives: 0, jobs: 2, quarantined: 0 }],
  ["active quarantine items, including a legacy item resolved through its file", (f, m) => {
    for (const status of ["quarantined", "pending_restore", "pending_purge"]) f.quarantineItem(m, status);
    const file = f.add("files", { tenantId: OWN, machineId: m, path: "/Volumes/Media/b.mov" });
    f.quarantineItem(undefined, "quarantined", { fileId: file._id });
  }, { drives: 0, jobs: 0, quarantined: 4 }],
];

for (const [name, setup, blockers] of blockerCases) {
  test(`removal is refused without writes when blocked by ${name}`, async () => {
    const f = fixture(), { target, hash } = await twoMachines(f);
    setup(f, target.machineId);
    const scan = f.job(target.machineId, "scan", "approved", { result: { driveId: "drives:any" } });
    f.writes.length = 0;
    const audits = f.rows("auditLogs").length, before = new Map([...f.docs].map(([id, row]) => [id, structuredClone(row)]));
    assert.deepEqual(await f.remove(target.machineId), { removed: false, blockers });
    assert.deepEqual(f.writes, []);
    assertIntact(f, target.machineId, hash, audits);
    assert.equal(f.docs.get(scan._id).status, "approved");
    assert.deepEqual(new Map(f.docs), before);
  });
}

test("terminal jobs, settled quarantine items and other machines' or tenants' records never block", async () => {
  const f = fixture(), { target, other } = await twoMachines(f), m = target.machineId;
  for (const status of ["completed", "failed", "cancelled"]) f.job(m, "quarantine", status);
  for (const status of ["restored", "permanently_deleted"]) f.quarantineItem(m, status);
  f.quarantineItem(other.machineId, "quarantined");
  f.job(other.machineId, "purge", "approved");
  f.add("drives", { tenantId: OWN, machineId: other.machineId, volumeId: "vol-2", identityVersion: 1, label: "Other", mountPath: "/Volumes/Other" });
  const otherLegacy = f.add("drives", { tenantId: OWN, volumeId: "vol-legacy", label: "Legacy", mountPath: "/Volumes/Legacy" });
  f.add("files", { tenantId: OWN, driveId: otherLegacy._id, machineId: other.machineId, path: "/Volumes/Legacy/a.mov" });
  f.add("drives", { tenantId: FOREIGN, machineId: m, volumeId: "vol-3", identityVersion: 1, label: "Foreign", mountPath: "/Volumes/Foreign" });
  // Legacy items whose file, or whose file's machine, is gone resolve to no machine.
  f.quarantineItem(undefined, "quarantined", { fileId: "files:gone" });
  const orphan = f.add("files", { tenantId: OWN, machineId: "machines:gone", path: "/Volumes/Media/c.mov" });
  f.quarantineItem(undefined, "quarantined", { fileId: orphan._id });
  const result = await f.remove(m);
  assert.equal(result.removed, true, JSON.stringify(result));
});

test("an unexpected error while resolving a quarantine item aborts the removal without writes", async t => {
  const f = fixture(), { target, hash } = await twoMachines(f), m = target.machineId;
  const scan = f.job(m, "scan", "approved");
  const file = f.add("files", { tenantId: OWN, machineId: m, path: "/Volumes/Media/d.mov" });
  f.quarantineItem(undefined, "quarantined", { fileId: file._id });
  f.writes.length = 0;
  const audits = f.rows("auditLogs").length, before = new Map([...f.docs].map(([id, row]) => [id, structuredClone(row)]));
  // A platform failure (not quarantineMachine's ConvexError) while the
  // legacy item is resolved through its file.
  const failure = new Error("Too many reads in a single function execution");
  const get = f.ctx.db.get;
  t.mock.method(f.ctx.db, "get", async id => { if (id === file._id) throw failure; return get(id); });
  await assert.rejects(f.remove(m), err => err === failure);
  assert.ok(f.ctx.db.get.mock.calls.some(call => call.arguments[0] === file._id), "the quarantine lookup ran");
  assert.deepEqual(f.writes, []);
  assertIntact(f, m, hash, audits);
  assert.equal(f.docs.get(scan._id).status, "approved");
  assert.deepEqual(new Map(f.docs), before);
});

test("removal cancels only scan, manifest and folder-setup jobs, keeping their result keys", async () => {
  const f = fixture(), { target, other } = await twoMachines(f), m = target.machineId;
  const scan = f.job(m, "scan", "approved", { scanBatchId: "batch-1", scanBatchSize: 2, result: { driveId: "drives:a", rootPath: "/Volumes/A" } });
  const manifest = f.job(m, "generate_manifest", "running", { claimToken: "claim-manifest", leaseExpiresAt: 5, pollBlocked: true, pollBlockedReason: "legacy", result: { projectId: "projects:1" } });
  const folders = f.job(m, "create_folder_structure", "approved", { result: { projectId: "projects:2", rootPath: "/Volumes/A/Project" } });
  const draftScan = f.job(m, "scan", "draft");
  const elsewhere = f.job(other.machineId, "scan", "approved", { result: { driveId: "drives:b" } });
  const elsewhereBefore = structuredClone(f.docs.get(elsewhere._id));
  const result = await f.remove(m);
  assert.deepEqual(result, { removed: true, machineName: "Editing-Bay-1", cancelledJobs: 4, unlinkedProjects: 0 });
  for (const [job, original] of [[scan, scan.result], [manifest, manifest.result], [folders, folders.result], [draftScan, {}]]) {
    const row = f.docs.get(job._id);
    assert.equal(row.status, "cancelled");
    assert.deepEqual(row.result, { ...original, error: MACHINE_REMOVED_JOB_ERROR });
    assert.equal("pollBlocked" in row, false); assert.equal("pollBlockedReason" in row, false);
    assert.ok(row.updatedAt > 1);
  }
  assert.equal(f.docs.get(scan._id).scanBatchId, "batch-1");
  assert.deepEqual(f.docs.get(elsewhere._id), elsewhereBefore);
});

test("a blocked removal leaves cancellable jobs open", async () => {
  const f = fixture(), { target } = await twoMachines(f), m = target.machineId;
  const jobs = [f.job(m, "scan", "approved"), f.job(m, "generate_manifest", "running", { claimToken: "claim" }), f.job(m, "create_folder_structure", "approved")];
  f.add("drives", { tenantId: OWN, machineId: m, volumeId: "vol-1", identityVersion: 1, label: "Media", mountPath: "/Volumes/Media" });
  assert.equal((await f.remove(m)).removed, false);
  assert.deepEqual(jobs.map(job => f.docs.get(job._id).status), ["approved", "running", "approved"]);
});

test("a removed machine loses its token, cannot be re-registered, and leaves history intact", async t => {
  const f = fixture(), { target, other, hash } = await twoMachines(f), m = target.machineId, now = 1_800_000_000_000;
  const own = f.add("projects", { tenantId: OWN, name: "Spot", machineId: m, driveId: "drives:a", status: "active" });
  const kept = f.add("projects", { tenantId: OWN, name: "Promo", machineId: other.machineId, status: "active" });
  const foreignProject = f.add("projects", { tenantId: FOREIGN, name: "Foreign", machineId: m, status: "active" });
  f.add("scanSessions", { tenantId: OWN, machineId: m, rootPath: "/Volumes/Media", startedAt: 1, status: "completed" });
  f.add("analysisState", { tenantId: OWN, machineId: m, generation: 3 });
  f.job(m, "quarantine", "completed", { result: { moved: 2 } });
  f.quarantineItem(m, "restored");
  const history = ["scanSessions", "analysisState", "auditLogs", "quarantineItems", "cleanupJobs"].map(table => [table, f.rows(table)]);
  const machinesBefore = f.rows("machines").length;
  assert.equal((await f.verify(hash))?.machineId, m);

  t.mock.method(Date, "now", () => now);
  const email = f.as("editor");
  assert.deepEqual(await f.remove(m), { removed: true, machineName: "Editing-Bay-1", cancelledJobs: 0, unlinkedProjects: 1 });

  assert.equal(f.docs.has(m), false);
  assert.equal(await f.verify(hash), null);
  await assert.rejects(drives.registerMachine.handler(f.ctx, { machineId: m, tenantId: OWN, name: "Editing-Bay-1", ownerId: "agent", agentVersion: "1.2.4", platform: "darwin" }),
    err => err?.data === "Unknown authenticated machine.");
  assert.equal(f.rows("machines").length, machinesBefore - 1);

  assert.equal("machineId" in f.docs.get(own._id), false);
  assert.equal(f.docs.get(own._id).driveId, "drives:a");
  assert.equal(f.docs.get(kept._id).machineId, other.machineId);
  assert.equal(f.docs.get(foreignProject._id).machineId, m);

  for (const [table, before] of history) {
    const after = f.rows(table);
    assert.deepEqual(table === "auditLogs" ? after.slice(0, before.length) : after, before, table);
  }
  const audit = f.rows("auditLogs").at(-1);
  assert.deepEqual({ ...audit, _id: undefined, _creationTime: undefined }, {
    _id: undefined, _creationTime: undefined, tenantId: OWN, actorId: email, machineId: m, action: "machine_removed",
    entityType: "machine", entityId: m, message: 'Removed machine "Editing-Bay-1".',
    metadata: { cancelledJobs: 0, unlinkedProjects: 1 }, createdAt: now,
  });
  assert.equal(f.rows("auditLogs").length, history.find(([table]) => table === "auditLogs")[1].length + 1);
});

test("adding the same name again creates a clean machine with a fresh token", async () => {
  const f = fixture(), { target, hash } = await twoMachines(f), m = target.machineId;
  await f.ctx.db.patch(m, { location: "Studio B", agentVersion: "1.2.4", platform: "win32", status: "online" });
  assert.equal((await f.remove(m)).removed, true);

  const again = await f.issue("Editing-Bay-1");
  assert.notEqual(again.machineId, m);
  const row = f.docs.get(again.machineId);
  assert.equal(row.name, "Editing-Bay-1"); assert.equal(row.tenantId, OWN);
  assert.equal(row.agentVersion, "pending"); assert.equal(row.platform, "pending"); assert.equal(row.status, "offline");
  assert.equal("location" in row, false);
  assert.equal(row.authTokenHash, await hashToken(again.token));
  assert.notEqual(row.authTokenHash, hash);
  assert.equal((await f.verify(row.authTokenHash))?.machineId, again.machineId);
  assert.equal(await f.verify(hash), null);
  assert.equal(f.rows("machines").filter(machine => machine.name === "Editing-Bay-1" && machine.tenantId === OWN).length, 1);
});

// ---- Settings UI ----------------------------------------------------------

const webSource = path.join(root, "apps/web/src");
const settingsFile = path.join(webSource, "screens/screens-settings.tsx");
const createElement = (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } });
function declaration(name, file = settingsFile) {
  const text = fs.readFileSync(file, "utf8");
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const node = ast.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  assert.ok(node, `Missing actual component ${name}`);
  return node.getText(ast);
}
function component(name, dependencies, file = settingsFile) {
  const javascript = ts.transpileModule(declaration(name, file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
  const context = vm.createContext({ exports: {}, h: createElement, ...dependencies });
  vm.runInContext(javascript, context, { filename: file });
  return context.exports[name] || context[name];
}
// Values built inside the vm context carry its prototypes; compare their data.
const plain = value => JSON.parse(JSON.stringify(value));
function* nodes(tree) {
  if (!tree || typeof tree !== "object") return;
  if (Array.isArray(tree)) { for (const child of tree) yield* nodes(child); return; }
  yield tree; yield* nodes(tree.props?.children);
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  return tree && typeof tree === "object" ? text(tree.props?.children) : "";
}

const api = new Proxy({}, { get: (_target, module) => new Proxy({}, { get: (_inner, fn) => `${String(module)}.${String(fn)}` }) });
const machines = [{ _id: "machines:1", name: "Editing-Bay-1", status: "offline", authTokenHash: "a".repeat(64) }, { _id: "machines:2", name: "Ingest-Mac", status: "online" }];

function settingsHarness({ role = "admin", removeMachine = async () => ({ removed: true, machineName: "Editing-Bay-1" }) } = {}) {
  const slots = [], calls = [], toasts = [];
  let index = 0;
  const React = {
    useState(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
    },
  };
  const mutations = {
    "agentAuth.removeMachine": async args => { calls.push(args); return removeMachine(args); },
    "agentAuth.issueMachineToken": async () => assert.fail("must not issue a token"),
    "agentAuth.revokeMachineToken": async () => assert.fail("must not revoke a token"),
  };
  const AgentSettings = component("AgentSettings", {
    React, api, process: { env: {} }, Icon: "Icon", StatusBadge: "StatusBadge", Panel: "Panel", TokenModal: "TokenModal", RemoveMachineModal: "RemoveMachineModal",
    useQuery: reference => ({ "tenants.currentContext": { member: { role } }, "drives.listMachines": machines })[reference],
    useMutation: reference => mutations[reference] ?? (async () => assert.fail(`unexpected mutation ${reference}`)),
  });
  const render = () => { index = 0; return AgentSettings({ toast: (...args) => toasts.push(args) }); };
  const removeButtons = tree => [...nodes(tree)].filter(node => node.type === "button" && node.props.title === "Remove machine");
  const modal = tree => [...nodes(tree)].find(node => node.type === "RemoveMachineModal");
  return { render, removeButtons, modal, calls, toasts };
}

test("Settings shows Remove machine only to managers, and clicking it opens a confirm dialog without removing", () => {
  assert.doesNotMatch(declaration("AgentSettings"), /window\.confirm/);
  const viewer = settingsHarness({ role: "viewer" });
  assert.equal(viewer.removeButtons(viewer.render()).length, 0);
  for (const role of MANAGERS) {
    const s = settingsHarness({ role }), tree = s.render(), buttons = s.removeButtons(tree);
    assert.equal(buttons.length, machines.length, role);
    assert.deepEqual(buttons.map(button => button.props["aria-label"]), ["Remove Editing-Bay-1", "Remove Ingest-Mac"]);
    assert.equal(s.modal(tree), undefined);
    buttons[1].props.onClick();
    const dialog = s.modal(s.render());
    assert.equal(dialog.props.machine, machines[1]);
    assert.equal(dialog.props.blockers, undefined);
    assert.equal(dialog.props.busy, false);
    assert.deepEqual(s.calls, []);
  }
});

test("the remove dialog explains the consequences and confirms once", () => {
  const RemoveMachineModal = component("RemoveMachineModal", { Modal: "Modal" });
  let confirmed = 0, closed = 0;
  const props = { machine: machines[0], onConfirm: () => confirmed++, onClose: () => closed++ };
  const dialog = RemoveMachineModal({ ...props, busy: false });
  assert.equal(dialog.type, "Modal");
  assert.equal(dialog.props.title, "Remove Editing-Bay-1?");
  assert.equal(dialog.props.iconKind, "risk");
  assert.match(dialog.props.subtitle, /can't be undone/);
  const body = text(dialog);
  assert.match(body, /deletes this machine and its connect token/);
  assert.match(body, /agent is still running, it is disconnected/);
  assert.match(body, /Files on the machine's disks are not touched/);
  assert.match(body, /Scan history, job history and the audit log are kept/);
  const [cancel, remove] = dialog.props.footer;
  assert.equal(text(cancel), "Cancel"); assert.match(remove.props.className, /danger/);
  assert.equal(text(remove), "Remove machine"); assert.equal(remove.props.disabled, false);
  remove.props.onClick(); cancel.props.onClick();
  assert.equal(confirmed, 1); assert.equal(closed, 1);

  const busy = RemoveMachineModal({ ...props, busy: true }).props.footer;
  assert.equal(busy[1].props.disabled, true); assert.equal(text(busy[1]), "Removing…");
  assert.equal(busy[0].props.disabled, true);
});

test("the blocked dialog lists only remaining blockers with correct plurals and the clearing order", () => {
  const RemoveMachineModal = component("RemoveMachineModal", { Modal: "Modal" });
  const blocked = blockers => RemoveMachineModal({ machine: machines[0], blockers, busy: false, onConfirm() { assert.fail("blocked view cannot confirm"); }, onClose() {} });
  const one = blocked({ drives: 1, jobs: 0, quarantined: 3 }), oneText = text(one);
  assert.equal(one.props.title, "Can't remove Editing-Bay-1 yet");
  assert.equal(one.props.iconKind, "warn");
  assert.match(oneText, /1 tracked drive\. Stop tracking it in Settings → Tracked Drives\./);
  assert.match(oneText, /3 quarantined files\. Restore or permanently delete them on the Quarantine page while the agent is connected\./);
  assert.doesNotMatch(oneText, /unfinished file operation/);
  assert.match(oneText, /revoke this machine's token/);
  assert.deepEqual(plain(one.props.footer.map(text)), ["Close"]);

  const many = text(blocked({ drives: 2, jobs: 1, quarantined: 1 }));
  assert.match(many, /2 tracked drives\. Stop tracking them in Settings → Tracked Drives\./);
  assert.match(many, /1 unfinished file operation\. Keep the agent connected until it finishes\./);
  assert.match(many, /1 quarantined file\. Restore or permanently delete it on the Quarantine page while the agent is connected\./);
  const jobsOnly = text(blocked({ drives: 0, jobs: 4, quarantined: 0 }));
  assert.match(jobsOnly, /4 unfinished file operations\. Keep the agent connected until they finish\./);
  assert.doesNotMatch(jobsOnly, /tracked drive|quarantined file\b|quarantined files\./);
});

test("confirming switches to the blocked view, removes on success, and handles an older server", async () => {
  const blockers = { drives: 1, jobs: 2, quarantined: 0 };
  const blocked = settingsHarness({ removeMachine: async () => ({ removed: false, blockers }) });
  blocked.removeButtons(blocked.render())[0].props.onClick();
  await blocked.modal(blocked.render()).props.onConfirm();
  const dialog = blocked.modal(blocked.render());
  assert.deepEqual(plain(blocked.calls), [{ machineId: "machines:1" }]);
  assert.equal(dialog.props.machine, machines[0]);
  assert.deepEqual(dialog.props.blockers, blockers);
  assert.equal(dialog.props.busy, false);
  assert.deepEqual(blocked.toasts, []);

  let finish;
  const removed = settingsHarness({ removeMachine: () => new Promise(resolve => { finish = resolve; }) });
  removed.removeButtons(removed.render())[0].props.onClick();
  const pending = removed.modal(removed.render()).props.onConfirm();
  const busyDialog = removed.modal(removed.render());
  assert.equal(busyDialog.props.busy, true);
  await busyDialog.props.onConfirm(); busyDialog.props.onClose();
  assert.equal(removed.calls.length, 1, "a second confirm while busy must not call the mutation");
  assert.ok(removed.modal(removed.render()), "the dialog stays open while removal is running");
  finish({ removed: true, machineName: "Editing-Bay-1" }); await pending;
  assert.equal(removed.modal(removed.render()), undefined);
  assert.deepEqual(removed.toasts, [["Removed Editing-Bay-1", "trash", "ok"]]);

  const older = settingsHarness({ removeMachine: async () => { throw new Error("[CONVEX M(agentAuth:removeMachine)] Server Error\nCould not find public function for 'agentAuth:removeMachine'. Did you forget to run `npx convex dev`?"); } });
  older.removeButtons(older.render())[0].props.onClick();
  await older.modal(older.render()).props.onConfirm();
  assert.equal(older.modal(older.render()), undefined);
  assert.deepEqual(older.toasts, [["Removing machines isn't available on this workspace's server yet.", "alert", "risk"]]);

  const failed = settingsHarness({ removeMachine: async () => { throw Object.assign(new Error("Server Error"), { data: "Unknown machine." }); } });
  failed.removeButtons(failed.render())[0].props.onClick();
  await failed.modal(failed.render()).props.onConfirm();
  assert.equal(failed.modal(failed.render()), undefined);
  assert.deepEqual(failed.toasts, [["Unknown machine.", "alert", "risk"]]);
});

test("dashboard activity shows machine removals with the trash icon", () => {
  const audit = [{ kind: "machine_removed", action: 'Removed machine "Editing-Bay-1".', who: "admin.own@driveos.test", time: "now" },
    { kind: "unmapped_event", action: "Something else", who: "System", time: "now" }];
  const ActivityRail = component("ActivityRail", { DB: { audit }, Icon: "Icon", cardShell: (_title, _icon, _color, _badge, body) => body },
    path.join(webSource, "screens/screens-dashboard.tsx"));
  const icons = [...nodes(ActivityRail({ go() {} }))].filter(node => node.type === "Icon").map(node => node.props.name);
  assert.deepEqual(icons, ["trash", "activity"]);
});
