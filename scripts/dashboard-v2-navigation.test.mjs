import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const directory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../apps/web/src/app/v2",
);
function load(name) {
  const exports = {};
  const code = ts.transpileModule(
    fs.readFileSync(path.join(directory, name), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  new Function("exports", code)(exports);
  return exports;
}
const {
  V2_SCREENS,
  routeForScreen,
  routeFromHash,
  routeToHash,
  activeNavigation,
  watchRoutes,
} = load("routes.ts");
const { queryNeeds, adaptWorkspaceRows, rowsForRoute } =
  load("workspace-data.ts");
const route = (screen, id) => routeForScreen(screen, id ? { id } : {});
const row = (_id, values = {}) => ({ _id, tenantId: "a", ...values });

test("all V2 pages round-trip through deep links and detail navigation stays in its section", () => {
  for (const screen of V2_SCREENS) {
    const value = route(
      screen,
      ["drive", "project"].includes(screen) ? "opaque-id:123" : undefined,
    );
    assert.deepEqual(routeFromHash(routeToHash(value)), value);
  }
  assert.equal(activeNavigation(route("drive", "123")), "drives");
  assert.equal(activeNavigation(route("project", "123")), "projects");
  assert.equal(activeNavigation(route("wizard")), "projects");
  assert.deepEqual(routeFromHash("#dashboard"), route("overview"));
  assert.deepEqual(routeFromHash(""), route("overview"));
});

test("invalid and missing detail routes fail closed without passing malformed IDs to queries", () => {
  for (const hash of [
    "#unknown",
    "#drive/a/b",
    "#project/%XX",
    "#drive/%00",
    "#project/%3Cscript%3E",
  ]) {
    const parsed = routeFromHash(hash);
    assert.ok(!["drive", "project"].includes(parsed.screen), hash);
    assert.equal(parsed.params.id, undefined);
  }
  assert.equal(routeFromHash("#drive").screen, "drives");
  assert.equal(routeFromHash("#project").screen, "projects");
  assert.equal(routeFromHash("#drive/a%2Fb").screen, "drives");
});

test("drive-filtered duplicates retain a deep link while the Maintenance entry clears the filter", () => {
  const filtered = route("duplicates", "opaque-drive:123");
  assert.equal(routeToHash(filtered), "#duplicates/opaque-drive%3A123");
  assert.deepEqual(routeFromHash(routeToHash(filtered)), filtered);
  assert.equal(activeNavigation(filtered), "duplicates");
  assert.deepEqual(routeForScreen("duplicates"), {
    screen: "duplicates",
    params: {},
  });
  // Unknown IDs stay scoped so the screen can report an unavailable drive.
  assert.deepEqual(routeFromHash("#duplicates/removed-drive"), route("duplicates", "removed-drive"));
});

test("malformed duplicate drive filters never fall back to all duplicate groups", () => {
  for (const hash of [
    "#duplicates/",
    "#duplicates/a/b",
    "#duplicates/a%2Fb",
    "#duplicates/%00",
    "#duplicates/%20",
    "#duplicates/drive ",
    "#duplicates/%3Cscript%3E",
    "#duplicates/%XX",
    "#duplicates/" + "a".repeat(257),
  ]) assert.deepEqual(routeFromHash(hash), route("overview"), hash);
  assert.deepEqual(routeForScreen("duplicates", { id: "" }), route("overview"));
});

test("the actual route subscription handles initial deep links, hash changes, back/forward and disposal", () => {
  const listeners = new Map();
  const source = {
    location: { hash: "#project/original" },
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(callback);
    },
    removeEventListener(type, callback) {
      listeners.get(type)?.delete(callback);
    },
  };
  const seen = [],
    stop = watchRoutes(source, (value) => seen.push(value));
  const emit = (type) => {
    for (const callback of listeners.get(type) || []) callback();
  };
  assert.deepEqual(seen.at(-1), route("project", "original"));
  source.location.hash = "#cleanup";
  emit("hashchange");
  assert.deepEqual(seen.at(-1), route("cleanup"));
  source.location.hash = "#project/original";
  emit("popstate");
  assert.deepEqual(seen.at(-1), route("project", "original"));
  source.location.hash = "#cleanup";
  emit("popstate");
  assert.deepEqual(seen.at(-1), route("cleanup"));
  source.location.hash = "#duplicates/drive-one";
  emit("hashchange");
  assert.deepEqual(seen.at(-1), route("duplicates", "drive-one"));
  source.location.hash = "#duplicates";
  emit("popstate");
  assert.deepEqual(seen.at(-1), route("duplicates"));
  source.location.hash = "#duplicates/drive-one";
  emit("popstate");
  assert.deepEqual(seen.at(-1), route("duplicates", "drive-one"));
  stop();
  const count = seen.length;
  emit("hashchange");
  emit("popstate");
  assert.equal(seen.length, count);
});

test("actual shared Drives card, table and detail shortcuts preserve the selected drive", () => {
  const filename = path.join(directory, "../../screens/screens-drives.tsx");
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const element = (type, props, ...children) => ({
    type,
    props: children.length ? { ...props, children } : props || {},
  });
  const state = [];
  let cursor = 0;
  const react = {
    createElement: element,
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (value) => { state[index] = value; }];
    },
  };
  const drive = {
    id: "drive-one", name: "Selected drive", owner: "owner", location: "Studio",
    status: "online", model: "Preview", projects: [], capTB: 1, usedTB: 0.5,
    scans: 1, dupTB: 0, cleanTB: 0, risk: "low", tier: "hot",
  };
  const db = {
    drives: [drive], driveById: { [drive.id]: drive }, team: [], teamById: {},
    duplicates: [], cleanup: [], scans: [], projectById: {},
  };
  const components = new Proxy({
    pct: (part, whole) => Math.round(100 * part / whole),
    fmtTB: String, fmtGB: String, fmtNum: String, tierKind: () => "ok",
    PageHead: (props) => element("header", {}, props.actions),
  }, { get: (target, key) => target[key] || ((props) => element(String(key), props)) });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)((name) => {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return { jsx: (type, props) => element(type, props), jsxs: (type, props) => element(type, props) };
    if (name === "@/data") return { DB: db };
    if (name === "convex/react") return { useQuery: () => [] };
    if (name === "@/convexApi") return { api: { files: { list: "files.list" } } };
    if (name === "@/catalog") return { groupCatalogFiles: () => [] };
    if (name === "@/lib/catalog") return { useCatalogFiles: () => [] };
    if (name === "@/lib/download") return { formatBytes: String };
    if (name === "@/components") return components;
    throw new Error(`Unexpected Drives dependency: ${name}`);
  }, module, module.exports);
  const nodes = [];
  function visit(value) {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    if (typeof value.type === "function") return visit(value.type(value.props));
    nodes.push(value);
    visit(value.props.children);
  }
  const destinations = [];
  const props = {
    go: (...args) => destinations.push(args), params: { id: drive.id },
    requestScan() {}, requestAnalysis() {}, toast() {}, tenantId: "tenant",
  };
  const render = (screen) => {
    cursor = 0;
    nodes.length = 0;
    visit(element(screen, props));
  };
  function clickShortcut() {
    const shortcut = nodes.find((node) => node.type === "button" &&
      (node.props["aria-label"] === "View duplicates on Selected drive" ||
        node.props.children === "View duplicates"));
    assert.ok(shortcut, "A keyboard-operable duplicate shortcut is rendered");
    let stopped = false;
    shortcut.props.onClick({ stopPropagation() { stopped = true; } });
    assert.deepEqual(destinations.pop(), ["duplicates", { id: drive.id }]);
    return stopped;
  }
  render(module.exports.DrivesScreen);
  assert.equal(clickShortcut(), true, "Card navigation does not swallow the shortcut");
  const viewToggle = nodes.find((node) => node.type === "Seg" && node.props.value === "grid");
  assert.ok(viewToggle);
  viewToggle.props.onChange("table");
  render(module.exports.DrivesScreen);
  assert.equal(clickShortcut(), true, "Row navigation does not swallow the shortcut");
  render(module.exports.DriveDetail);
  clickShortcut();
});

test("overview and lightweight routes never request optional catalogue data", () => {
  for (const screen of [
    "overview",
    "activity",
    "agents",
    "download",
    "settings",
    "cleanup",
    "quarantine",
    "scans",
  ]) {
    assert.ok(
      Object.values(queryNeeds(route(screen))).every(
        (value) => value === false,
      ),
      screen,
    );
  }
  assert.equal(queryNeeds(route("duplicates")).duplicates, true);
  assert.equal(queryNeeds(route("duplicates")).files, false);
  assert.equal(
    queryNeeds(route("drive", "d")).files,
    false,
    "DriveDetail owns its scoped200-file query.",
  );
  assert.equal(
    queryNeeds(route("project", "p")).files,
    false,
    "ProjectDetail owns its scoped200-file query.",
  );
  assert.equal(queryNeeds(route("project", "p")).project, true);
  assert.equal(queryNeeds(route("project", "p")).projects, false);
  assert.equal(queryNeeds(route("search")).files, true);
  assert.equal(queryNeeds(route("cloud")).cloud, true);
});

test("adapters reject foreign and unscoped rows in every loaded collection", () => {
  const inputs = Object.fromEntries(
    [
      "drives",
      "projects",
      "files",
      "duplicates",
      "recommendations",
      "quarantine",
      "team",
      "audit",
      "scans",
      "agents",
      "jobs",
      "cloud",
    ].map((name) => [
      name,
      [
        row(name + "-own", {
          email: "own@example.test",
          originalPath: "/own",
          status: name === "quarantine" ? "quarantined" : "open",
        }),
        row(name + "-foreign", { tenantId: "b" }),
        { _id: name + "-missing" },
      ],
    ]),
  );
  const result = adaptWorkspaceRows("a", inputs);
  for (const key of [
    "drives",
    "projects",
    "files",
    "duplicates",
    "cleanup",
    "quarantine",
    "team",
    "audit",
    "scans",
    "machines",
    "jobs",
    "cloudConnections",
  ])
    assert.equal(result[key].length, 1, key);
  const empty = adaptWorkspaceRows(undefined, inputs);
  for (const value of Object.values(empty))
    if (Array.isArray(value)) assert.deepEqual(value, []);
});

test("loading, empty results, route changes and account changes replace collections completely", () => {
  const populated = adaptWorkspaceRows("a", {
    drives: [row("d", { label: "Drive" })],
    projects: [row("p")],
    files: [row("f")],
    duplicates: [row("c")],
  });
  const driveOnly = adaptWorkspaceRows("a", {
    drives: [row("d", { label: "Drive" })],
  });
  Object.assign(populated, driveOnly);
  assert.equal(populated.drives.length, 1);
  for (const key of ["projects", "files", "duplicates", "cleanup", "team"])
    assert.deepEqual(populated[key], []);
  assert.deepEqual(populated.projectById, {});
  Object.assign(populated, adaptWorkspaceRows("b", { drives: [row("d")] }));
  assert.deepEqual(populated.drives, []);
  assert.deepEqual(populated.driveById, {});
});

test("the actual route selector hides previous route data even when old query values remain cached", () => {
  const cached = {
    projects: [row("p")],
    project: row("old-project"),
    team: [row("m", { email: "m@example.test" })],
    duplicates: [row("c")],
    recommendations: [row("r")],
    files: [row("f")],
    cloud: [row("connection")],
  };
  const core = {
    drives: [row("d")],
    projects: [row("must-not-carry")],
    files: [row("must-not-carry-file")],
  };
  const overview = adaptWorkspaceRows(
    "a",
    rowsForRoute(route("overview"), core, cached),
  );
  assert.equal(overview.drives.length, 1);
  for (const name of [
    "projects",
    "team",
    "duplicates",
    "cleanup",
    "files",
    "cloudConnections",
  ])
    assert.deepEqual(overview[name], [], name);
  const duplicatePage = adaptWorkspaceRows(
    "a",
    rowsForRoute(route("duplicates"), core, cached),
  );
  assert.equal(duplicatePage.duplicates.length, 1);
  assert.deepEqual(duplicatePage.files, []);
  assert.deepEqual(duplicatePage.projects, []);
  const pendingProject = adaptWorkspaceRows(
    "a",
    rowsForRoute(route("project", "new-project"), core, cached),
  );
  assert.deepEqual(
    pendingProject.projects,
    [],
    "An old detail query must not become the next project's metadata.",
  );
  const loadedProject = adaptWorkspaceRows(
    "a",
    rowsForRoute(route("project", "new-project"), core, {
      ...cached,
      project: row("new-project"),
    }),
  );
  assert.deepEqual(
    loadedProject.projects.map((project) => project.id),
    ["new-project"],
  );
  const loadingSearch = adaptWorkspaceRows(
    "a",
    rowsForRoute(route("search"), core, {}),
  );
  assert.deepEqual(loadingSearch.files, []);
});

test("legacy mapping preserves real owners, classification, risk, project references and hidden statuses", () => {
  const result = adaptWorkspaceRows("a", {
    drives: [
      row("d", {
        label: "Studio",
        ownerId: "real-owner",
        capacityBytes: 100,
        usedBytes: 95,
      }),
    ],
    projects: [
      row("p", {
        driveId: "d",
        ownerId: "another-owner",
        status: "ready_to_archive",
      }),
    ],
    files: [
      row("f", {
        driveId: "d",
        projectId: "p",
        classification: "RAW",
        riskLevel: "red",
      }),
      row("deleted", { deletedAt: 1 }),
    ],
    duplicates: [
      row("c", {
        type: "exact",
        hashKey: "hash",
        fileIds: ["f", "g"],
        wastedBytes: 1024 ** 3,
        riskLevel: "green",
        explanation: 'Found2 exact duplicates of "clip.mov"',
      }),
    ],
    recommendations: [
      row("open", {
        type: "remove_duplicate",
        status: "open",
        riskLevel: "green",
        affectedFileIds: ["f"],
      }),
      row("approved", { status: "approved" }),
    ],
  });
  assert.equal(result.drives[0].owner, "real-owner");
  assert.equal(result.drives[0].risk, "high");
  assert.deepEqual(result.drives[0].projects, ["p"]);
  assert.equal(result.projects[0].owner, "another-owner");
  assert.equal(result.projects[0].status, "ready");
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].risk, "danger");
  assert.equal(result.duplicates[0].kind, "exact");
  assert.equal(result.duplicates[0].recoverGB, 1);
  assert.equal(result.cleanup.length, 1);
  assert.equal(result.cleanup[0].cat, "Duplicates");
});
