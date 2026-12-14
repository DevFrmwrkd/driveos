import assert from "node:assert/strict";
import test from "node:test";
import { setup, signIn, TURSO_MODE_ENV } from "./lib/turso-fixture.mjs";

// cloud.addConnection and cloud.uploadCloudFileBatch: viewers never write
// cloud data, and an upload batch naming a project that is not one of this
// workspace's live projects is refused whole, before any Convex row or Turso
// outbox entry is written. Checked in each files mode.
const MODES = ["convex", "dual", "turso"];
const WRITES = new Set(["insert", "patch", "delete"]);
const cloudFile = (n, patch = {}) => ({ providerFileId: `p${n}`, name: `c${n}.mov`, path: `/c${n}.mov`, parentId: "root", sizeBytes: n,
  mimeType: "video/mp4", modifiedTime: 1.5, classification: "RAW", ...patch });

async function workspace(t, mode) {
  const s = setup(mode === "convex" ? { env: { ...TURSO_MODE_ENV, FILES_BACKEND: "convex" } } : {});
  t.after(s.done);
  if (mode !== "convex") await s.prepare();
  if (mode === "turso") {
    assert.equal((await s.cutover()).ok, true);
    const state = s.store.rows("analysisState").find(row => row.tenantId === s.tenantId("alpha"));
    if (state) await s.store.db.patch(state._id, { scheduled: false, analysisFunctionId: undefined, resultBuildRunId: undefined });
  }
  s.scheduled.length = 0;
  const project = slug => s.store.add("projects", { tenantId: s.tenantId(slug), name: `${slug} show`, client: "c", slug: `${slug}-show`, ownerId: "o",
    status: "active", tier: "hot", createdAt: 1, storageHealthScore: 100, totalBytes: 0 });
  const own = project("alpha"), foreign = project("beta"), gone = project("alpha");
  await s.store.db.delete(gone._id);
  const connection = s.store.add("cloudConnections", { tenantId: s.tenantId("alpha"), provider: "google_drive", accountEmail: "c@driveos.test",
    status: "connected", quotaBytesTotal: 1, quotaBytesUsed: 0, lastSyncAt: 0, createdAt: 1 });
  const cloud = s.m("cloud");
  const upload = files => cloud.uploadCloudFileBatch.handler(s.ctx, { connectionId: connection._id, files });
  const addConnection = accountEmail => cloud.addConnection.handler(s.ctx, { accountEmail, quotaBytesTotal: 10, quotaBytesUsed: 1, status: "connected" });
  const outbox = () => s.store.rows("catalogOutbox").filter(entry => entry.tenantId === s.tenantId("alpha"));
  const tursoCloud = () => s.turso.query(s.dbName("alpha"), "SELECT provider_file_id, project_id FROM cloud_files ORDER BY provider_file_id").map(r => ({ ...r }));
  const registry = () => s.registry("alpha");
  /** Runs `call`, which must reject with `pattern`, and checks it wrote and queued nothing. */
  async function refusedWithoutWrites(call, pattern, label) {
    const from = s.store.log.length, scheduled = s.scheduled.length, mirror = JSON.stringify(registry() ?? null);
    await assert.rejects(call(), pattern, label);
    assert.deepEqual(s.store.log.slice(from).filter(([op]) => WRITES.has(op)), [], `${label}: no Convex row is written`);
    assert.equal(s.scheduled.length, scheduled, `${label}: nothing is scheduled`);
    assert.equal(JSON.stringify(registry() ?? null), mirror, `${label}: the mirror is not marked dirty`);
  }
  return { s, own, foreign, gone, connection, upload, addConnection, outbox, tursoCloud, refusedWithoutWrites };
}

for (const mode of MODES) {
  test(`${mode} mode: a viewer cannot add a connection or upload cloud files`, async t => {
    const w = await workspace(t, mode);
    signIn(w.s, "alpha", "viewer");
    await w.refusedWithoutWrites(() => w.addConnection("viewer@driveos.test"), /requires one of: admin, producer, editor, assistant_editor/, "addConnection");
    await w.refusedWithoutWrites(() => w.upload([cloudFile(1)]), /requires one of: admin, producer, editor, assistant_editor/, "uploadCloudFileBatch");
    await w.refusedWithoutWrites(() => w.upload([cloudFile(2, { projectId: w.own._id })]), /requires one of/, "uploadCloudFileBatch with a project");
    assert.equal(w.s.store.rows("cloudConnections").length, 1);
    assert.equal(w.s.store.rows("cloudFiles").length, 0);
    assert.equal(w.outbox().length, 0);
  });

  test(`${mode} mode: a batch naming a foreign, malformed or deleted project writes no rows and queues nothing`, async t => {
    const w = await workspace(t, mode);
    signIn(w.s, "alpha", "editor");
    const bad = {
      "another workspace's project": w.foreign._id,
      "a malformed id": "not-a-project-id",
      "an id from another table": w.connection._id,
      "a deleted project": w.gone._id,
    };
    for (const [label, projectId] of Object.entries(bad)) {
      // The bad project is last, so every earlier file would have been written if the check ran per file.
      await w.refusedWithoutWrites(() => w.upload([cloudFile(1), cloudFile(2, { projectId: w.own._id }), cloudFile(3, { projectId })]),
        /Unknown catalog project/, label);
    }
    assert.equal(w.s.store.rows("cloudFiles").length, 0, "no Convex cloud rows");
    assert.equal(w.outbox().length, 0, "no Turso outbox entry");
    assert.equal(w.s.store.rows("auditLogs").filter(entry => entry.action === "cloud_sync").length, 0, "no sync is audited");
    assert.equal(w.s.store.rows("cloudConnections")[0].lastSyncAt, 0, "the connection's sync time is unchanged");
    if (mode === "turso") {
      await w.s.drain({ only: ["catalogOutbox.drain"] });
      assert.deepEqual(w.tursoCloud(), [], "Turso has no cloud rows");
    }
  });

  test(`${mode} mode: an editor adds a connection and uploads files with the workspace's own project`, async t => {
    const w = await workspace(t, mode);
    signIn(w.s, "alpha", "editor");
    const connId = await w.addConnection("new@driveos.test");
    assert.ok(w.s.store.rows("cloudConnections").some(row => row._id === connId && row.tenantId === w.s.tenantId("alpha")));
    assert.ok(w.s.store.rows("auditLogs").some(entry => entry.action === "cloud_connect" && entry.entityId === connId));

    assert.deepEqual(await w.upload([cloudFile(1), cloudFile(2, { projectId: w.own._id })]), { success: true });
    assert.ok(w.s.store.rows("auditLogs").some(entry => entry.action === "cloud_sync"));
    if (mode === "turso") {
      assert.equal(w.s.store.rows("cloudFiles").length, 0, "a Turso workspace writes no Convex cloud rows");
      assert.equal(w.outbox().length, 1);
      await w.s.drain({ only: ["catalogOutbox.drain"] });
      assert.deepEqual(w.tursoCloud(), [{ provider_file_id: "p1", project_id: null }, { provider_file_id: "p2", project_id: w.own._id }]);
    } else {
      const rows = w.s.store.rows("cloudFiles").map(row => [row.providerFileId, row.projectId ?? null, row.tenantId]);
      assert.deepEqual(rows, [["p1", null, w.s.tenantId("alpha")], ["p2", w.own._id, w.s.tenantId("alpha")]]);
      assert.equal(w.outbox().length, 0);
      if (mode === "dual") assert.equal(typeof w.s.registry("alpha").mirrorDirtySince, "number", "dual mode marks the mirror dirty");
    }
  });
}
