import { v, ConvexError } from "convex/values";
import { internalQuery, mutation } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { requireRole } from "./access";
import { rateLimiter } from "./rateLimits";
import { quarantineMachine } from "./jobUtils";
import { scheduleTenantCredentialRotation } from "./filesStore";

const MACHINE_MANAGERS = ["admin", "producer", "editor", "assistant_editor"];

// Per-machine agent tokens, scoped to the issuing member's tenant.
//
// Flow:
//  1. A signed-in team member calls `issueMachineToken` from the dashboard for a
//     machine. We generate a random token, store ONLY its SHA-256 hash on the
//     machine row (stamped with the member's tenantId), and return plaintext once.
//  2. The editor runs `driveos-agent connect --token <token>`; the agent saves it.
//  3. Every agent HTTP call sends `Authorization: Bearer <token>`. The HTTP layer
//     hashes it and calls `verifyMachineToken` — the returned tenantId is then
//     used to stamp every row the agent writes, isolating it to that workspace.

// SHA-256 hex. Available in the Convex runtime via Web Crypto (globalThis.crypto).
export async function hashToken(token: string): Promise<string> {
  const data = new TextEncoder().encode(token);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Generate a URL-safe random token (32 bytes).
function generateToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Dashboard-only: mint (or rotate) a token for a machine. Viewers cannot grant agent write access.
export const issueMachineToken = mutation({
  args: {
    machineName: v.string(),
    ownerId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const member = await requireRole(ctx, ["admin", "producer", "editor", "assistant_editor"]);
    await rateLimiter.limit(ctx, "issueToken", { key: member.email, throws: true });

    const token = generateToken();
    const tokenHash = await hashToken(token);
    const timestamp = Date.now();

    // Match an existing machine of the same name WITHIN this tenant only.
    const tenantMachines = await ctx.db
      .query("machines")
      .withIndex("by_tenant", (q) => q.eq("tenantId", member.tenantId))
      .collect();
    const existing = tenantMachines.find((m) => m.name === args.machineName);

    let machineId;
    if (existing) {
      await ctx.db.patch(existing._id, { authTokenHash: tokenHash, lastSeenAt: timestamp });
      machineId = existing._id;
    } else {
      machineId = await ctx.db.insert("machines", {
        tenantId: member.tenantId,
        name: args.machineName,
        ownerId: args.ownerId || member.email || "local-system",
        agentVersion: "pending",
        platform: "pending",
        lastSeenAt: timestamp,
        status: "offline",
        authTokenHash: tokenHash,
        createdAt: timestamp,
      });
    }

    await ctx.db.insert("auditLogs", {
      tenantId: member.tenantId,
      actorId: member.email,
      machineId,
      action: "machine_token_issued",
      entityType: "machine",
      entityId: machineId,
      message: `Issued an agent token for machine "${args.machineName}".`,
      createdAt: timestamp,
    });

    // Returned once; only the hash is persisted.
    return { token, machineId, machineName: args.machineName };
  },
});

// Used by the HTTP layer (internal-only): returns the machine + its tenantId if
// the hash matches. Internal so it can't be used as a public token/tenant oracle.
export const verifyMachineToken = internalQuery({
  args: { tokenHash: v.string() },
  handler: async (ctx, args) => {
    if (!args.tokenHash) return null;
    const machine = await ctx.db
      .query("machines")
      .withIndex("by_tokenHash", (q) => q.eq("authTokenHash", args.tokenHash))
      .first();
    return machine
      ? { machineId: machine._id, name: machine.name, tenantId: machine.tenantId || "" }
      : null;
  },
});

// Dashboard-only: revoke a machine's token (only within the caller's tenant).
export const revokeMachineToken = mutation({
  args: { machineId: v.string() },
  handler: async (ctx, args) => {
    const member = await requireRole(ctx, ["admin", "producer", "editor", "assistant_editor"]);
    const id = ctx.db.normalizeId("machines", args.machineId);
    if (!id) throw new ConvexError("Unknown machine.");
    const machine = await ctx.db.get(id);
    if (!machine || machine.tenantId !== member.tenantId) {
      throw new ConvexError("Unknown machine.");
    }
    await ctx.db.patch(id, { authTokenHash: undefined, status: "offline" });
    await scheduleTenantCredentialRotation(ctx, member.tenantId);
    return { success: true };
  },
});

// Jobs that have not reached completed, failed or cancelled.
const OPEN_JOB_STATUSES = ["draft", "pending_approval", "approved", "queued", "running"];
// Only these actions carry no quarantine, recommendation, cluster or file
// state, so removing their machine may close them server-side. Every other
// open job (quarantine, purge, restore, ...) blocks removal instead.
const CANCEL_ON_REMOVE = new Set(["scan", "generate_manifest", "create_folder_structure"]);
const ACTIVE_QUARANTINE = new Set(["quarantined", "pending_restore", "pending_purge"]);
export const MACHINE_REMOVED_JOB_ERROR = "Cancelled because its machine was removed from DriveOS.";

export type MachineRemovalBlockers = { drives: number; jobs: number; quarantined: number };

// Tracked drives on this machine, including legacy unassigned drives whose
// catalog was written by it.
async function machineDriveCount(ctx: any, tenantId: string, machineId: string) {
  const linked = await ctx.db.query("drives").withIndex("by_tenant_machine_volume_identity", (q: any) =>
    q.eq("tenantId", tenantId).eq("machineId", machineId)).collect();
  const unassigned = await ctx.db.query("drives").withIndex("by_tenant_machine_volume_identity", (q: any) =>
    q.eq("tenantId", tenantId).eq("machineId", undefined)).collect();
  let legacy = 0;
  for (const drive of unassigned) {
    const owned = await ctx.db.query("files").withIndex("by_drive_catalog_owner", (q: any) =>
      q.eq("driveId", String(drive._id)).eq("tenantId", tenantId).eq("machineId", machineId)).first();
    if (owned) legacy++;
  }
  return linked.length + legacy;
}

// Dashboard-only: delete a machine and, with its row, its token hash. Refuses
// while drives, file operations or quarantined files still depend on the
// machine, and reports what is left so the user can clear it first.
export const removeMachine = mutation({
  args: { machineId: v.string() },
  handler: async (ctx, args): Promise<
    | { removed: false; blockers: MachineRemovalBlockers }
    | { removed: true; machineName: string; cancelledJobs: number; unlinkedProjects: number }
  > => {
    const member = await requireRole(ctx, MACHINE_MANAGERS);
    const tenantId = member.tenantId;
    // The same message for malformed, missing and foreign ids, so the
    // mutation cannot be used to probe other tenants' machines.
    const id = ctx.db.normalizeId("machines", args.machineId);
    if (!id) throw new ConvexError("Unknown machine.");
    const machine = await ctx.db.get(id);
    if (!machine || machine.tenantId !== tenantId) throw new ConvexError("Unknown machine.");
    const machineId = String(id);

    const drives = await machineDriveCount(ctx, tenantId, machineId);

    const cancellable: Doc<"cleanupJobs">[] = [];
    let jobs = 0;
    for (const status of OPEN_JOB_STATUSES) {
      const open = await ctx.db.query("cleanupJobs").withIndex("by_tenant_machine_status", (q) =>
        q.eq("tenantId", tenantId).eq("machineId", machineId).eq("status", status)).collect();
      for (const job of open) {
        if (CANCEL_ON_REMOVE.has(job.action)) cancellable.push(job);
        else jobs++;
      }
    }

    // The same tenant-wide read as cleanup.listQuarantine. Legacy items
    // without a machineId resolve through their file; an item that resolves
    // to no machine (quarantineMachine's ConvexError) cannot belong to this
    // one. Any other error aborts the removal instead of being read as "not
    // this machine".
    const items = await ctx.db.query("quarantineItems").withIndex("by_tenant", (q) => q.eq("tenantId", tenantId)).collect();
    let quarantined = 0;
    for (const item of items) {
      if (!ACTIVE_QUARANTINE.has(item.status)) continue;
      let owner: string | null = null;
      try {
        owner = String(await quarantineMachine(ctx, item, tenantId));
      } catch (error) {
        if (!(error instanceof ConvexError)) throw error;
      }
      if (owner === machineId) quarantined++;
    }

    if (drives > 0 || jobs > 0 || quarantined > 0) {
      return { removed: false, blockers: { drives, jobs, quarantined } };
    }

    const now = Date.now();
    for (const job of cancellable) {
      await ctx.db.patch(job._id, {
        status: "cancelled",
        pollBlocked: undefined,
        pollBlockedReason: undefined,
        updatedAt: now,
        result: { ...(job.result ?? {}), error: MACHINE_REMOVED_JOB_ERROR },
      });
    }

    // Projects created on this machine are kept; they lose only the link.
    const projects = await ctx.db.query("projects").withIndex("by_tenant", (q) => q.eq("tenantId", tenantId)).collect();
    let unlinkedProjects = 0;
    for (const project of projects) {
      if (project.machineId !== machineId) continue;
      await ctx.db.patch(project._id, { machineId: undefined });
      unlinkedProjects++;
    }

    // Deleting the row removes authTokenHash, so verifyMachineToken returns
    // null and every agent request gets the same 401 as a revoked token.
    await ctx.db.delete(id);
    await scheduleTenantCredentialRotation(ctx, tenantId);

    await ctx.db.insert("auditLogs", {
      tenantId,
      actorId: member.email,
      machineId,
      action: "machine_removed",
      entityType: "machine",
      entityId: machineId,
      message: `Removed machine "${machine.name}".`,
      metadata: { cancelledJobs: cancellable.length, unlinkedProjects },
      createdAt: now,
    });

    return { removed: true, machineName: machine.name, cancelledJobs: cancellable.length, unlinkedProjects };
  },
});
