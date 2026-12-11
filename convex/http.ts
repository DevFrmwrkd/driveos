import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { auth } from "./auth";
import { hashToken } from "./agentAuth";
import { scopedAgentArgs } from "./agentArgs";
import { MAX_CATALOG_RECEIPTS } from "./catalogObservations";
import { filesMirrorProtocol, filesMirrorStatus, filesStoreCredentials } from "./filesStoreHttp";
import { tursoCatalogReceipts, tursoReportMissingFiles, tursoUploadBatch } from "./catalogWrites";
import { tursoSnapshot } from "./fileCatalog";

const http = httpRouter();

// Convex Auth endpoints (/.well-known/openid-configuration, token exchange, etc.)
auth.addHttpRoutes(http);

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Validate the agent's per-machine Bearer token. Returns the machine on success
// or null if the header is missing/invalid (caller responds 401).
async function authenticateAgent(ctx: any, request: Request) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const tokenHash = await hashToken(match[1].trim());
  return await ctx.runQuery(internal.agentAuth.verifyMachineToken, { tokenHash });
}

function clientIp(request: Request) {
  const fwd = request.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return request.headers.get("cf-connecting-ip") || "unknown";
}

function post(path: string, handler: (ctx: any, body: any, machine: any, request: Request) => Promise<unknown | Response>) {
  http.route({
    path: `/api/${path}`,
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      // Reject unauthenticated agent calls. Previously the token was accepted but
      // never verified — every /api/* route now requires a valid machine token.
      const machine = await authenticateAgent(ctx, request);

      // Rate limit (defense-in-depth + avoid spamming Convex). Authenticated
      // traffic is keyed per machine with generous headroom; unauthenticated
      // calls are keyed per IP and throttled harder to slow token guessing.
      const rl = await ctx.runMutation(internal.rateLimits.checkAgentRateLimit, {
        authenticated: Boolean(machine),
        key: machine ? machine.machineId : clientIp(request),
      });
      if (!rl.ok) {
        return new Response(
          JSON.stringify({ error: "Rate limited. Slow down and retry shortly." }),
          { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(Math.ceil((rl.retryAfter || 1000) / 1000)) } }
        );
      }

      if (!machine) {
        return json({ error: "Unauthorized: missing or invalid agent token. Run `driveos-agent connect`." }, 401);
      }
      // Fail closed: a machine that isn't linked to a workspace must never write.
      // (Post-migration every machine carries a tenantId; an empty one would
      // otherwise fall into the un-scoped legacy pool.)
      if (!machine.tenantId) {
        return json({ error: "This device isn't linked to a workspace. Reconnect it with `driveos-agent connect`." }, 401);
      }
      try {
        const body = await request.json();
        const result = await handler(ctx, body, machine, request);
        // Route handlers use Response for non-200 outcomes such as the upload
        // circuit breaker. Wrapping a Response in json() turns it into "{}"
        // with status 200 and silently defeats the safety limit.
        return result instanceof Response ? result : json(result);
      } catch (err: any) {
        return json({ error: err.message || "Unknown DriveOS agent API error" }, 500);
      }
    }),
  });
}

// Every agent write/read is stamped/scoped with the authenticated machine's
// tenantId, so a token for one workspace can never touch another's data.
// Server-only arguments (Turso file snapshots, the mirror protocol) are
// dropped from the body; routes add them from their own reads and headers.
const scoped = (body: any, machine: any) => scopedAgentArgs(body, machine);

// Read-only identity for a local desktop handoff. Ignore caller-supplied IDs:
// the bearer token is the only authority for this machine and workspace.
post("agentIdentity", async (_ctx, _body, machine) => ({
  success: true, machineId: machine.machineId, tenantId: machine.tenantId, name: machine.name,
}));

post("registerMachine", async (ctx, body, machine) => {
  const machineId = await ctx.runMutation(internal.drives.registerMachine, { ...scoped(body, machine), machineId: machine.machineId });
  return { success: true, machineId };
});

post("registerDrive", async (ctx, body, machine, request) => {
  // A capability header keeps new agents compatible with older backends whose
  // strict mutation validators reject unknown body arguments. Accept the body
  // flag as well for explicit clients already using this protocol.
  const headerProtocol = request.headers.get("X-DriveOS-Catalog-Root-Protocol");
  const bodyProtocol = body.catalogRootProtocol;
  if ((headerProtocol !== null && headerProtocol !== "1") || (bodyProtocol !== undefined && bodyProtocol !== 1))
    return json({ error: "Unsupported or conflicting catalog root protocol. Update the DriveOS agent." }, 400);
  const catalogRootProtocol = headerProtocol === "1" || bodyProtocol === 1 ? 1 : undefined;
  const result = await ctx.runMutation(internal.drives.register, { ...scoped(body, machine), machineId: machine.machineId,
    ...(catalogRootProtocol === 1 ? { catalogRootProtocol } : {}) });
  return {
    success: true,
    driveId: result.driveId,
    isNew: result.isNew,
    hasCatalog: result.hasCatalog,
    mountPath: result.mountPath,
  };
});

post("resolveDrive", async (ctx, body, machine) => {
  const result = await ctx.runQuery(internal.drives.resolveDrive, { ...scoped(body, machine), machineId: machine.machineId });
  return { success: true, ...result };
});

post("removeDrive", async (ctx, body, machine) => {
  const result = await ctx.runMutation(internal.drives.removeByVolumeId, { ...scoped(body, machine), machineId: machine.machineId });
  return { success: true, ...result };
});

post("startScan", async (ctx, body, machine) => {
  const sessionId = await ctx.runMutation(internal.scans.start, { ...scoped(body, machine), machineId: machine.machineId });
  return { success: true, sessionId };
});

post("completeScan", async (ctx, body, machine) => {
  await ctx.runMutation(internal.scans.complete, scoped(body, machine));
  return { success: true };
});

post("requestScanAnalysis", async (ctx, body, machine) => {
  if (typeof body?.sessionId !== "string" || !body.sessionId)
    return json({ error: "A completed scan session is required for analysis." }, 400);
  const result = await ctx.runMutation(internal.scans.requestScanAnalysis, {
    sessionId: body.sessionId, tenantId: machine.tenantId, machineId: machine.machineId,
  });
  return { success: true, ...result };
});

post("uploadBatch", async (ctx, body, machine, request) => {
  if (!Array.isArray(body?.files) || body.files.length < 1 || body.files.length > 100) {
    return json({ error: "uploadBatch requires between 1 and 100 files." }, 400);
  }
  // Agents that write accepted rows to Turso send this capability header;
  // older backends ignore it and older agents never send it.
  const mirror = filesMirrorProtocol(request);
  if (mirror.error) return mirror.error;

  // Hard daily budget per tenant, consumed per file. A 429 here tells the
  // agent to abort the scan pass — the general per-call limit above can't
  // catch well-paced agents that re-upload an entire catalog. Tenant scope
  // prevents several machines from multiplying the ceiling.
  const fileCount = body.files.length;
  const budget = await ctx.runMutation(internal.rateLimits.checkUploadBudget, {
    tenantId: machine.tenantId,
    count: fileCount,
  });
  if (!budget.ok) {
    return new Response(
      JSON.stringify({
        error: "Daily file sync budget exhausted for this workspace. The scan will resume on a later cycle.",
        code: "UPLOAD_BUDGET_EXCEEDED",
      }),
      { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(Math.ceil((budget.retryAfter || 60_000) / 1000)) } }
    );
  }
  const result = await ctx.runMutation(internal.files.uploadBatch, { ...scoped(body, machine), machineId: machine.machineId,
    ...(mirror.protocol ? { filesMirrorProtocol: mirror.protocol } : {}) });
  // A workspace on Turso: the arguments passed validation above; write there.
  if (result?.redirect === "turso") return await tursoUploadBatch(ctx, { scanSessionId: body.scanSessionId, machineId: machine.machineId,
    driveId: body.driveId, tenantId: machine.tenantId, catalogReceiptProtocol: body.catalogReceiptProtocol, files: body.files });
  return result;
});

post("getCatalogReceipts", async (ctx, body, machine) => {
  if (!Array.isArray(body?.files) || body.files.length < 1 || body.files.length > MAX_CATALOG_RECEIPTS)
    return json({ error: "getCatalogReceipts requires between 1 and 100 files." }, 400);
  const result = await ctx.runQuery(internal.files.getCatalogReceipts, { ...scoped(body, machine), machineId: machine.machineId });
  if (result?.redirect === "turso") return await tursoCatalogReceipts(ctx, { scanSessionId: body.scanSessionId, machineId: machine.machineId,
    driveId: body.driveId, tenantId: machine.tenantId, files: body.files });
  return result;
});

post("reportMissingFiles", async (ctx, body, machine, request) => {
  if (!Array.isArray(body?.files) || body.files.length < 1 || body.files.length > MAX_CATALOG_RECEIPTS)
    return json({ error: "reportMissingFiles requires between 1 and 100 files." }, 400);
  const mirror = filesMirrorProtocol(request);
  if (mirror.error) return mirror.error;
  const result = await ctx.runMutation(internal.files.reportMissingFiles, { ...scoped(body, machine), machineId: machine.machineId,
    ...(mirror.protocol ? { filesMirrorProtocol: mirror.protocol } : {}) });
  if (result?.redirect === "turso") return await tursoReportMissingFiles(ctx, { scanSessionId: body.scanSessionId, machineId: machine.machineId,
    driveId: body.driveId, tenantId: machine.tenantId, files: body.files });
  return result;
});

// Short-lived credentials for this machine's own workspace database (Turso).
// Returns mode "convex" unless FILES_BACKEND is dual and the database is ready.
post("filesStoreCredentials", (ctx, _body, machine, request) => filesStoreCredentials(ctx, machine, request));

// The agent could not write accepted rows to Turso; mark the workspace for reconcile.
post("filesMirrorStatus", (ctx, body, machine) => filesMirrorStatus(ctx, body, machine));

post("createManifest", async (ctx, body, machine) => {
  const manifestId = await ctx.runMutation(internal.archive.createManifest, scoped(body, machine));
  return { success: true, manifestId };
});

// A workspace on Turso answers { needFiles } first (before writing anything);
// the route reads those rows from Turso and calls again with that copy.
post("pollPendingJobs", async (ctx, body, machine) => {
  const args = { ...scoped(body, machine), machineId: machine.machineId };
  const result = await ctx.runMutation(internal.cleanup.pollPendingJobs, args);
  if (result && !Array.isArray(result) && Array.isArray(result.needFiles))
    return await ctx.runMutation(internal.cleanup.pollPendingJobs, { ...args, fileSnapshot: await tursoSnapshot(ctx, machine.tenantId, result.needFiles) });
  return result;
});

post("getJob", async (ctx, body, machine) => {
  const args = { ...scoped(body, machine), machineId: machine.machineId };
  let job = await ctx.runQuery(internal.cleanup.getJob, args);
  if (job && Array.isArray(job.needFiles))
    job = await ctx.runQuery(internal.cleanup.getJob, { ...args, fileSnapshot: await tursoSnapshot(ctx, machine.tenantId, job.needFiles) });
  return { success: true, job };
});

post("updateJobStatus", async (ctx, body, machine) => {
  const args = { ...scoped(body, machine), machineId: machine.machineId };
  let result = await ctx.runMutation(internal.cleanup.updateJobStatus, args);
  if (result && Array.isArray(result.needFiles))
    result = await ctx.runMutation(internal.cleanup.updateJobStatus, { ...args, fileSnapshot: await tursoSnapshot(ctx, machine.tenantId, result.needFiles) });
  return { success: true, ...result };
});

post("getQuarantineItem", async (ctx, body, machine) => {
  const item = await ctx.runQuery(internal.cleanup.getQuarantineItem, { ...scoped(body, machine), machineId: machine.machineId });
  return { success: true, item };
});

post("requestRestore", async (ctx, body, machine) => {
  const result = await ctx.runMutation(internal.cleanup.requestRestoreAgent, { ...scoped(body, machine), machineId: machine.machineId });
  return { success: true, ...result };
});

post("markQuarantineRestored", async (ctx, body, machine) => {
  await ctx.runMutation(internal.cleanup.markQuarantineRestoredAgent, { ...scoped(body, machine), machineId: machine.machineId });
  return { success: true };
});

post("getProject", async (ctx, body, machine) => {
  const project = await ctx.runQuery(internal.projects.getForAgent, scoped(body, machine));
  return { success: true, project };
});

export default http;
