import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { authTables } from "@convex-dev/auth/server";

// DriveOS is multi-tenant: every signup creates an isolated `tenant`
// (organization). Each domain row carries a `tenantId` and the dashboard/agent
// only ever read or write rows for the caller's tenant. `tenantId` is optional
// at the schema level so pre-multitenant rows still validate; a one-time
// backfill (tenants.backfillExistingData) stamps them onto a default tenant.
export default defineSchema({
  // Convex Auth tables (users, authAccounts, authSessions, …). We override the
  // built-in `users` table below to link it to our team member + tenant.
  ...authTables,
  users: defineTable({
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    emailVerificationTime: v.optional(v.number()),
    phone: v.optional(v.string()),
    phoneVerificationTime: v.optional(v.number()),
    image: v.optional(v.string()),
    isAnonymous: v.optional(v.boolean()),
    teamMemberId: v.optional(v.string()),
    tenantId: v.optional(v.string()),
  }).index("email", ["email"]),

  // An organization / workspace. One is created per first-time signup.
  tenants: defineTable({
    name: v.string(),
    slug: v.string(),
    plan: v.optional(v.string()), // "free" | "pro" | ...
    ownerUserId: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_slug", ["slug"]),

  workspaceSettings: defineTable({
    tenantId: v.string(),
    retentionDays: v.number(),
    cleanupRules: v.object({
      rawKeep: v.boolean(), proxyDelete: v.boolean(), cacheDelete: v.boolean(),
      finalKeep: v.boolean(), licenseKeep: v.boolean(),
    }),
    updatedAt: v.number(),
  }).index("by_tenant", ["tenantId"]),

  teamMembers: defineTable({
    tenantId: v.optional(v.string()),
    name: v.string(),
    email: v.string(),
    role: v.string(), // "admin" | "producer" | "editor" | "assistant_editor" | "viewer"
    avatarUrl: v.optional(v.string()),
    location: v.optional(v.string()),
    usedTB: v.optional(v.number()),
    drives: v.optional(v.number()),
    invitationTokenHash: v.optional(v.string()),
    invitationExpiresAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_tenant", ["tenantId"])
    .index("by_email", ["email"]),

  machines: defineTable({
    tenantId: v.optional(v.string()),
    name: v.string(),
    ownerId: v.string(), // matches teamMember ID or "local-system"
    agentVersion: v.string(),
    platform: v.string(),
    location: v.optional(v.string()), // where this machine physically is; drives inherit it
    lastSeenAt: v.number(),
    status: v.string(), // "online" | "offline" | "unknown"
    authTokenHash: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_tenant", ["tenantId"])
    .index("by_tokenHash", ["authTokenHash"]),

  drives: defineTable({
    tenantId: v.optional(v.string()),
    label: v.string(),
    volumeId: v.string(),
    machineId: v.optional(v.string()),
    // Versioned identities are scoped to an authenticated machine. Legacy
    // rows are adopted only after an indexed catalog-ownership check.
    identityVersion: v.optional(v.number()),
    ownerId: v.string(), // matches teamMember ID
    capacityBytes: v.number(),
    freeBytes: v.number(),
    usedBytes: v.number(),
    filesystem: v.optional(v.string()),
    mountPath: v.string(),
    location: v.optional(v.string()),
    tier: v.string(), // "hot" | "warm" | "cloud" | "cold" | "unknown"
    status: v.string(), // "online" | "offline" | "uninit" | "cloud"
    lastSeenAt: v.number(),
    firstSeenAt: v.number(),
    notes: v.optional(v.string()),
    dupTB: v.optional(v.number()),
    cleanTB: v.optional(v.number()),
    scans: v.optional(v.number()),
    // PR C: set when this drive's file rows are known to be in Turso (the
    // purge gate, or the first Turso upload with receipts). Drive registration
    // then reports hasCatalog without old Convex rows. The reverse run clears it.
    tursoCatalogAt: v.optional(v.number()),
  })
    .index("by_owner", ["ownerId"])
    .index("by_tenant", ["tenantId"])
    .index("by_tenant_volume", ["tenantId", "volumeId"])
    .index("by_tenant_machine_volume_identity", ["tenantId", "machineId", "volumeId", "identityVersion"]),

  scanSessions: defineTable({
    tenantId: v.optional(v.string()),
    machineId: v.string(),
    driveId: v.optional(v.string()),
    rootPath: v.string(),
    startedAt: v.number(),
    completedAt: v.optional(v.number()),
    status: v.string(), // "running" | "completed" | "failed" | "partial"
    filesScanned: v.number(),
    bytesScanned: v.number(),
    errorsCount: v.number(),
    agentVersion: v.string(),
    // Receipt for an explicit scan-and-analyze request. Retried transport must
    // not arm another analyzer for the same successful scan.
    analysisRequested: v.optional(v.boolean()),
  }).index("by_tenant", ["tenantId"]),

  // One row per tenant: gates the expensive post-scan analysis (duplicate
  // detection + recommendations page the ENTIRE catalog). Automatic analysis
  // is kill-switched by default; if explicitly enabled, it only runs when
  // dirtyCount > 0 and at most once per tenant per day.
  analysisState: defineTable({
    tenantId: v.string(),
    catalogGeneration: v.optional(v.number()),
    analyzedGeneration: v.optional(v.number()),
    analysisRunId: v.optional(v.number()),
    analysisFunctionId: v.optional(v.id("_scheduled_functions")),
    analysisClaimed: v.optional(v.boolean()),
    // Durable bounded page chain. The token is single-use; the absolute
    // deadline is fixed once and cannot be renewed by retries or replay.
    analysisCheckpoint: v.optional(v.object({
      generation: v.number(), purpose: v.union(v.literal("duplicates"), v.literal("recommendations")),
      token: v.string(), deadline: v.number(), maxFiles: v.number(), automatic: v.boolean(),
      workspaceId: v.optional(v.string()), claimedDirtyCount: v.optional(v.number()),
      scanSessionId: v.optional(v.string()), machineId: v.optional(v.string()),
      // PR B: the SQL engine for workspaces on Turso (analysisSql.ts). runToken
      // is stable for the run (results carry "sql:<runToken>"); sqlGeneration
      // is the Turso catalog_state generation captured by the first page.
      engine: v.optional(v.literal("sql")), phase: v.optional(v.string()), cursor: v.optional(v.any()),
      sqlGeneration: v.optional(v.number()), runToken: v.optional(v.string()), published: v.optional(v.boolean()),
      rec: v.optional(v.any()),
    })),
    resultBuildRunId: v.optional(v.string()),
    // Generation whose duplicate groups are completely published (see
    // duplicateResultsAreCurrent). Cleared when a new group rewrite starts.
    duplicateResultGeneration: v.optional(v.number()),
    analysisMode: v.optional(v.union(v.literal("manual"), v.literal("scan"), v.literal("restore"), v.literal("automatic"))),
    analysisStatus: v.optional(v.union(v.literal("queued"), v.literal("running"), v.literal("completed"), v.literal("failed"), v.literal("stale"))),
    analysisError: v.optional(v.string()),
    analysisCompletedAt: v.optional(v.number()),
    // Latest successful catalog validation, including reuse after an unchanged
    // scan. Worker start/completion timestamps retain their original meaning.
    analysisValidatedAt: v.optional(v.number()),
    scanAnalysisRequestVersion: v.optional(v.number()),
    scanAnalysisResolvedVersion: v.optional(v.number()),
    scanAnalysisFollowUps: v.optional(v.number()),
    // A confirmed restore queues analysis through the explicit cooldown, so a
    // group that analysis pruned before the restore returns automatically.
    restoreAnalysisRequestVersion: v.optional(v.number()),
    restoreAnalysisResolvedVersion: v.optional(v.number()),
    restoreAnalysisFollowUps: v.optional(v.number()),
    dirtyCount: v.number(), // files or recommendation inputs changed since last run
    scheduled: v.boolean(), // an analysis run is already queued
    lastRunAt: v.number(), // when analysis last STARTED (0 = never)
  }).index("by_tenant", ["tenantId"]),

  // Temporary bounded analysis state; never stores full catalog documents.
  analysisWorkspaces: defineTable({
    tenantId: v.string(), purpose: v.string(), generation: v.number(), analysisRunId: v.optional(v.number()),
    owned: v.boolean(), ownerFunctionId: v.optional(v.id("_scheduled_functions")),
    maxFiles: v.number(), cursor: v.union(v.string(), v.null()), sequence: v.number(),
    filesRead: v.number(), stageBytes: v.number(), entryCount: v.number(), phase: v.string(), status: v.string(), resultCount: v.optional(v.number()),
    deadline: v.number(), expiresAt: v.number(),
  }).index("by_tenant_purpose_status", ["tenantId", "purpose", "status"]),

  analysisEntries: defineTable({
    workspaceId: v.string(), tenantId: v.string(), kind: v.string(), key: v.string(), value: v.any(), bytes: v.number(),
  }).index("by_workspace_kind_key", ["workspaceId", "kind", "key"]),

  files: defineTable({
    tenantId: v.optional(v.string()),
    projectId: v.optional(v.string()),
    driveId: v.optional(v.string()),
    machineId: v.optional(v.string()),
    cloudConnectionId: v.optional(v.string()),
    cloudFileId: v.optional(v.string()),
    source: v.string(), // "local" | "cloud"
    path: v.string(),
    // Legacy denormalized copies of `path` (lowercased / dirname). Never queried
    // anywhere; kept optional so old rows validate, but no longer written —
    // together they roughly doubled per-document path bytes.
    normalizedPath: v.optional(v.string()),
    parentPath: v.optional(v.string()),
    name: v.string(),
    extension: v.string(),
    sizeBytes: v.number(),
    createdAtFile: v.number(),
    modifiedAtFile: v.number(),
    lastSeenAt: v.number(),
    deletedAt: v.optional(v.number()),
    // Server-owned CAS fence for acknowledged catalog observations. Optional
    // legacy rows start at revision zero and advance only on real observations.
    observationRevision: v.optional(v.number()),
    // Atomically reserves a file for one approved cleanup. A pending copy must
    // never be counted as the surviving keep copy for another cleanup job.
    pendingCleanupJobId: v.optional(v.string()),
    quickHash: v.optional(v.string()),
    fullHash: v.optional(v.string()),
    mediaFingerprint: v.optional(v.string()),
    classification: v.string(), // RAW, PROXY, CACHE, etc.
    riskLevel: v.string(), // "green" | "yellow" | "red" | "unknown"
    storageTier: v.string(), // "hot" | "warm" | "cloud" | "cold" | "unknown"
    isGenerated: v.boolean(),
    isRaw: v.boolean(),
    isFinal: v.boolean(),
    isProjectFile: v.boolean(),
    scanSessionId: v.optional(v.string()),
    metadata: v.optional(v.any()),
  })
    // Keep this index list minimal: `files` is by far the biggest table and
    // every index multiplies its storage and write cost. Only indexes with an
    // actual query site exist — resist adding "might need it" indexes here.
    .index("by_project_active", ["projectId", "deletedAt"])
    .index("by_drive_path", ["driveId", "path"])
    .index("by_drive_catalog_owner", ["driveId", "tenantId", "machineId"])
    .index("by_drive_active", ["driveId", "deletedAt"])
    .index("by_tenant_active", ["tenantId", "deletedAt"]),

  // One Turso database per workspace (see RUNBOOK.md). Operational state only:
  // never a token, never a file path.
  filesStoreDatabases: defineTable({
    tenantId: v.string(), dbName: v.string(), group: v.string(),
    hostname: v.optional(v.string()),
    status: v.union(v.literal("provisioning"), v.literal("migrating"), v.literal("ready"), v.literal("failed")),
    schemaVersion: v.number(), // last fully applied migration (0 = none)
    claimToken: v.optional(v.string()), claimExpiresAt: v.optional(v.number()),
    lastError: v.optional(v.string()), // at most 200 characters, sanitized
    lastAttemptAt: v.optional(v.number()),
    mirrorDirtySince: v.optional(v.number()), mirrorDirtyReason: v.optional(v.string()),
    backfillInProgressRunId: v.optional(v.string()),
    lastBackfillCompletedAt: v.optional(v.number()), lastBackfillRunId: v.optional(v.string()),
    // catalogGeneration: the Convex catalog generation when verify started;
    // recorded only if it was unchanged when verify finished.
    lastVerify: v.optional(v.object({ runId: v.string(), at: v.number(), verdict: v.string(), catalogGeneration: v.optional(v.number()) })),
    // PR B: set by the gated switch (filesStore:cutover). Once set, this
    // workspace's file rows live in Turso whatever FILES_BACKEND says; only
    // the reverse run clears it.
    primary: v.optional(v.literal("turso")),
    cutoverAt: v.optional(v.number()), cutoverBy: v.optional(v.string()),
    // Pauses every catalog write for the workspace (agent uploads get 503,
    // cleanup actions refuse, the outbox waits), e.g. during a reverse run.
    writeFreeze: v.optional(v.object({ at: v.number(), reason: v.string(), runId: v.optional(v.string()) })),
    // PR C: the purge of this workspace's old Convex file rows. The purge gate
    // sets it, the purge's finish step completes it, the reverse run clears it.
    // backupRef names the Convex backup export taken first (text, never a secret).
    convexPurge: v.optional(v.object({
      runId: v.string(), startedAt: v.number(), completedAt: v.optional(v.number()), backupRef: v.optional(v.string()),
    })),
    // Database token resets (filesStoreActions:rotateTenantCredentials).
    // startedAt is taken just before the Turso call; the purge needs a
    // success that started at or after cutoverAt. error: sanitized, <= 200 characters.
    lastRotation: v.optional(v.object({
      startedAt: v.number(), finishedAt: v.number(), status: v.union(v.literal("rotated"), v.literal("failed")),
      attempt: v.number(), error: v.optional(v.string()),
    })),
    lastRotationSuccess: v.optional(v.object({ startedAt: v.number(), finishedAt: v.number(), attempt: v.number() })),
    createdAt: v.number(), updatedAt: v.number(),
  }).index("by_tenant", ["tenantId"]),

  // PR B: the server's own Turso token per workspace database (full access,
  // 12 h), AES-256-GCM encrypted with FILES_STORE_TOKEN_KEY and bound to
  // "tenantId:dbName". Internal functions only; the plain token exists only
  // in action memory.
  filesStoreServerTokens: defineTable({
    tenantId: v.string(), dbName: v.string(), iv: v.string(), ciphertext: v.string(),
    expiresAt: v.number(), createdAt: v.number(),
  }).index("by_tenant_db", ["tenantId", "dbName"]),

  // PR B (D5): file changes made by Convex mutations for a workspace on Turso.
  // The mutation adds the row in its own transaction; an action applies rows
  // to Turso in createdAt order (one Turso transaction each) and deletes them.
  // Payloads hold ids and metadata only, never tokens.
  catalogOutbox: defineTable({
    tenantId: v.string(),
    op: v.union(v.literal("quarantined"), v.literal("restored"), v.literal("purgeDrive"), v.literal("cloudUpsert")),
    payload: v.any(),
    createdAt: v.number(),
    attempts: v.number(),
    nextAttemptAt: v.optional(v.number()),
    lastError: v.optional(v.string()), // at most 200 characters, sanitized
    stuckAt: v.optional(v.number()), // set after 10 failed attempts; audited and shown in filesStore:status
  }).index("by_tenant_created", ["tenantId", "createdAt"]),

  catalogOutboxLeases: defineTable({
    tenantId: v.string(), leaseToken: v.string(), expiresAt: v.number(),
  }).index("by_tenant", ["tenantId"]),

  // PR B (D8): bumped after a Turso catalog write lands, so dashboard screens
  // that read files through actions know when to reload.
  catalogVersions: defineTable({
    tenantId: v.string(), version: v.number(), updatedAt: v.number(),
  }).index("by_tenant", ["tenantId"]),

  filesStoreRuns: defineTable({
    kind: v.union(v.literal("backfill"), v.literal("verify"), v.literal("reverse"), v.literal("purge")),
    status: v.union(v.literal("running"), v.literal("completed"), v.literal("failed"), v.literal("cancelled")),
    dryRun: v.boolean(), tenantIds: v.array(v.string()), skippedTenantIds: v.array(v.string()),
    position: v.any(),
    startedAt: v.number(), updatedAt: v.number(), completedAt: v.optional(v.number()),
    leaseExpiresAt: v.number(),
    totals: v.any(), report: v.any(), // ids and counts only, capped in code
    error: v.optional(v.string()),
  }).index("by_kind_status", ["kind", "status"]),

  projects: defineTable({
    tenantId: v.optional(v.string()),
    name: v.string(),
    client: v.string(),
    showName: v.optional(v.string()),
    episode: v.optional(v.string()),
    slug: v.string(),
    ownerId: v.string(), // matches teamMember ID
    status: v.string(), // "active" | "review" | "delivered" | "ready_to_archive" | "archived" | "paused"
    tier: v.string(), // "hot" | "warm" | "cloud" | "cold"
    rootPath: v.optional(v.string()),
    cloudFolderId: v.optional(v.string()),
    driveId: v.optional(v.string()),
    machineId: v.optional(v.string()),
    setupJobId: v.optional(v.string()),
    cleanupRules: v.optional(v.object({
      rawKeep: v.boolean(), proxyDelete: v.boolean(), cacheDelete: v.boolean(),
      finalKeep: v.boolean(), licenseKeep: v.boolean(),
    })),
    folderTemplateId: v.optional(v.string()),
    createdAt: v.number(),
    dueDate: v.optional(v.number()),
    deliveredAt: v.optional(v.number()),
    archivedAt: v.optional(v.number()),
    storageHealthScore: v.number(),
    totalBytes: v.number(),
    duplicateBytes: v.number(),
    safeCleanupBytes: v.number(),
    riskyBytes: v.number(),
    notes: v.optional(v.string()),
    template: v.optional(v.string()), // friendly template name
  })
    .index("by_status", ["status"])
    .index("by_owner", ["ownerId"])
    .index("by_tenant", ["tenantId"]),

  folderTemplates: defineTable({
    tenantId: v.optional(v.string()),
    name: v.string(),
    description: v.string(),
    tree: v.array(v.object({ name: v.string(), lvl: v.number() })),
    rules: v.any(),
    createdAt: v.number(),
    updatedAt: v.number(),
    isDefault: v.boolean(),
  }).index("by_tenant", ["tenantId"]),

  duplicateClusters: defineTable({
    tenantId: v.optional(v.string()),
    type: v.string(), // "exact" | "likely" | "same_name" | "same_size" | "stock_reuse"
    hashKey: v.string(),
    fileIds: v.array(v.string()),
    projectIds: v.array(v.string()),
    totalBytes: v.number(),
    wastedBytes: v.number(),
    fileCount: v.number(),
    recommendedKeepFileId: v.optional(v.string()),
    riskLevel: v.string(), // "green" | "yellow" | "red" | "unknown"
    explanation: v.string(),
    status: v.string(), // "open" | "ignored" | "quarantined" | "resolved"
    // Who resolved the cluster: "cleanup" (automatic, reopened when copies
    // return) or "user" (explicit decision, preserved). Missing on legacy rows.
    resolution: v.optional(v.string()),
    seenWorkspaceId: v.optional(v.string()),
    // PR B: details of the first (most trusted) copies, at most 20, stored by
    // the SQL engine so Duplicate Center stays a live query for workspaces on
    // Turso without reading file rows. Kept in step with fileIds by cleanup.
    members: v.optional(v.array(v.object({
      id: v.string(), path: v.string(), machineId: v.optional(v.string()), driveId: v.optional(v.string()),
      source: v.string(), classification: v.string(), sizeBytes: v.number(), protected: v.boolean(),
    }))),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_hashKey", ["hashKey"])
    .index("by_status_wasted", ["status", "wastedBytes"])
    .index("by_tenant", ["tenantId"])
    .index("by_tenant_status_wasted", ["tenantId", "status", "wastedBytes"])
    .index("by_tenant_hashKey", ["tenantId", "hashKey"]),

  recommendations: defineTable({
    tenantId: v.optional(v.string()),
    type: v.string(),
    title: v.string(),
    explanation: v.string(),
    projectId: v.optional(v.string()),
    driveId: v.optional(v.string()),
    affectedFileIds: v.array(v.string()),
    affectedBytes: v.number(),
    riskLevel: v.string(), // "green" | "yellow" | "red" | "unknown"
    confidence: v.number(),
    status: v.string(), // "open" | "approved" | "ignored" | "completed" | "failed"
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status", ["status"])
    .index("by_tenant", ["tenantId"])
    .index("by_tenant_status", ["tenantId", "status"]),

  cleanupJobs: defineTable({
    tenantId: v.optional(v.string()),
    recommendationId: v.optional(v.string()),
    machineId: v.optional(v.string()),
    requestedBy: v.string(), // teamMember ID
    // Server-owned grouping for one dashboard Scan & Analyze request. The
    // expected size prevents a bounded history window from looking complete
    // when some drive jobs in the same batch are no longer included.
    scanBatchId: v.optional(v.string()),
    scanBatchSize: v.optional(v.number()),
    approvedBy: v.optional(v.string()), // teamMember ID
    action: v.string(), // "quarantine" | "restore" | "generate_manifest" | "create_folder_structure" | "mark_ignored"
    status: v.string(), // "draft" | "pending_approval" | "approved" | "queued" | "running" | "completed" | "failed" | "cancelled"
    affectedFileIds: v.array(v.string()),
    affectedBytes: v.number(),
    rollbackUntil: v.optional(v.number()),
    // When true, a "quarantine" job auto-chains an approved "purge" job the
    // moment the agent confirms the move — the "Delete permanently" flow. The
    // file still moves to quarantine first (so protected files are blocked by
    // the same guard), then is erased from disk on the agent's next poll.
    purgeAfter: v.optional(v.boolean()),
    // New jobs require a lease-capable agent. Tokens fence stale attempts.
    leaseRequired: v.optional(v.boolean()),
    claimToken: v.optional(v.string()),
    leaseExpiresAt: v.optional(v.number()),
    attempts: v.optional(v.number()),
    // Oversized legacy jobs must be repaired or reviewed before another claim.
    pollBlocked: v.optional(v.boolean()),
    pollBlockedReason: v.optional(v.string()),
    result: v.optional(v.any()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status", ["status"])
    .index("by_tenant", ["tenantId"])
    .index("by_tenant_status", ["tenantId", "status"])
    .index("by_tenant_machine_status", ["tenantId", "machineId", "status"])
    .index("by_tenant_machine_status_lease", ["tenantId", "machineId", "status", "leaseExpiresAt"])
    .index("by_tenant_machine_status_poll", ["tenantId", "machineId", "status", "pollBlockedReason", "leaseExpiresAt"]),

  quarantineItems: defineTable({
    tenantId: v.optional(v.string()),
    machineId: v.optional(v.string()),
    cleanupJobId: v.string(),
    originalPath: v.string(),
    quarantinePath: v.string(),
    fileId: v.string(), // links to files table ID
    sizeBytes: v.number(),
    movedAt: v.number(),
    // Preserve the duplicate's keep authorization until permanent deletion.
    // Missing legacy proofs fail closed for non-regenerable originals.
    requiresKeepCopy: v.optional(v.boolean()),
    keepCopyProof: v.optional(v.object({
      fileId: v.string(), keepFileId: v.string(), keepPath: v.string(),
      keepMachineId: v.string(), fullHash: v.string(), sizeBytes: v.number(),
    })),
    rollbackUntil: v.number(),
    status: v.string(), // "quarantined" | "restored" | "permanently_deleted"
    restoredAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
  })
    .index("by_status", ["status"])
    .index("by_tenant", ["tenantId"]),

  cloudConnections: defineTable({
    tenantId: v.optional(v.string()),
    provider: v.string(), // "google_drive"
    accountEmail: v.string(),
    status: v.string(), // "connected" | "disconnected" | "error" | "demo"
    quotaBytesTotal: v.number(),
    quotaBytesUsed: v.number(),
    lastSyncAt: v.number(),
    createdAt: v.number(),
  }).index("by_tenant", ["tenantId"]),

  cloudFiles: defineTable({
    tenantId: v.optional(v.string()),
    provider: v.string(),
    providerFileId: v.string(),
    cloudConnectionId: v.string(),
    name: v.string(),
    path: v.string(),
    parentId: v.string(),
    sizeBytes: v.number(),
    mimeType: v.string(),
    md5Checksum: v.optional(v.string()),
    modifiedTime: v.number(),
    trashed: v.boolean(),
    projectId: v.optional(v.string()),
    classification: v.string(),
    metadata: v.optional(v.any()),
  })
    .index("by_providerFileId", ["providerFileId"])
    .index("by_project", ["projectId"])
    .index("by_tenant", ["tenantId"]),

  archiveManifests: defineTable({
    tenantId: v.optional(v.string()),
    projectId: v.string(),
    driveId: v.optional(v.string()),
    createdBy: v.string(),
    createdAt: v.number(),
    fileCount: v.number(),
    totalBytes: v.number(),
    manifestPath: v.string(),
    checksum: v.string(),
    status: v.string(), // "generated" | "verified" | "failed"
    verificationResult: v.optional(v.any()),
  }).index("by_tenant", ["tenantId"]),

  auditLogs: defineTable({
    tenantId: v.optional(v.string()),
    actorId: v.optional(v.string()),
    machineId: v.optional(v.string()),
    action: v.string(),
    entityType: v.string(),
    entityId: v.optional(v.string()),
    message: v.string(),
    metadata: v.optional(v.any()),
    // Server-owned event-time failure snapshot. Public audit.add does not
    // accept this field; legacy events are enriched only through fenced reads.
    failure: v.optional(v.object({
      operation: v.string(), reason: v.union(v.string(), v.null()),
      jobId: v.string(), machineId: v.string(), driveId: v.optional(v.string()),
    })),
    createdAt: v.number(),
  })
    .index("by_createdAt", ["createdAt"])
    .index("by_tenant_createdAt", ["tenantId", "createdAt"]),
});
