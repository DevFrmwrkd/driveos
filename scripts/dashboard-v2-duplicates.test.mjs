import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const sourceRoot =
  process.env.DRIVEOS_TEST_WEB_SOURCE_ROOT ||
  fileURLToPath(new URL("../apps/web/src", import.meta.url));
function compiled(relative) {
const filename = path.join(sourceRoot, relative);
return ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
  fileName: filename,
}).outputText;
}
const code = compiled("app/v2/V2DuplicateCenter.tsx");
const legacyCode = compiled("screens/screens-duplicates.tsx");
const locationCode = compiled("components/file-location-actions.tsx");
const locationHelperCode = compiled("lib/file-location.ts");
const element = (type, props, key) => ({ type, props: props || {}, key });
const Fragment = Symbol("Fragment");

// Execute the actual TSX and event closures. Only React's element/hook boundary,
// decorative icons, CSS and Convex mutation transport are replaced. No backend,
// authentication, browser or production data is loaded.
function harness(groups = [], overrides = {}, legacy = false) {
  const banks = new Map(),
    calls = [],
    notices = [],
    destinations = [], navigation = [];
  let bank, cursor, activeKey, active;
  const hooks = {
    useState(initial) {
      const state = bank,
        index = cursor++;
      if (!(index in state))
        state[index] = typeof initial === "function" ? initial() : initial;
      return [
        state[index],
        (next) => {
          state[index] = typeof next === "function" ? next(state[index]) : next;
        },
      ];
    },
    useRef(initial) {
      const index = cursor++;
      return (bank[index] ||= { current: initial });
    },
    useId() {
      const index = cursor++;
      return (bank[index] ||=
        `id-${activeKey.replace(/[^\w]/g, "-")}-${index}`);
    },
    useEffect() {},
  };
  const db = {
    duplicates: groups,
    jobs: [],
    driveById: {
      volumeA: { name: "Volume A" },
      volumeB: { name: "Volume B" },
      cloud: { name: "Cloud", status: "cloud" },
    },
    projectById: {},
    machines: [],
  };
  db.drives = Object.entries(db.driveById).map(([id, drive]) => ({ id, ...drive }));
  let transport = async (name, args) =>
    name === "cleanup.queueQuarantine"
      ? { queued: args.fileIds.length, jobIds: ["job-one"] }
      : undefined;
  const module = { exports: {} };
  function require(name) {
    if (name === "react") return hooks;
    if (name === "react/jsx-runtime")
      return { jsx: element, jsxs: element, Fragment };
    if (name.endsWith(".module.css"))
      return {
        __esModule: true,
        default: new Proxy({}, { get: (_, key) => String(key) }),
      };
    if (name === "@/data") return { DB: db };
    if (name === "@/components/file-location-actions" || name === "@/lib/file-location") {
      const dependency = { exports: {} };
      new Function("require", "module", "exports", name === "@/lib/file-location" ? locationHelperCode : locationCode)(require, dependency, dependency.exports);
      return dependency.exports;
    }
    if (name === "@/components/icons")
      return { Icon: (props) => element("svg", { "data-icon": props.name }) };
    if (name === "@/components") return {
      Icon: () => null,
      Badge: (props) => element("span", props),
      Seg: () => null,
      PageHead: (props) => element("header", { children: [props.title, props.desc, props.actions] }),
    };
    if (name === "@/components/duplicate-quarantine-confirmation") return { DuplicateQuarantineConfirmation: () => null };
    if (name === "@/lib/download")
      return { formatBytes: (bytes) => `${bytes} bytes` };
    if (name === "@/convexApi")
      return {
        api: {
          cleanup: { queueQuarantine: "cleanup.queueQuarantine" },
          duplicates: { updateStatus: "duplicates.updateStatus" },
        },
      };
    if (name === "convex/react")
      return {
        useMutation: (name) => async (args) => {
          calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
          return transport(name, args);
        },
      };
    if (name === "@/lib/catalog")
      return { useQueueQuarantine: () => require("convex/react").useMutation(require("@/convexApi").api.cleanup.queueQuarantine) };
    throw new Error(`Unexpected duplicate-review dependency: ${name}`);
  }
  new Function("require", "module", "exports", legacy ? legacyCode : code)(
    require,
    module,
    module.exports,
  );
  const Component = legacy ? module.exports.DuplicateCenter : module.exports.V2DuplicateCenter;
  const props = {
    canRequest: true,
    actionBusy: false,
    go: (screen, params) => { destinations.push(screen); navigation.push({ screen, params }); },
    toast: (...args) => notices.push(args),
    requestAnalysis: async () => {},
    ...overrides,
  };
  function expand(tree, prefix) {
    if (Array.isArray(tree))
      return tree.map((child, index) =>
        expand(child, `${prefix}/${child?.key ?? index}`),
      );
    if (!tree || typeof tree !== "object") return tree;
    if (typeof tree.type === "function") {
      const key = `${prefix}/${tree.type.name}`;
      if (!banks.has(key)) banks.set(key, []);
      active.add(key);
      bank = banks.get(key);
      cursor = 0;
      activeKey = key;
      return expand(tree.type(tree.props), key);
    }
    return {
      ...tree,
      props: {
        ...tree.props,
        children: expand(tree.props.children, `${prefix}/children`),
      },
    };
  }
  return {
    db,
    calls,
    notices,
    destinations,
    navigation,
    props,
    transport(value) {
      transport = value;
    },
    render() {
      active = new Set();
      const result = expand(element(Component, props), "root");
      for (const key of banks.keys()) if (!active.has(key)) banks.delete(key);
      return result;
    },
  };
}
function group(patch = {}) {
  return {
    id: "group-one",
    name: "Synthetic clip.mov",
    kind: "exact",
    risk: "safe",
    copies: 3,
    sizeGB: 1,
    totalBytes: 30,
    wastedBytes: 20,
    fingerprint: "f".repeat(64),
    project: "—",
    recommendedKeepFileId: "keep",
    locations: [
      {
        fileId: "keep",
        path: "/synthetic/volumeA/clip.mov",
        drive: "volumeA",
        role: "keep",
        tag: "Recommended keep",
        sizeBytes: 10,
      },
      {
        fileId: "copy-one",
        path: "/synthetic/volumeB/clip.mov",
        drive: "volumeB",
        role: "quarantine",
        tag: "UNKNOWN",
        sizeBytes: 10,
      },
      {
        fileId: "copy-two",
        path: "/synthetic/volumeB/other/clip.mov",
        drive: "volumeB",
        role: "quarantine",
        tag: "UNKNOWN",
        sizeBytes: 10,
      },
    ],
    ...patch,
  };
}
function* nodes(tree) {
  if (Array.isArray(tree)) {
    for (const child of tree) yield* nodes(child);
    return;
  }
  if (!tree || typeof tree !== "object") return;
  yield tree;
  yield* nodes(tree.props.children);
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  return tree && typeof tree === "object" ? text(tree.props.children) : "";
}
function find(tree, predicate, description) {
  const node = [...nodes(tree)].find(predicate);
  assert.ok(node, `Missing ${description}`);
  return node;
}
const button = (tree, label) =>
  find(
    tree,
    (node) => node.type === "button" && text(node).trim() === label,
    `button ${label}`,
  );
const field = (tree, label) =>
  find(tree, (node) => node.props["aria-label"] === label, `field ${label}`);
const dialog = (tree) =>
  find(tree, (node) => node.type === "dialog", "approval dialog");
const checkboxes = (tree) =>
  [...nodes(tree)].filter(
    (node) => node.type === "input" && node.props.type === "checkbox",
  );
function expandCard(ui) {
  find(
    ui.render(),
    (node) =>
      node.type === "button" &&
      node.props["aria-expanded"] === false &&
      text(node).startsWith("Compare locations"),
    "comparison toggle",
  ).props.onClick();
  return ui.render();
}
function select(ui, file = "copy-one", checked = true) {
  const location = ui.db.duplicates[0].locations.find(
    (location) => location.fileId === file,
  );
  field(ui.render(), `Select ${location.path} for quarantine`).props.onChange({
    target: { checked },
  });
}
function openApproval(ui) {
  expandCard(ui);
  select(ui);
  button(ui.render(), "Review quarantine").props.onClick();
  return dialog(ui.render());
}
function approve(ui) {
  checkboxes(dialog(ui.render()))[0].props.onChange({
    target: { checked: true },
  });
  return ui.render();
}

test("window statistics and an empty catalogue never imply full-corpus coverage or trigger mutations", () => {
  const ui = harness();
  assert.match(text(ui.render()), /Duplicate review/);
  assert.match(text(ui.render()), /up to 100 open groups/);
  assert.match(text(ui.render()), /not the full catalogue/);
  assert.match(
    text(ui.render()),
    /does not prove the full catalogue has no duplicates/,
  );
  assert.deepEqual(ui.calls, []);
});

for (const legacy of [false, true]) {
  const layout = legacy ? "V1" : "V2";
  const scopedProps = (id) => legacy ? { params: { id } } : { driveId: id };
  test(`${layout} drive filter retains the full cross-drive comparison and original keeper`, () => {
    const matching = group(), unrelated = group({ id: "unrelated", name: "Unrelated cloud copy", locations: [{ drive: "cloud", path: "/cloud/only" }], totalBytes: 900, wastedBytes: 800 });
    const ui = harness([matching, unrelated], scopedProps("volumeB"), legacy);
    const tree = legacy ? ui.render() : expandCard(ui);
    assert.match(text(tree), /displayed copy on Volume B/);
    assert.match(text(tree), /\/synthetic\/volumeA\/clip.mov/);
    assert.match(text(tree), /\/synthetic\/volumeB\/clip.mov/);
    assert.match(text(tree), /Recommended keep/);
    assert.doesNotMatch(text(tree), /Unrelated cloud copy|\/cloud\/only/);
    assert.doesNotMatch(text(tree), /900 bytes|800 bytes/);
    assert.equal(field(tree, "Filter duplicates by drive").props.value, "volumeB");
    assert.match(text(tree), /100 open groups/);
    assert.match(text(tree), /20/);
    assert.equal(matching.locations.length, 3);
    assert.equal(matching.recommendedKeepFileId, "keep");
    assert.deepEqual(ui.calls, []);
  });
  test(`${layout} unknown or removed drive fails closed and can clear its filter`, () => {
    const ui = harness([group()], scopedProps("removed-drive"), legacy);
    const tree = ui.render();
    assert.match(text(tree), /Drive unavailable/);
    assert.doesNotMatch(text(tree), /Synthetic clip.mov/);
    button(tree, "Show all drives").props.onClick();
    assert.deepEqual(ui.navigation, [{ screen: "duplicates", params: undefined }]);
    assert.deepEqual(ui.calls, []);
  });
  test(`${layout} drive dropdown navigates without queueing jobs and all drives restores the whole window`, () => {
    const ui = harness([group()], scopedProps("volumeA"), legacy);
    field(ui.render(), "Filter duplicates by drive").props.onChange({ target: { value: "volumeB" } });
    field(ui.render(), "Filter duplicates by drive").props.onChange({ target: { value: "" } });
    assert.deepEqual(ui.navigation, [{ screen: "duplicates", params: { id: "volumeB" } }, { screen: "duplicates", params: {} }]);
    Object.assign(ui.props, legacy ? { params: {} } : { driveId: undefined });
    assert.match(text(ui.render()), /Synthetic clip.mov/);
    assert.deepEqual(ui.calls, []);
  });
  test(`${layout} a drive with no displayed matches never claims a clean catalogue`, () => {
    const ui = harness([group()], scopedProps("cloud"), legacy);
    assert.match(text(ui.render()), /No displayed groups match/);
    assert.match(text(ui.render()), /does not prove the full catalogue has no duplicates/);
    assert.doesNotMatch(text(ui.render()), /Synthetic clip.mov/);
    assert.deepEqual(ui.calls, []);
  });
  test(`${layout} inherited object keys cannot impersonate a workspace drive`, () => {
    for (const id of ["constructor", "__proto__", "toString"]) {
      const ui = harness([group()], scopedProps(id), legacy);
      assert.match(text(ui.render()), /This drive is unavailable in this workspace/);
      assert.doesNotMatch(text(ui.render()), /Synthetic clip.mov|displayed copy on undefined/);
      assert.deepEqual(ui.calls, []);
    }
  });
  test(`${layout} cross-drive locations expose their own computer labels and folder links without approving moves`, () => {
    const cluster = group();
    cluster.locations = cluster.locations.map((location, index) => ({ ...location, tenantId: "tenant-one", source: "local", machineId: index ? "machine-b" : "machine-a" }));
    const ui = harness([cluster], { ...scopedProps("volumeB"), canRequest: false }, legacy);
    ui.db.machines = [
      { _id: "machine-a", tenantId: "tenant-one", name: "Studio Mac", platform: "darwin" },
      { _id: "machine-b", tenantId: "tenant-one", name: "Edit Mac", platform: "darwin" },
    ];
    Object.assign(ui.db.driveById.volumeA, { tenantId: "tenant-one", machineId: "machine-a" });
    Object.assign(ui.db.driveById.volumeB, { tenantId: "tenant-one", machineId: "machine-b" });
    const previous = process.env.NEXT_PUBLIC_CONVEX_URL;
    let tree;
    try {
      process.env.NEXT_PUBLIC_CONVEX_URL = "https://sample.convex.cloud";
      tree = legacy ? ui.render() : expandCard(ui);
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_CONVEX_URL;
      else process.env.NEXT_PUBLIC_CONVEX_URL = previous;
    }
    const links = [...nodes(tree)].filter(node => node.type === "a" && node.props.href?.startsWith("driveos://"));
    assert.equal(links.length, 3);
    assert.match(text(tree), /Computer: Studio Mac · Drive: Volume A/);
    assert.match(text(tree), /Computer: Edit Mac · Drive: Volume B/);
    assert.equal(new URL(links[0].props.href).searchParams.get("machine"), "machine-a");
    assert.equal(new URL(links[1].props.href).searchParams.get("machine"), "machine-b");
    assert.equal(new URL(links[0].props.href).searchParams.get("path"), cluster.locations[0].path);
    assert.equal([...nodes(tree)].filter(node => node.type === "button" && text(node) === "Copy path").length, 3);
    assert.deepEqual(ui.calls, []);
  });
}

test("search, match, risk and location filters use the scoped collection", () => {
  const exact = group(),
    likely = group({
      id: "likely",
      name: "Review clip",
      kind: "likely",
      risk: "review",
      project: "project-one",
      locations: [
        { path: "/synthetic/cloud/review.mov", drive: "cloud", role: "review" },
      ],
    });
  const ui = harness([exact, likely]);
  field(ui.render(), "Search duplicate groups").props.onChange({
    target: { value: "volumeB" },
  });
  assert.match(text(ui.render()), /1 matching group/);
  field(ui.render(), "Search duplicate groups").props.onChange({
    target: { value: "" },
  });
  field(ui.render(), "Filter duplicate match").props.onChange({
    target: { value: "likely" },
  });
  assert.match(text(ui.render()), /1 matching group/);
  field(ui.render(), "Filter duplicate risk").props.onChange({
    target: { value: "danger" },
  });
  assert.match(text(ui.render()), /No groups match these filters/);
  button(ui.render(), "Clear filters").props.onClick();
  ui.db.driveById.cloud = { name: "Cloud", tier: "cloud", status: "online" };
  field(ui.render(), "Filter duplicate location").props.onChange({
    target: { value: "cloud" },
  });
  assert.match(text(ui.render()), /1 matching group/);
  assert.doesNotMatch(text(ui.render()), /Synthetic clip.mov/);
  assert.deepEqual(ui.calls, []);
});

test("likely and protected UNKNOWN copies explain review-only state and cannot be selected", async () => {
  const g = group({ kind: "likely", risk: "review" });
  g.locations[1] = {
    ...g.locations[1],
    role: "review",
    tag: "Protected UNKNOWN",
  };
  g.locations[2].role = "review";
  const ui = harness([g]);
  const tree = expandCard(ui);
  assert.match(text(tree), /complete contents have not been verified/);
  assert.match(text(tree), /unknown classification does not remove protection/);
  assert.match(text(tree), /Full-file SHA-256 verification is required/);
  assert.equal(checkboxes(tree).length, 0);
  assert.equal(button(tree, "Review quarantine").props.disabled, true);
  button(tree, "Review quarantine").props.onClick();
  assert.equal(
    [...nodes(ui.render())].some((node) => node.type === "dialog"),
    false,
  );
  assert.deepEqual(ui.calls, []);
});

test("read-only and globally busy roles cannot invoke mutations even through disabled event closures", async () => {
  for (const overrides of [{ canRequest: false }, { actionBusy: true }]) {
    const ui = harness([group()], overrides);
    let scans = 0;
    ui.props.requestAnalysis = async () => {
      scans++;
    };
    const tree = expandCard(ui);
    for (const label of ["Ignore", "Intentional", "Review quarantine"]) {
      assert.equal(button(tree, label).props.disabled, true);
      await button(tree, label).props.onClick();
    }
    await button(
      tree,
      overrides.actionBusy ? "Requesting…" : "Refresh analysis",
    ).props.onClick();
    assert.equal(scans, 0);
    assert.deepEqual(ui.calls, []);
  }
});

test("exact matches still exclude their protected and recommended-keep locations", () => {
  const g = group();
  g.locations[1] = {
    ...g.locations[1],
    role: "review",
    tag: "Protected UNKNOWN",
  };
  const ui = harness([g]);
  const tree = expandCard(ui);
  assert.equal(checkboxes(tree).length, 1);
  assert.equal(
    checkboxes(tree)[0].props["aria-label"],
    `Select ${g.locations[2].path} for quarantine`,
  );
  assert.match(text(tree), /Recommended keep.*Retained in place/);
});

test("an exact unprotected copy requires an explicit checkbox approval and retains its keep copy", async () => {
  const ui = harness([group()]);
  const approval = openApproval(ui);
  assert.match(text(approval), /KEEP COPY.*volumeA\/clip.mov/);
  assert.equal(button(approval, "Move to Quarantine").props.disabled, true);
  await button(approval, "Move to Quarantine").props.onClick();
  assert.deepEqual(ui.calls, []);
  approve(ui);
  await button(dialog(ui.render()), "Move to Quarantine").props.onClick();
  assert.deepEqual(ui.calls, [
    {
      name: "cleanup.queueQuarantine",
      args: { fileIds: ["copy-one"], clusterId: "group-one" },
    },
  ]);
  assert.match(text(ui.render()), /Awaiting job update/);
  assert.doesNotMatch(text(ui.render()), /Quarantine completed/);
});

test("approval snapshots do not silently expand when the background selection changes", async () => {
  const ui = harness([group()]);
  openApproval(ui);
  select(ui, "copy-two");
  approve(ui);
  assert.doesNotMatch(text(dialog(ui.render())), /other\/clip.mov/);
  await button(dialog(ui.render()), "Move to Quarantine").props.onClick();
  assert.deepEqual(ui.calls[0].args.fileIds, ["copy-one"]);
});

test("a changed path or protected group fails closed inside the still-open approval dialog", async () => {
  for (const change of [
    (g) => {
      g.locations[1].path = "/synthetic/changed.mov";
    },
    (g) => {
      g.risk = "danger";
    },
  ]) {
    const g = group(),
      ui = harness([g]);
    openApproval(ui);
    approve(ui);
    change(g);
    await button(dialog(ui.render()), "Move to Quarantine").props.onClick();
    const alert = find(
      dialog(ui.render()),
      (node) => node.props.role === "alert",
      "inline approval error",
    );
    assert.match(text(alert), /group changed/);
    assert.deepEqual(ui.calls, []);
  }
});

test("backend errors stay inside approval and a request cannot be submitted twice while pending", async () => {
  const ui = harness([group()]);
  let reject;
  ui.transport(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  openApproval(ui);
  approve(ui);
  const action = button(dialog(ui.render()), "Move to Quarantine").props
    .onClick;
  const first = action();
  await action();
  assert.equal(ui.calls.length, 1);
  reject({ data: "The keep copy is no longer available." });
  await first;
  const alert = find(
    dialog(ui.render()),
    (node) => node.props.role === "alert",
    "inline server rejection",
  );
  assert.match(text(alert), /keep copy is no longer available/);
  assert.equal(ui.notices.length, 0);
});

test("permission revocation also blocks a previously captured approval callback", async () => {
  const ui = harness([group()]);
  openApproval(ui);
  approve(ui);
  const action = button(dialog(ui.render()), "Move to Quarantine").props
    .onClick;
  ui.props.canRequest = false;
  ui.render();
  await action();
  assert.equal(
    button(dialog(ui.render()), "Move to Quarantine").props.disabled,
    true,
  );
  assert.deepEqual(ui.calls, []);
});

test("Ignore and Intentional only patch status after clicks and never queue a file move", async () => {
  const ui = harness([group()]);
  assert.deepEqual(ui.calls, []);
  await button(ui.render(), "Ignore").props.onClick();
  await button(ui.render(), "Intentional").props.onClick();
  assert.deepEqual(
    ui.calls.map((call) => call.args),
    [
      { clusterId: "group-one", status: "ignored" },
      { clusterId: "group-one", status: "resolved" },
    ],
  );
  assert.ok(ui.calls.every((call) => call.name === "duplicates.updateStatus"));
  assert.ok(
    ui.notices.every((notice) => /No files were changed/.test(notice[0])),
  );
});

test("queued receipts survive disappearing open groups and only complete with every known job", async () => {
  const ui = harness([group()]);
  ui.transport(async () => ({ queued: 1, jobIds: ["job-one", "job-two"] }));
  openApproval(ui);
  approve(ui);
  await button(dialog(ui.render()), "Move to Quarantine").props.onClick();
  ui.db.duplicates = [];
  ui.db.jobs = [{ _id: "job-one", status: "completed" }];
  assert.match(text(ui.render()), /Awaiting job update/);
  assert.doesNotMatch(text(ui.render()), /Quarantine completed/);
  ui.db.jobs.push({ _id: "job-two", status: "running" });
  assert.match(text(ui.render()), /Agent reported running/);
  ui.db.jobs[1].status = "completed";
  assert.match(text(ui.render()), /Quarantine completed/);
  button(ui.render(), "View Quarantine").props.onClick();
  assert.deepEqual(ui.destinations, ["quarantine"]);
  ui.db.jobs[1].status = "failed";
  assert.match(text(ui.render()), /Needs attention/);
  assert.doesNotMatch(text(ui.render()), /Quarantine completed/);
});

test("analysis errors remain visible and duplicate requests are guarded", async () => {
  const ui = harness();
  let reject,
    count = 0;
  ui.props.requestAnalysis = () => {
    count++;
    return new Promise((_resolve, fail) => {
      reject = fail;
    });
  };
  const action = button(ui.render(), "Refresh analysis").props.onClick;
  const first = action();
  await action();
  assert.equal(count, 1);
  assert.equal(button(ui.render(), "Requesting…").props.disabled, true);
  reject(new Error("Analysis is unavailable."));
  await first;
  assert.match(
    text(
      find(
        ui.render(),
        (node) => node.props.role === "alert",
        "analysis error",
      ),
    ),
    /Analysis is unavailable/,
  );
});

test("cancelled or partial job receipts never become completed moves", async () => {
  const ui = harness([group()]);
  openApproval(ui);
  approve(ui);
  await button(dialog(ui.render()), "Move to Quarantine").props.onClick();
  ui.db.jobs = [{ _id: "job-one", status: "cancelled" }];
  assert.match(text(ui.render()), /Request cancelled/);
  assert.doesNotMatch(text(ui.render()), /Quarantine completed/);
  ui.db.jobs = [
    { _id: "job-one", status: "completed", result: { partial: true } },
  ];
  assert.match(text(ui.render()), /Needs attention/);
  assert.doesNotMatch(text(ui.render()), /Quarantine completed/);
});
