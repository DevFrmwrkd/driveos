import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { requireMember } from "./access";
import { activityFailureForEvent, isJobFailureEvent } from "./activityFailure";
import { activityMessage } from "./activityMessage";

const MAX_LEGACY_FAILURE_LOOKUPS = 8;

export const list = query({
  args: {},
  handler: async (ctx) => {
    const { tenantId } = await requireMember(ctx);
    const result = await ctx.db
      .query("auditLogs")
      .withIndex("by_tenant_createdAt", (q) => q.eq("tenantId", tenantId))
      .order("desc")
      .paginate({ numItems: 100, cursor: null, maximumRowsRead: 100, maximumBytesRead: 1_048_576 });
    // Legacy job documents can approach 1 MiB. Keep these point reads inside
    // the transaction budget instead of loading 100 arbitrary job results.
    const legacy = new Map<string, any>();
    const events = [];
    for (const event of result.page) {
      let failure = activityFailureForEvent(event);
      if (failure?.source === "unavailable" && isJobFailureEvent(event) && event.entityId && event.machineId) {
        const id = ctx.db.normalizeId("cleanupJobs", event.entityId);
        if (id && !legacy.has(id) && legacy.size < MAX_LEGACY_FAILURE_LOOKUPS) legacy.set(id, await ctx.db.get(id));
        const job = id ? legacy.get(id) : null;
        if (job?.tenantId === tenantId) failure = activityFailureForEvent(event, job);
      }
      const message = activityMessage(event);
      events.push({ ...event, message, ...(failure ? { failure } : {}) });
    }
    return events;
  },
});

// Fetch one older event's reason only when the user opens its details. This
// avoids expanding the feed's legacy read budget or returning a whole job.
export const failureDetails = query({
  args: { eventId: v.string() },
  handler: async (ctx, args) => {
    const { tenantId } = await requireMember(ctx);
    const id = ctx.db.normalizeId("auditLogs", args.eventId);
    const event = id ? await ctx.db.get(id) : null;
    if (!event || event.tenantId !== tenantId || !isJobFailureEvent(event)) return null;
    const known = activityFailureForEvent(event);
    if (known?.source === "snapshot") return known;
    const jobId = event.entityId ? ctx.db.normalizeId("cleanupJobs", event.entityId) : null;
    const job = jobId ? await ctx.db.get(jobId) : null;
    return activityFailureForEvent(event, job?.tenantId === tenantId ? job : undefined) ?? null;
  },
});

export const add = mutation({
  args: {
    actorId: v.optional(v.string()),
    machineId: v.optional(v.string()),
    action: v.string(),
    entityType: v.string(),
    entityId: v.optional(v.string()),
    message: v.string(),
    metadata: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    const { tenantId } = await requireMember(ctx);
    const timestamp = Date.now();
    const logId = await ctx.db.insert("auditLogs", {
      tenantId,
      actorId: args.actorId,
      machineId: args.machineId,
      action: args.action,
      entityType: args.entityType,
      entityId: args.entityId,
      message: args.message,
      metadata: args.metadata || {},
      createdAt: timestamp,
    });
    return logId;
  },
});
