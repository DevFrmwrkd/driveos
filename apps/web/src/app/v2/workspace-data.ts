import type { V2Route } from "./routes";
type Row = Record<string, any>;
export type WorkspaceRows = {
  drives?: readonly Row[];
  projects?: readonly Row[];
  files?: readonly Row[];
  duplicates?: readonly Row[];
  recommendations?: readonly Row[];
  quarantine?: readonly Row[];
  team?: readonly Row[];
  audit?: readonly Row[];
  scans?: readonly Row[];
  agents?: readonly Row[];
  jobs?: readonly Row[];
  cloud?: readonly Row[];
};

export function queryNeeds(route: V2Route) {
  const screen = route.screen;
  return {
    projects: ["drives", "drive", "projects", "archive", "search"].includes(
      screen,
    ),
    project: screen === "project",
    team: ["drives", "drive", "projects", "project", "wizard"].includes(screen),
    duplicates: ["duplicates", "drive", "project"].includes(screen),
    recommendations: screen === "drive",
    files: screen === "search",
    cloud: screen === "cloud",
  };
}

export function rowsForRoute(
  route: V2Route,
  core: WorkspaceRows,
  extra: WorkspaceRows & { project?: Row | null },
): WorkspaceRows {
  const needs = queryNeeds(route);
  return {
    drives: core.drives,
    agents: core.agents,
    scans: core.scans,
    jobs: core.jobs,
    audit: core.audit,
    projects: needs.project
      ? extra.project && extra.project._id === route.params.id
        ? [extra.project]
        : []
      : needs.projects
        ? extra.projects
        : [],
    team: needs.team ? extra.team : [],
    duplicates: needs.duplicates ? extra.duplicates : [],
    recommendations: needs.recommendations ? extra.recommendations : [],
    files: needs.files ? extra.files : [],
    cloud: needs.cloud ? extra.cloud : [],
  };
}

const risk = (value?: string) =>
  (({ green: "safe", red: "danger", yellow: "review" }) as Row)[value || ""] ||
  value ||
  "review";
const when = (value?: number) =>
  value && Number.isFinite(value)
    ? new Date(value).toLocaleString("en-PH", { timeZone: "Asia/Manila" }) +
      " PHT"
    : "Unknown";
const owner = (row: Row) => row.owner || row.ownerId || "";
const palette = [
  "#9aa9c8",
  "#8fb0a0",
  "#c8a98f",
  "#a98fc8",
  "#c88f9a",
  "#8fc8c0",
];
const categories: Row = {
  delete_cache: "Cache",
  delete_proxies: "Proxies",
  delete_duplicate_stock: "Duplicate stock",
  review_exports: "Review exports",
  archive_abandoned: "Abandoned copies",
  delete_duplicate_downloads: "Duplicate downloads",
  delete_duplicates: "Duplicates",
  remove_duplicate: "Duplicates",
  move_to_warm: "Storage move",
  archive_project: "Archive",
  copy_to_cloud: "Backup",
};

/** A complete replacement, including empty collections, for legacy screen inputs. */
export function adaptWorkspaceRows(
  tenantId: string | null | undefined,
  input: WorkspaceRows = {},
) {
  const scope = (rows?: readonly Row[]) =>
    tenantId
      ? (rows || []).filter(
          (row) => row.tenantId === tenantId && typeof row._id === "string",
        )
      : [];
  const files: Row[] = scope(input.files)
    .filter((file) => file.deletedAt === undefined)
    .map((file) => ({
      ...file,
      id: file._id,
      sizeGB: (file.sizeBytes || 0) / 1024 ** 3,
      type: file.classification || "UNKNOWN",
      risk: risk(file.riskLevel),
      modified: when(file.modifiedAtFile),
    }));
  const rawProjects = scope(input.projects);
  const drives = scope(input.drives).map((drive) => ({
    ...drive,
    id: drive._id,
    name: drive.label || "Unnamed drive",
    owner: owner(drive),
    location: drive.location || "Unknown location",
    status: drive.status || "unknown",
    tier: drive.tier || "unknown",
    bus: drive.filesystem || "Local volume",
    model: drive.mountPath || "Tracked drive",
    capTB: (drive.capacityBytes || 0) / 1024 ** 4,
    usedTB: (drive.usedBytes || 0) / 1024 ** 4,
    projects: [
      ...new Set([
        ...files
          .filter((file) => file.driveId === drive._id && file.projectId)
          .map((file) => file.projectId),
        ...rawProjects
          .filter((project) => project.driveId === drive._id)
          .map((project) => project._id),
      ]),
    ],
    dupTB: drive.dupTB || 0,
    cleanTB: drive.cleanTB || 0,
    scans: drive.scans || 0,
    lastSeen: when(drive.lastSeenAt),
    risk:
      drive.capacityBytes > 0 && drive.usedBytes / drive.capacityBytes >= 0.9
        ? "high"
        : drive.capacityBytes > 0 &&
            drive.usedBytes / drive.capacityBytes >= 0.75
          ? "medium"
          : "low",
  }));
  const projects = rawProjects.map((project) => ({
    ...project,
    id: project._id,
    owner: owner(project),
    status:
      project.status === "ready_to_archive"
        ? "ready"
        : project.status || "active",
    tier: project.tier || "unknown",
    show: project.showName || project.episode || "",
    template: project.template || "Standard studio",
    client: project.client || "",
    sizeTB: (project.totalBytes || 0) / 1024 ** 4,
    dupTB: (project.duplicateBytes || 0) / 1024 ** 4,
    cleanTB: (project.safeCleanupBytes || 0) / 1024 ** 4,
    modified: when(project.createdAt),
    structure: null,
    archiveReady: null,
    locations: [
      ...new Set([
        ...(project.driveId ? [project.driveId] : []),
        ...files
          .filter((file) => file.projectId === project._id && file.driveId)
          .map((file) => file.driveId),
      ]),
    ],
  }));
  const team = scope(input.team).map((member, index) => ({
    ...member,
    id: member.email,
    name: member.name || member.email || "Member",
    role: member.role || "member",
    initials: (member.name || member.email || "?")
      .split(/\s+/)
      .map((word: string) => word[0])
      .join("")
      .slice(0, 2)
      .toUpperCase(),
    color: palette[index % palette.length],
    location: member.location || "",
    usedTB: 0,
    drives: 0,
  }));
  const duplicates = scope(input.duplicates).map((cluster) => ({
    ...cluster,
    id: cluster._id,
    name:
      cluster.name ||
      String(cluster.explanation || "").match(
        /duplicates? of "([^"]+)"/i,
      )?.[1] ||
      "Duplicate cluster",
    type: cluster.fileType || "unknown",
    sizeGB:
      (cluster.totalBytes || 0) /
      (cluster.fileCount || cluster.fileIds?.length || 1) /
      1024 ** 3,
    recoverGB: (cluster.wastedBytes || 0) / 1024 ** 3,
    copies: cluster.fileCount || cluster.fileIds?.length || 0,
    kind: cluster.type,
    risk: risk(cluster.riskLevel),
    project: cluster.projectIds?.[0] || "—",
    owner: "",
    modified: when(cluster.updatedAt),
    fingerprint: cluster.hashKey || "",
    locations: cluster.locations || [],
    rec: cluster.explanation,
  }));
  const hidden = new Set([
    "approved",
    "completed",
    "dismissed",
    "ignored",
    "quarantined",
  ]);
  const cleanup = scope(input.recommendations)
    .filter((rec) => !hidden.has(rec.status))
    .map((rec) => ({
      ...rec,
      id: rec._id,
      cat: categories[rec.type] || "Unknown",
      risk: risk(rec.riskLevel),
      approval: rec.riskLevel === "yellow" || rec.riskLevel === "red",
      recoverTB: (rec.affectedBytes || 0) / 1024 ** 4,
      files: rec.affectedFileIds?.length || 0,
      affectedFileIds: rec.affectedFileIds || [],
      affectedBytes: rec.affectedBytes || 0,
      projects: rec.projectId ? [rec.projectId] : ["—"],
      why: rec.explanation,
      action: rec.title,
    }));
  return {
    team,
    teamById: Object.fromEntries(team.map((member) => [member.id, member])),
    drives,
    driveById: Object.fromEntries(drives.map((drive) => [drive.id, drive])),
    projects,
    projectById: Object.fromEntries(
      projects.map((project) => [project.id, project]),
    ),
    files,
    duplicates,
    cleanup,
    quarantine: scope(input.quarantine)
      .filter((item) =>
        ["quarantined", "pending_restore", "pending_purge"].includes(
          item.status,
        ),
      )
      .map((item) => ({
        ...item,
        id: item._id,
        name:
          String(item.originalPath || "")
            .replace(/\\/g, "/")
            .split("/")
            .pop() || item.originalPath,
        origin: item.originalPath,
        qpath: item.quarantinePath,
        reason: "Quarantined by approved job",
        by: "DriveOS Agent",
        date: when(item.movedAt),
        deadline: when(item.rollbackUntil),
        sizeGB: (item.sizeBytes || 0) / 1024 ** 3,
        verified: false,
      })),
    audit: scope(input.audit).map((event) => ({
      id: event._id,
      time: when(event.createdAt),
      date: when(event.createdAt),
      who: event.actorId || "System",
      action: event.message,
      kind: event.action,
    })),
    scans: scope(input.scans).map((scan) => ({
      ...scan,
      id: scan._id,
      files: scan.filesScanned || 0,
      bytes: scan.bytesScanned || 0,
      sizeTB: (scan.bytesScanned || 0) / 1024 ** 4,
      errors: scan.errorsCount || 0,
      when: when(scan.startedAt),
    })),
    machines: scope(input.agents),
    jobs: scope(input.jobs),
    cloudConnections: scope(input.cloud).map((connection) => ({
      ...connection,
      account: connection.accountEmail,
      usedBytes: connection.quotaBytesUsed,
      capacityBytes: connection.quotaBytesTotal,
    })),
    driveEvents: [],
    warnings: [],
    projectFolders: {},
    cloud: { account: "", provider: "", usedTB: 0, capTB: 0 },
  };
}
