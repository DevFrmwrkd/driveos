import { ConvexError, v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { markFilesMirrorDirty, refuseTursoWorkspace } from "./filesBackend";
import { isNonProdDeployment } from "./filesStoreConfig";

// Synthetic catalog rows for the dev-only Turso run (RUNBOOK.md, PR A). Every
// row lives under /driveos-synthetic/ and carries metadata.synthetic = true.
// Guarded twice: DRIVEOS_ENABLE_SYNTHETIC_SEED=1, and only on the dev deployment
// or a loopback backend (any other or unknown deployment counts as production).

const ROOT = "/driveos-synthetic";
const CONFLICT_PATH = `${ROOT}/conflict/pair.mov`;

function assertDevSeedAllowed() {
  if (process.env.DRIVEOS_ENABLE_SYNTHETIC_SEED !== "1") throw new ConvexError("Synthetic seeding is disabled on this deployment.");
  if (!isNonProdDeployment()) throw new ConvexError("Synthetic seeding never runs on production (only on the dev deployment or a loopback backend).");
}

const isSynthetic = (doc: any) => typeof doc.path === "string" && doc.path.startsWith(`${ROOT}/`) && doc.metadata?.synthetic === true;

async function tenantDrive(ctx: any, tenantId: string, driveId: string) {
  const id = ctx.db.normalizeId("drives", driveId);
  const drive = id ? await ctx.db.get(id) : null;
  if (!drive || drive.tenantId !== tenantId) throw new ConvexError("Unknown workspace drive.");
  return drive;
}

export const seed = internalMutation({
  args: { tenantId: v.string(), driveId: v.string() },
  handler: async (ctx, args) => {
    assertDevSeedAllowed();
    await refuseTursoWorkspace(ctx, args.tenantId, "filesStoreDevSeed");
    const drive = await tenantDrive(ctx, args.tenantId, args.driveId);
    const now = Date.now();
    const base = (path: string, i: number, patch: Record<string, unknown> = {}) => ({
      tenantId: args.tenantId, driveId: String(drive._id), machineId: drive.machineId, source: "local", path,
      name: path.split("/").pop()!, extension: "mov", sizeBytes: 2_000_000 + i * 1000,
      createdAtFile: 1_733_000_000_000 + i, modifiedAtFile: 1_733_000_000_000 + i, lastSeenAt: now,
      quickHash: `synthetic-q-${i}`, classification: "RAW", riskLevel: "red", storageTier: "hot",
      isGenerated: false, isRaw: true, isFinal: false, isProjectFile: false, observationRevision: 1,
      metadata: { synthetic: true, seed: i }, ...patch,
    });
    const ids: Record<string, string[]> = { deleted: [], legacy: [], fractional: [], metadata: [], conflict: [], cloud: [] };
    for (let i = 0; i < 3; i++)
      ids.deleted.push(String(await ctx.db.insert("files", base(`${ROOT}/deleted/${i}.mov`, 100 + i, { deletedAt: now - 1000 * i, observationRevision: 2 }))));
    // Legacy rows (no tenantId) live on their own synthetic drive: a scanned
    // drive with rows of another owner is refused by drives.register.
    const legacyDrive = await ctx.db.insert("drives", {
      tenantId: args.tenantId, label: "driveos-synthetic-legacy", volumeId: `synthetic:${ROOT}/legacy-drive`, machineId: drive.machineId,
      ownerId: drive.ownerId, capacityBytes: 0, freeBytes: 0, usedBytes: 0, mountPath: `${ROOT}/legacy-drive`, tier: "hot", status: "offline",
      lastSeenAt: now, firstSeenAt: now, notes: "synthetic",
    });
    for (let i = 0; i < 2; i++) {
      const { tenantId: _omit, ...legacy } = base(`${ROOT}/legacy-drive/${i}.mov`, 200 + i, { driveId: String(legacyDrive) });
      ids.legacy.push(String(await ctx.db.insert("files", legacy as any)));
    }
    for (let i = 0; i < 2; i++)
      ids.fractional.push(String(await ctx.db.insert("files", base(`${ROOT}/fractional/${i}.mov`, 300 + i,
        { createdAtFile: 1_733_000_000_000.123 + i, modifiedAtFile: 1_733_912_345_678.9012 + i }))));
    ids.metadata.push(String(await ctx.db.insert("files", base(`${ROOT}/metadata/clip.mov`, 400,
      { metadata: { synthetic: true, camera: { body: "A7S III", lens: [24, 70] }, tags: ["b-roll", "day 2"], rating: 4.5 } }))));
    // Two Convex rows for one (drive, path): verify must fail until resolved.
    for (let i = 0; i < 2; i++) ids.conflict.push(String(await ctx.db.insert("files", base(CONFLICT_PATH, 500 + i))));
    const connectionId = await ctx.db.insert("cloudConnections", {
      tenantId: args.tenantId, provider: "google_drive", accountEmail: "synthetic-cloud@driveos.test", status: "demo",
      quotaBytesTotal: 1e12, quotaBytesUsed: 1e9, lastSyncAt: now, createdAt: now,
    });
    for (let i = 0; i < 3; i++) ids.cloud.push(String(await ctx.db.insert("cloudFiles", {
      tenantId: args.tenantId, provider: "google_drive", providerFileId: `synthetic-${now}-${i}`, cloudConnectionId: String(connectionId),
      name: `cloud-${i}.mp4`, path: `${ROOT}/cloud/cloud-${i}.mp4`, parentId: "synthetic-root", sizeBytes: 5_000_000 + i,
      mimeType: "video/mp4", modifiedTime: 1_733_000_000_000.25 + i, trashed: i === 2, classification: "EXPORT_FINAL",
      metadata: { synthetic: true },
    })));
    return { counts: Object.fromEntries(Object.entries(ids).map(([key, list]) => [key, list.length])), conflictIds: ids.conflict, legacyIds: ids.legacy };
  },
});

// Deletes the newer row of the deliberate (drive, path) pair.
export const resolveConflict = internalMutation({
  args: { tenantId: v.string(), driveId: v.string() },
  handler: async (ctx, args) => {
    assertDevSeedAllowed();
    await refuseTursoWorkspace(ctx, args.tenantId, "filesStoreDevSeed");
    const drive = await tenantDrive(ctx, args.tenantId, args.driveId);
    const pair = (await ctx.db.query("files").withIndex("by_drive_path", q => q.eq("driveId", String(drive._id)).eq("path", CONFLICT_PATH)).collect())
      .filter(isSynthetic).sort((a, b) => a._creationTime - b._creationTime);
    if (pair.length < 2) return { deleted: 0, remaining: pair.length };
    for (const row of pair.slice(1)) await ctx.db.delete(row._id);
    await markFilesMirrorDirty(ctx, args.tenantId, "dev_seed");
    return { deleted: pair.length - 1, remaining: 1, keptId: String(pair[0]._id) };
  },
});

// Removes synthetic rows (paged; call until done is true).
export const clear = internalMutation({
  args: { tenantId: v.string() },
  handler: async (ctx, args) => {
    assertDevSeedAllowed();
    await refuseTursoWorkspace(ctx, args.tenantId, "filesStoreDevSeed");
    let deleted = 0;
    for (const tenantId of [args.tenantId, undefined]) {
      const rows = (await ctx.db.query("files").withIndex("by_tenant_active", q => q.eq("tenantId", tenantId)).take(4000)).filter(isSynthetic);
      for (const row of rows.slice(0, 500 - deleted)) {
        if (tenantId === undefined) {
          const drive = row.driveId ? await ctx.db.get(ctx.db.normalizeId("drives", row.driveId)!) : null;
          if (drive?.tenantId !== args.tenantId) continue;
        }
        await ctx.db.delete(row._id); deleted++;
      }
    }
    const cloud = (await ctx.db.query("cloudFiles").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).take(1000)).filter(isSynthetic);
    for (const row of cloud) { await ctx.db.delete(row._id); deleted++; }
    const connections = (await ctx.db.query("cloudConnections").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).collect())
      .filter(row => row.accountEmail === "synthetic-cloud@driveos.test");
    for (const row of connections) await ctx.db.delete(row._id);
    const done = deleted < 500;
    if (done) {
      const drives = (await ctx.db.query("drives").withIndex("by_tenant", q => q.eq("tenantId", args.tenantId)).collect())
        .filter(row => row.notes === "synthetic" && row.mountPath === `${ROOT}/legacy-drive`);
      for (const row of drives) await ctx.db.delete(row._id);
    }
    if (deleted) await markFilesMirrorDirty(ctx, args.tenantId, "dev_seed");
    return { deleted, done };
  },
});
