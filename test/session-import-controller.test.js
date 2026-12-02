import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { createSessionImportController } from "../web/assets/controllers/session-import-controller.js";

const sessions = [
  { sourceId: "one", title: "修复列表", cwd: "/projects/alpha", status: "supported" },
  { sourceId: "two", title: "Review notes", cwd: "/projects/beta", status: "unknown", archived: true },
  { sourceId: "blocked", title: "旧格式", status: "unsupported-required-format", reason: "缺少完整历史" }
];
const groupedSession = (overrides = {}) => ({
  sourceId: "opaque-current",
  logicalId: "logical-alpha",
  currentSourceId: "opaque-current",
  selectionState: "current",
  title: "Same title",
  cwd: "/projects/alpha",
  status: "supported",
  versionCount: 2,
  versions: [
    { sourceId: "opaque-current", status: "supported", updatedAt: "2026-01-01T00:00:00Z" },
    { sourceId: "opaque-history", status: "supported", updatedAt: "2026-02-01T00:00:00Z", archived: true }
  ],
  ...overrides
});
const settle = () => new Promise((resolve) => setImmediate(resolve));
function chooseVersion(f, sourceId) {
  const select = f.$("[data-import-version]");
  select.value = sourceId;
  select.dispatchEvent(new f.window.Event("change", { bubbles: true }));
}
function importRequest(discovery, captured = []) {
  return async (path, body) => {
    if (path.startsWith("/api/session-import/discover")) return { sessions: discovery(path), roots: [] };
    if (path.endsWith("preview")) {
      captured.push(body);
      return { status: "supported", sourceHandle: "handle" };
    }
    if (path.endsWith("prepare")) return { importId: "import" };
    if (path.endsWith("commit")) return { state: "committed", taskId: "task" };
    throw new Error(`Unexpected ${path}`);
  };
}
function fixture(t, request = async () => ({ sessions, roots: [] }), actions = {}) {
  const { window, document } = parseHTML("<html><body><button id='trigger'>Import</button></body></html>");
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window, document });
  window.HTMLElement.prototype.getClientRects = () => [];
  // linkedom has a read-only select value; supply the browser setter for this fixture.
  Object.defineProperty(window.HTMLSelectElement.prototype, "value", {
    configurable: true,
    get() {
      return this.querySelector("option[selected]")?.value ?? this.querySelector("option")?.value ?? "";
    },
    set(value) {
      for (const option of this.querySelectorAll("option")) option.removeAttribute("selected");
      [...this.querySelectorAll("option")]
        .find((option) => option.value === value)
        ?.setAttribute("selected", "");
    }
  });
  const calls = [],
    opened = [];
  const $ = (selector) => document.querySelector(selector);
  const controller = createSessionImportController({
    trigger: $("#trigger"),
    api: async (path, options) => {
      const body = options?.body ? JSON.parse(options.body) : undefined;
      calls.push({ path, body });
      return request(path, body);
    },
    getContext: () => ({
      model: "test/model",
      workspaceRoot: "/fixture",
      projects: [{ projectId: "target", projectName: "Destination" }]
    }),
    refresh: async () => {},
    openTask: async (id) => opened.push(id),
    ...actions
  });
  t.after(() => {
    $("[data-import-close]")?.click();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  const select = (index) => {
    const input = $("[data-import-list]").querySelectorAll("[data-import-session-check]")[index];
    input.checked = true;
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
  };
  return { $, calls, opened, controller, select, window };
}

test("opening discovers automatically; filter and checkboxes require no source paths", async (t) => {
  const f = fixture(t);
  f.controller.open();
  await settle();
  assert.deepEqual(f.calls, [{ path: "/api/session-import/discover", body: undefined }]);
  assert.equal(f.$("[data-import-paths]"), null);
  assert.equal(f.$("[data-import-self-contained]"), null);
  const checks = f.$("[data-import-list]").querySelectorAll("[data-import-session-check]");
  assert.equal(checks.length, 3);
  assert.equal(checks[0].disabled, false);
  assert.equal(checks[1].disabled, false);
  assert.equal(checks[2].disabled, true);
  assert.match(f.$("[data-import-list]").textContent, /缺少完整历史/);
  f.$("[data-import-search]").value = "beta";
  f.$("[data-import-search]").dispatchEvent(new f.window.Event("input"));
  assert.equal(f.$("[data-import-list]").children.length, 1);
  f.$("[data-import-select-all]").click();
  assert.equal(f.$("[data-import-start]").disabled, false);
  assert.match(f.$("[data-import-start]").textContent, /\(1\)/);
  f.$("[data-import-search]").value = "";
  f.$("[data-import-search]").dispatchEvent(new f.window.Event("input"));
  assert.equal(f.$("[data-import-list]").querySelectorAll("[data-import-session-check][checked]").length, 1);
  assert.equal(f.$("[data-import-session-check]").hasAttribute("checked"), false);
  f.$("[data-import-search]").value = "beta";
  f.$("[data-import-search]").dispatchEvent(new f.window.Event("input"));
  f.$("[data-import-refresh]").click();
  await settle();
  assert.equal(f.$("[data-import-session-check]").hasAttribute("checked"), true);
  assert.equal(f.calls.length, 2);
});

test("large reports fetch the next page on demand and expand record bodies separately", async (t) => {
  const protocol = importRequest(() => [sessions[0]]);
  const f = fixture(t, async (path, body) => {
    if (path.endsWith("/report")) return { recordCount: 2, journal: { state: "committed" } };
    if (path.endsWith("/detail"))
      return { records: [{ id: "first", kind: "message", raw: { text: "FIRST BODY" } }], nextOffset: 1 };
    if (path.endsWith("/detail?offset=1"))
      return { records: [{ id: "second", kind: "message", raw: { text: "SECOND BODY" } }] };
    return protocol(path, body);
  });
  f.controller.open();
  await settle();
  f.select(0);
  f.$("[data-import-start]").click();
  await settle();
  [...f.$("[data-import-list]").querySelectorAll("button")]
    .find((button) => button.textContent === "质量报告")
    .click();
  await settle();
  const target = f.$("[data-import-report]");
  const history = target.querySelectorAll("details")[1];
  history.open = true;
  history.dispatchEvent(new f.window.Event("toggle"));
  await settle();
  const cards = () => [...history.children].filter((child) => child.localName === "details");
  assert.deepEqual(
    cards().map((card) => card.querySelector("summary").textContent),
    ["first · message"]
  );
  assert.equal(history.querySelector("pre"), null);
  history.querySelector("button").click();
  await settle();
  assert.deepEqual(
    cards().map((card) => card.querySelector("summary").textContent),
    ["first · message", "second · message"]
  );
  assert.equal(history.querySelector("button").hidden, true);
  const second = cards()[1];
  second.open = true;
  second.dispatchEvent(new f.window.Event("toggle"));
  assert.match(second.querySelector("pre").textContent, /SECOND BODY/);
});

for (const persisted of [
  { state: "committed", taskId: "deleted" },
  { state: "missing", taskId: "deleted", error: "之前导入的会话已删除，可以重新导入" },
  { state: "committed", taskId: "deleted", error: "Committed imported Task is missing" },
  { state: "committed", taskId: "deleted", error: { message: "Committed imported Task is missing" } }
]) {
  test(`failed commit with ${persisted.state} status and error stays retryable`, async (t) => {
    let attempts = 0;
    const f = fixture(t, async (path) => {
      if (path.endsWith("discover")) return { sessions: [sessions[0]], roots: [] };
      if (path.endsWith("preview")) return { status: "supported", sourceHandle: "handle" };
      if (path.endsWith("prepare")) return { importId: `operation-${++attempts}` };
      if (path.endsWith("commit")) {
        if (attempts === 1) throw new Error("Committed imported Task is missing");
        return { state: "committed", taskId: "replacement" };
      }
      if (path.endsWith("status")) return persisted;
      throw new Error(`Unexpected ${path}`);
    });
    f.controller.open();
    await settle();
    f.select(0);
    f.$("[data-import-start]").click();
    await settle();
    assert.equal(f.$("[data-import-session-check]").disabled, false);
    assert.equal(f.$("[data-import-start]").disabled, false);
    assert.match(f.$("[data-import-status]").textContent, /^0 个已导入 · 1 个失败或受阻/);
    assert.equal(
      [...f.$("[data-import-list]").querySelectorAll("button")].some((b) => b.textContent === "打开并续接"),
      false
    );
    assert.match(f.$(".session-import-summary").textContent, /missing|已删除/);
    f.$("[data-import-start]").click();
    await settle();
    assert.equal(attempts, 2);
    assert.match(f.$("[data-import-status]").textContent, /^1 个已导入 · 0 个失败或受阻/);
  });
}

for (const result of [
  { state: "missing", taskId: "deleted", error: "之前导入的会话已删除，可以重新导入" },
  { state: "committed", taskId: "deleted", error: "Committed imported Task is missing" },
  { state: "committed", error: { message: "Task unavailable" } }
]) {
  test(`direct commit ${result.state} with error cannot offer a missing Task`, async (t) => {
    const f = fixture(t, async (path) => {
      if (path.endsWith("discover")) return { sessions: [sessions[0]], roots: [] };
      if (path.endsWith("preview")) return { status: "supported", sourceHandle: "handle" };
      if (path.endsWith("prepare")) return { importId: "operation" };
      if (path.endsWith("commit")) return result;
      throw new Error(`Unexpected ${path}`);
    });
    f.controller.open();
    await settle();
    f.select(0);
    f.$("[data-import-start]").click();
    await settle();
    assert.equal(f.$("[data-import-start]").disabled, false);
    assert.equal(f.$("[data-import-session-check]").disabled, false);
    assert.match(f.$("[data-import-status]").textContent, /^0 个已导入 · 1 个失败或受阻/);
    assert.equal(
      [...f.$("[data-import-list]").querySelectorAll("button")].some((b) => b.textContent === "打开并续接"),
      false
    );
  });
}

for (const recovery of ["existing", "lost-response", "unavailable-status"]) {
  test(`${recovery} preserves only verified successful imports`, async (t) => {
    const committed = { state: "committed", taskId: "existing-task" };
    const f = fixture(t, async (path) => {
      if (path.endsWith("discover")) return { sessions: [sessions[0]], roots: [] };
      if (path.endsWith("preview")) return { status: "supported", sourceHandle: "handle" };
      if (path.endsWith("prepare")) return { ...committed, importId: "existing-operation" };
      if (path.endsWith("commit")) {
        if (recovery !== "existing") throw new Error("Lost commit response");
        return committed;
      }
      if (path.endsWith("status")) {
        if (recovery === "unavailable-status") throw new Error("Status unavailable");
        return committed;
      }
      throw new Error(`Unexpected ${path}`);
    });
    f.controller.open();
    await settle();
    f.select(0);
    f.$("[data-import-start]").click();
    await settle();
    const open = [...f.$("[data-import-list]").querySelectorAll("button")].find(
      (b) => b.textContent === "打开并续接"
    );
    if (recovery === "unavailable-status") {
      assert.equal(open, undefined);
      assert.equal(f.$("[data-import-start]").disabled, false);
      assert.match(f.$("[data-import-status]").textContent, /^0 个已导入 · 1 个失败或受阻/);
      assert.match(f.$(".session-import-summary").textContent, /Lost commit response/);
    } else {
      assert.equal(f.$("[data-import-session-check]").disabled, true);
      assert.match(f.$("[data-import-status]").textContent, /^1 个已导入 · 0 个失败或受阻/);
      assert.doesNotMatch(f.$(".session-import-summary").textContent, /Lost commit response/);
      open.click();
      await settle();
      assert.deepEqual(f.opened, ["existing-task"]);
    }
  });
}

for (const action of ["refresh", "reopen"]) {
  test(`${action} revalidates committed target instead of retaining stale row`, async (t) => {
    let deleted = false;
    const f = fixture(t, async (path) => {
      if (path.endsWith("discover"))
        return { sessions: [groupedSession({ title: deleted ? "Updated title" : "Original" })], roots: [] };
      if (path.endsWith("preview")) return { status: "supported", sourceHandle: "handle" };
      if (path.endsWith("prepare")) return { importId: "operation" };
      if (path.endsWith("commit") || path.endsWith("status"))
        return deleted
          ? { state: "missing", taskId: "deleted", error: "之前导入的会话已删除，可以重新导入" }
          : { state: "committed", taskId: "task" };
      throw new Error(`Unexpected ${path}`);
    });
    f.controller.open();
    await settle();
    f.select(0);
    f.$("[data-import-start]").click();
    await settle();
    deleted = true;
    if (action === "refresh") f.$("[data-import-refresh]").click();
    else {
      f.$("[data-import-close]").click();
      f.controller.open();
    }
    await settle();
    assert.equal(f.$("[data-import-status]").textContent, "");
    assert.equal(f.$(".session-import-name").textContent, "Updated title");
    assert.equal(f.$("[data-import-session-check]").disabled, false);
    assert.equal(f.$("[data-import-version]").disabled, false);
    assert.match(f.$(".session-import-state").textContent, /可重新导入/);
    assert.equal(
      [...f.$("[data-import-list]").querySelectorAll("button")].some((b) => b.textContent === "打开并续接"),
      false
    );
    assert.ok(f.calls.some((call) => call.path === "/api/session-import/operation/status"));
  });
}

test("deleted imports prepare a replacement using the retained destination and newly chosen source", async (t) => {
  let deleted = false,
    preparations = 0;
  const f = fixture(t, async (path, body) => {
    if (path.endsWith("discover")) return { sessions: [groupedSession()], roots: [] };
    if (path.endsWith("preview")) return { status: "supported", sourceHandle: `handle-${body.sourceId}` };
    if (path.endsWith("prepare")) return { importId: `operation-${++preparations}` };
    if (path.endsWith("status"))
      return deleted
        ? { state: "missing", error: "之前导入的会话已删除，可以重新导入" }
        : { state: "committed", taskId: "old-task" };
    if (path.endsWith("commit"))
      return { state: "committed", taskId: preparations === 1 ? "old-task" : "replacement-task" };
    throw new Error(`Unexpected ${path}`);
  });
  f.controller.open();
  await settle();
  f.$("[data-import-project]").value = "target";
  f.select(0);
  f.$("[data-import-start]").click();
  await settle();
  deleted = true;
  f.$("[data-import-close]").click();
  f.controller.open();
  await settle();
  assert.equal(f.$("[data-import-project]").value, "target");
  assert.equal(f.$("[data-import-session-check]").disabled, false);
  assert.equal(f.$("[data-import-version]").disabled, false);
  assert.equal(f.$("[data-import-list]").textContent.includes("打开并续接"), false);
  chooseVersion(f, "opaque-history");
  f.$("[data-import-start]").click();
  await settle();
  assert.equal(preparations, 2);
  const prepare = f.calls.filter(({ path }) => path.endsWith("prepare"));
  assert.deepEqual(
    prepare.map(({ body }) => body.projectId),
    ["target", "target"]
  );
  assert.deepEqual(
    prepare.map(({ body }) => body.sourceHandle),
    ["handle-opaque-current", "handle-opaque-history"]
  );
  assert.deepEqual(
    f.calls.filter(({ path }) => path.endsWith("commit")).map(({ path }) => path),
    ["/api/session-import/operation-1/commit", "/api/session-import/operation-2/commit"]
  );
  assert.deepEqual(f.calls.filter(({ path }) => path.endsWith("preview")).at(-1).body, {
    sourceId: "opaque-history",
    consent: true,
    explicitVersion: true
  });
  assert.match(f.$("[data-import-status]").textContent, /^1 个已导入 · 0 个失败或受阻/);
  assert.deepEqual(f.opened, []);
  [...f.$("[data-import-list]").querySelectorAll("button")]
    .find((button) => button.textContent === "打开并续接")
    .click();
  await settle();
  assert.deepEqual(f.opened, ["replacement-task"]);
});

test("an old source open action cannot navigate after refreshed discovery marks its imported task missing", async (t) => {
  let deleted = false,
    finishRefresh;
  const f = fixture(
    t,
    async (path) => {
      if (path.endsWith("discover")) return { sessions: [groupedSession()], roots: [] };
      if (path.endsWith("preview")) return { status: "supported", sourceHandle: "handle" };
      if (path.endsWith("prepare")) return { importId: "operation" };
      if (path.endsWith("commit")) return { state: "committed", taskId: "deleted-task" };
      if (path.endsWith("status"))
        return deleted
          ? { state: "missing", error: "已删除" }
          : { state: "committed", taskId: "deleted-task" };
      throw new Error(`Unexpected ${path}`);
    },
    {
      refresh: () =>
        deleted
          ? new Promise((resolve) => {
              finishRefresh = resolve;
            })
          : Promise.resolve()
    }
  );
  f.controller.open();
  await settle();
  f.select(0);
  f.$("[data-import-start]").click();
  await settle();
  deleted = true;
  const oldOpen = [...f.$("[data-import-list]").querySelectorAll("button")].find(
    (button) => button.textContent === "打开并续接"
  );
  oldOpen.click();
  await settle();
  f.$("[data-import-refresh]").click();
  await settle();
  assert.match(f.$(".session-import-state").textContent, /可重新导入/);
  finishRefresh();
  await settle();
  assert.deepEqual(f.opened, []);
  assert.equal(f.$("[data-import-session-check]").disabled, false);
});

test("one import action previews trusted IDs, saves selected history, and only explicitly opens", async (t) => {
  const f = fixture(t, async (path) => {
    if (path.endsWith("discover")) return { sessions, roots: [] };
    if (path.endsWith("preview"))
      return { status: "supported", sourceHandle: "trusted", revision: "r1", workspaceRoot: "/fixture" };
    if (path.endsWith("prepare")) return { importId: "i1" };
    if (path.endsWith("commit")) return { state: "committed", taskId: "task1" };
    throw new Error(`Unexpected ${path}`);
  });
  f.controller.open();
  await settle();
  f.select(1);
  f.$("[data-import-start]").click();
  await settle();
  assert.deepEqual(
    f.calls.map((call) => call.path),
    [
      "/api/session-import/discover",
      "/api/session-import/preview",
      "/api/session-import/prepare",
      "/api/session-import/i1/commit"
    ]
  );
  assert.deepEqual(f.calls[1].body, { sourceId: "two", consent: true });
  assert.equal(f.calls[2].body.sourceHandle, "trusted");
  assert.equal(f.calls[2].body.projectAssignment, "source");
  assert.equal("projectId" in f.calls[2].body, false);
  assert.deepEqual(f.opened, []);
  const open = [...f.$("[data-import-list]").querySelectorAll("button")].find(
    (button) => button.textContent === "打开并续接"
  );
  open.click();
  await settle();
  assert.deepEqual(f.opened, ["task1"]);
});

for (const destination of ["", "target"]) {
  test(`explicit destination '${destination || "current workspace"}' overrides source assignment and persists on reopening`, async (t) => {
    const f = fixture(t, async (path) => {
      if (path.endsWith("discover")) return { sessions, roots: [] };
      if (path.endsWith("preview")) return { status: "supported", sourceHandle: "trusted" };
      if (path.endsWith("prepare")) return { importId: "i" };
      if (path.endsWith("commit")) return { state: "committed", taskId: "task" };
      throw new Error(`Unexpected ${path}`);
    });
    f.controller.open();
    await settle();
    assert.equal(f.$("[data-import-project]").value, "source");
    f.$("[data-import-project]").value = destination;
    f.$("[data-import-close]").click();
    f.controller.open();
    await settle();
    assert.equal(f.$("[data-import-project]").value, destination);
    f.select(0);
    f.$("[data-import-start]").click();
    await settle();
    const body = f.calls.find((call) => call.path.endsWith("prepare")).body;
    assert.equal(body.projectId, destination || undefined);
    assert.equal("projectAssignment" in body, false);
    assert.deepEqual(f.opened, []);
  });
}

test("discovery failure can refresh; unsupported preview never prepares", async (t) => {
  let scans = 0;
  const f = fixture(t, async (path) => {
    if (path.endsWith("discover")) {
      if (++scans === 1) throw new Error("temporary error");
      return { sessions, roots: [], truncated: true };
    }
    if (path.endsWith("preview"))
      return {
        status: "unsupported-required-format",
        blockers: [
          { code: "legacy-compaction", detail: "Absent/null replacement_history needs reconstruction" },
          { code: "rollback", detail: "Rollback needs checkpoint segmentation" }
        ]
      };
    throw new Error(`Unexpected ${path}`);
  });
  f.controller.open();
  await settle();
  assert.match(f.$("[data-import-discovery]").textContent, /temporary error/);
  f.$("[data-import-refresh]").click();
  await settle();
  assert.match(f.$("[data-import-discovery]").textContent, /扫描上限/);
  f.select(0);
  f.$("[data-import-start]").click();
  await settle();
  assert.equal(
    f.calls.some((call) => call.path.endsWith("prepare")),
    false
  );
  assert.match(f.$("[data-import-list]").textContent, /缺少可还原的完整历史/);
  assert.match(f.$("[data-import-list]").textContent, /历史回退/);
  assert.match(f.$(".session-import-summary").title, /replacement_history/);
});

test("projects use full source cwd, with separate same-name groups and an unassigned fallback", async (t) => {
  const grouped = [
    ...sessions,
    { sourceId: "three", title: "Another alpha", cwd: "/other/alpha", status: "supported" },
    { sourceId: "four", title: "More alpha", cwd: "/projects/alpha", status: "supported" }
  ];
  const f = fixture(t, async () => ({ sessions: grouped, roots: [] }));
  f.controller.open();
  await settle();
  const groups = [...f.$("[data-import-list]").children];
  assert.equal(groups.length, 4);
  assert.deepEqual(
    groups.map((group) => group.querySelector(".session-import-project-name").textContent),
    ["alpha", "beta", "未关联项目", "alpha"]
  );
  assert.equal(groups[0].querySelector(".session-import-project-name").title, "/projects/alpha");
  assert.equal(groups[3].querySelector(".session-import-project-name").title, "/other/alpha");
  assert.equal(groups[0].querySelectorAll("[data-import-session-check]").length, 2);
  assert.match(groups[0].querySelector(".session-import-project-count").textContent, /2/);
  f.select(0);
  assert.equal(groups[0].querySelector("[data-import-group-check]").indeterminate, true);
  groups[0].querySelector("[data-import-group-toggle]").click();
  assert.equal(groups[0].querySelector("ul").hidden, true);
  f.$("[data-import-refresh]").click();
  await settle();
  assert.equal(f.$(".session-import-project-sessions").hidden, true);
  assert.equal(f.$("[data-import-group-check]").indeterminate, true);
});

test("historical cwd whitespace remains part of project identity", async (t) => {
  const f = fixture(t, async () => ({
    sessions: [
      { sourceId: "one", title: "One", cwd: "/projects/a  b", status: "supported" },
      { sourceId: "two", title: "Two", cwd: "/projects/a b", status: "supported" }
    ],
    roots: []
  }));
  f.controller.open();
  await settle();
  assert.deepEqual(
    [...f.$("[data-import-list]").querySelectorAll(".session-import-project-name")].map((name) => name.title),
    ["/projects/a  b", "/projects/a b"]
  );
});

test("group selection affects only eligible filtered sessions and keeps hidden selections", async (t) => {
  const grouped = [
    { sourceId: "a", title: "match first", cwd: "/projects/alpha", status: "supported" },
    { sourceId: "b", title: "hidden second", cwd: "/projects/alpha", status: "supported" },
    { sourceId: "c", title: "match blocked", cwd: "/projects/alpha", status: "unsupported-required-format" }
  ];
  const f = fixture(t, async () => ({ sessions: grouped, roots: [] }));
  const search = (query) => {
    f.$("[data-import-search]").value = query;
    f.$("[data-import-search]").dispatchEvent(new f.window.Event("input"));
  };
  f.controller.open();
  await settle();
  search("match");
  const check = f.$("[data-import-group-check]");
  check.checked = true;
  check.dispatchEvent(new f.window.Event("change"));
  assert.equal(f.$("[data-import-group-check]").checked, true);
  assert.match(f.$("[data-import-start]").textContent, /\(1\)/);
  search("");
  assert.equal(f.$("[data-import-group-check]").indeterminate, true);
  assert.deepEqual(
    [...f.$("[data-import-list]").querySelectorAll("[data-import-session-check]")].map((input) =>
      input.hasAttribute("checked")
    ),
    [true, false, false]
  );
  search("hidden");
  f.$("[data-import-select-all]").click();
  assert.match(f.$("[data-import-start]").textContent, /\(2\)/);
  search("match");
  f.$("[data-import-select-all]").click();
  assert.match(f.$("[data-import-start]").textContent, /\(1\)/);
  search("blocked");
  assert.equal(f.$("[data-import-group-check]").disabled, true);
  assert.equal(f.$("[data-import-select-all]").disabled, true);
  search("absent");
  assert.equal(f.$("[data-import-empty]").hidden, false);
  assert.equal(f.$("[data-import-select-all]").disabled, true);
});

test("cancel during preview leaves remaining sessions untouched", async (t) => {
  let resolvePreview;
  const f = fixture(t, async (path) => {
    if (path.endsWith("discover")) return { sessions, roots: [] };
    if (path.endsWith("preview"))
      return new Promise((resolve) => {
        resolvePreview = resolve;
      });
    throw new Error(`Unexpected ${path}`);
  });
  f.controller.open();
  await settle();
  f.$("[data-import-select-all]").click();
  f.$("[data-import-start]").click();
  f.$("[data-import-cancel]").click();
  resolvePreview({ status: "supported", sourceHandle: "trusted" });
  await settle();
  assert.equal(f.calls.filter((call) => call.path.endsWith("preview")).length, 1);
  assert.equal(
    f.calls.some((call) => call.path.endsWith("prepare")),
    false
  );
  assert.match(f.$("[data-import-status]").textContent, /已停止/);
});

test("grouped discovery renders one logical row with collapsed historical snapshots", async (t) => {
  const f = fixture(
    t,
    importRequest(() => [groupedSession()])
  );
  f.controller.open();
  await settle();
  assert.equal(f.$("[data-import-list]").querySelectorAll(".session-import-row").length, 1);
  assert.match(f.$("[data-import-discovery]").textContent, /1 个会话/);
  assert.equal(f.$(".session-import-versions").open, false);
  assert.equal(f.$("[data-import-version]").value, "opaque-current");
  assert.equal(f.$("[data-import-session-check]").disabled, false);
  assert.equal(f.$("[data-import-paths]"), null);
});

test("default preview uses authoritative current even when a historical snapshot is newer", async (t) => {
  const captured = [];
  const f = fixture(
    t,
    importRequest(() => [groupedSession()], captured)
  );
  f.controller.open();
  await settle();
  f.select(0);
  f.$("[data-import-start]").click();
  await settle();
  assert.deepEqual(captured, [{ sourceId: "opaque-current", consent: true }]);
});

test("explicit historical version preview uses only opaque ID and explicitVersion consent", async (t) => {
  const captured = [];
  const f = fixture(
    t,
    importRequest(() => [groupedSession()], captured)
  );
  f.controller.open();
  await settle();
  chooseVersion(f, "opaque-history");
  assert.equal(f.$("[data-import-start]").disabled, false);
  f.$("[data-import-start]").click();
  await settle();
  assert.deepEqual(captured, [{ sourceId: "opaque-history", consent: true, explicitVersion: true }]);
  assert.deepEqual(f.opened, []);
});

for (const selectionState of ["unresolved", "missing-current"]) {
  test(`${selectionState} requires explicit version choice and never selects representative by default`, async (t) => {
    const captured = [];
    const f = fixture(
      t,
      importRequest(() => [groupedSession({ selectionState, currentSourceId: undefined })], captured)
    );
    f.controller.open();
    await settle();
    assert.match(f.$(".session-import-state").textContent, /请选择版本/);
    assert.equal(f.$("[data-import-version]").value, "");
    assert.equal(f.$("[data-import-session-check]").disabled, true);
    f.$("[data-import-select-all]").click();
    assert.equal(f.$("[data-import-start]").disabled, true);
    chooseVersion(f, "opaque-current");
    assert.equal(f.$("[data-import-session-check]").disabled, false);
    f.$("[data-import-start]").click();
    await settle();
    assert.deepEqual(captured, [{ sourceId: "opaque-current", consent: true, explicitVersion: true }]);
  });
}

test("switching back to current clears explicit historical consent", async (t) => {
  const captured = [];
  const f = fixture(
    t,
    importRequest(() => [groupedSession()], captured)
  );
  f.controller.open();
  await settle();
  chooseVersion(f, "opaque-history");
  chooseVersion(f, "opaque-current");
  f.$("[data-import-start]").click();
  await settle();
  assert.deepEqual(captured, [{ sourceId: "opaque-current", consent: true }]);
});

test("refresh keeps explicit history and logical selection when current is unchanged", async (t) => {
  const f = fixture(
    t,
    importRequest(() => [groupedSession()])
  );
  f.controller.open();
  await settle();
  chooseVersion(f, "opaque-history");
  f.$("[data-import-refresh]").click();
  await settle();
  assert.equal(f.$("[data-import-version]").value, "opaque-history");
  assert.equal(f.$("[data-import-session-check]").hasAttribute("checked"), true);
});

test("refresh changed current reassigns candidate and resets stale explicit selection", async (t) => {
  let session = groupedSession();
  const captured = [];
  const f = fixture(
    t,
    importRequest(() => [session], captured)
  );
  f.controller.open();
  await settle();
  chooseVersion(f, "opaque-history");
  session = groupedSession({
    sourceId: "opaque-new",
    currentSourceId: "opaque-new",
    versions: [{ sourceId: "opaque-new", status: "supported" }, ...session.versions]
  });
  f.$("[data-import-refresh]").click();
  await settle();
  assert.equal(f.$("[data-import-version]").value, "opaque-new");
  assert.equal(f.$("[data-import-session-check]").hasAttribute("checked"), false);
  assert.equal(f.$("[data-import-start]").disabled, true);
  f.select(0);
  f.$("[data-import-start]").click();
  await settle();
  assert.deepEqual(captured, [{ sourceId: "opaque-new", consent: true }]);
});

test("refresh removed explicit version cannot silently import its stale opaque ID", async (t) => {
  let session = groupedSession();
  const f = fixture(
    t,
    importRequest(() => [session])
  );
  f.controller.open();
  await settle();
  chooseVersion(f, "opaque-history");
  session = groupedSession({ versions: [session.versions[0]] });
  f.$("[data-import-refresh]").click();
  await settle();
  assert.equal(f.$("[data-import-session-check]").hasAttribute("checked"), false);
  assert.equal(f.$("[data-import-start]").disabled, true);
});

test("identical titles with distinct logical identities remain independent and filter counts logical rows", async (t) => {
  const f = fixture(
    t,
    importRequest(() => [
      groupedSession(),
      groupedSession({
        logicalId: "logical-beta",
        threadId: "beta",
        cwd: "/projects/beta"
      })
    ])
  );
  f.controller.open();
  await settle();
  assert.equal(f.$("[data-import-list]").querySelectorAll(".session-import-row").length, 2);
  f.$("[data-import-search]").value = "beta";
  f.$("[data-import-search]").dispatchEvent(new f.window.Event("input"));
  assert.equal(f.$("[data-import-list]").querySelectorAll(".session-import-row").length, 1);
  f.$("[data-import-select-all]").click();
  assert.match(f.$("[data-import-start]").textContent, /\(1\)/);
  assert.match(f.$("[data-import-discovery]").textContent, /2 个会话/);
});

test("Codex custom project label and exact thread titles show only the default visible catalog", async (t) => {
  const project = { id: "codex-rebuttal", name: "iclr rebuttal", rootPath: "/projects/not-the-label" };
  const visible = [
    {
      sourceId: "first",
      title: "逐条核对 reviewer 意见",
      status: "supported",
      cwd: "/projects/not-the-label",
      sourceProject: project
    },
    {
      sourceId: "second",
      title: "审稿回复最终版本",
      status: "supported",
      cwd: "/projects/not-the-label",
      sourceProject: project
    }
  ];
  const f = fixture(
    t,
    importRequest(() => visible)
  );
  f.controller.open();
  await settle();
  assert.equal(Boolean(f.$("[data-import-archived]").checked), false);
  assert.equal(f.calls[0].path, "/api/session-import/discover");
  assert.equal(f.$(".session-import-project-name").textContent, "iclr rebuttal");
  assert.equal(f.$(".session-import-project-name").title, "/projects/not-the-label");
  assert.deepEqual(
    [...f.$("[data-import-list]").querySelectorAll(".session-import-name")].map((node) => node.textContent),
    visible.map((row) => row.title)
  );
  assert.match(f.$(".session-import-project-count").textContent, /^2 /);
  assert.match(f.$("[data-import-discovery]").textContent, /2 个会话/);
  f.$("[data-import-search]").value = "iclr rebuttal";
  f.$("[data-import-search]").dispatchEvent(new f.window.Event("input"));
  f.$("[data-import-select-all]").click();
  assert.match(f.$("[data-import-start]").textContent, /\(2\)/);
});

test("archive toggle refetches, refresh follows it, and hidden selections cannot be imported", async (t) => {
  const captured = [];
  const visible = [{ sourceId: "visible", title: "Visible", status: "supported" }];
  const archived = { sourceId: "archived", title: "Archived", archived: true, status: "supported" };
  const f = fixture(
    t,
    importRequest(
      (path) => (path.includes("includeArchived=true") ? [...visible, archived] : visible),
      captured
    )
  );
  const toggle = async (checked) => {
    f.$("[data-import-archived]").checked = checked;
    f.$("[data-import-archived]").dispatchEvent(new f.window.Event("change"));
    await settle();
  };
  f.controller.open();
  await settle();
  f.select(0);
  await toggle(true);
  assert.equal(f.calls.at(-1).path, "/api/session-import/discover?includeArchived=true");
  assert.equal(f.$("[data-import-session-check]").hasAttribute("checked"), true);
  f.$("[data-import-select-all]").click();
  assert.match(f.$("[data-import-start]").textContent, /\(2\)/);
  f.$("[data-import-refresh]").click();
  await settle();
  assert.equal(f.calls.at(-1).path, "/api/session-import/discover?includeArchived=true");
  await toggle(false);
  assert.equal(f.calls.at(-1).path, "/api/session-import/discover");
  assert.match(f.$("[data-import-start]").textContent, /\(1\)/);
  assert.match(f.$("[data-import-discovery]").textContent, /1 个会话/);
  await toggle(true);
  assert.equal(
    f.$("[data-import-list]").querySelectorAll("[data-import-session-check]")[1].hasAttribute("checked"),
    false
  );
  await toggle(false);
  f.$("[data-import-start]").click();
  await settle();
  assert.deepEqual(captured, [{ sourceId: "visible", consent: true }]);
});

test("hiding archived sessions removes their selection even when discovery fails", async (t) => {
  let fail = false;
  const f = fixture(t, async () => {
    if (fail) throw new Error("offline");
    return { sessions: [{ sourceId: "archived", archived: true, status: "supported" }], roots: [] };
  });
  f.controller.open();
  await settle();
  f.$("[data-import-archived]").checked = true;
  f.$("[data-import-archived]").dispatchEvent(new f.window.Event("change"));
  await settle();
  f.select(0);
  fail = true;
  f.$("[data-import-archived]").checked = false;
  f.$("[data-import-archived]").dispatchEvent(new f.window.Event("change"));
  await settle();
  assert.equal(f.$("[data-import-list]").querySelectorAll(".session-import-row").length, 0);
  assert.equal(f.$("[data-import-start]").disabled, true);
  assert.equal(f.$("[data-import-select-all]").disabled, true);
  assert.match(f.$("[data-import-discovery]").textContent, /offline/);
});

test("Codex identity groups multiple roots but never merges equal project labels", async (t) => {
  const project = { id: "one-project", name: "Custom label", rootPath: "/roots/main", order: 1 };
  const f = fixture(
    t,
    importRequest(() => [
      groupedSession({
        sourceProject: project,
        versions: groupedSession().versions.map((version) => ({
          ...version,
          cwd: "/historical/unrelated",
          sourceProject: { id: "stale", name: "Stale label" }
        }))
      }),
      groupedSession({ logicalId: "other-root", cwd: "/roots/secondary", sourceProject: project }),
      groupedSession({
        logicalId: "other-project",
        sourceProject: { ...project, id: "distinct-project", rootPath: "/roots/distinct", order: 0 }
      })
    ])
  );
  f.controller.open();
  await settle();
  const groups = f.$("[data-import-list]").querySelectorAll(".session-import-project");
  assert.equal(groups.length, 2);
  assert.equal(groups[0].querySelector(".session-import-project-path").textContent, "/roots/distinct");
  assert.equal(groups[1].querySelectorAll(".session-import-row").length, 2);
  const chooser = groups[1].querySelector("[data-import-version]");
  chooser.value = "opaque-history";
  chooser.dispatchEvent(new f.window.Event("change"));
  assert.equal(f.$("[data-import-list]").querySelectorAll(".session-import-project").length, 2);
  assert.equal(
    f.$("[data-import-list]").querySelectorAll(".session-import-project-name")[1].textContent,
    "Custom label"
  );
  f.$("[data-import-search]").value = "secondary";
  f.$("[data-import-search]").dispatchEvent(new f.window.Event("input"));
  assert.equal(f.$("[data-import-list]").querySelectorAll(".session-import-row").length, 1);
});

test("explicit projectless catalog entries ignore historical cwd while legacy entries retain cwd grouping", async (t) => {
  const f = fixture(
    t,
    importRequest(() => [
      { sourceId: "unassigned-a", cwd: "/old/project-a", sourceProject: null, status: "supported" },
      { sourceId: "unassigned-b", cwd: "/old/project-b", sourceProject: null, status: "supported" },
      { sourceId: "legacy", cwd: "/old/project-a", status: "supported" }
    ])
  );
  f.controller.open();
  await settle();
  const groups = f.$("[data-import-list]").querySelectorAll(".session-import-project");
  assert.equal(groups.length, 2);
  assert.equal(groups[0].querySelector(".session-import-project-name").textContent, "未关联项目");
  assert.equal(groups[0].querySelectorAll(".session-import-row").length, 2);
  assert.equal(groups[0].querySelector(".session-import-project-path"), null);
  assert.equal(groups[1].querySelector(".session-import-project-name").textContent, "project-a");
});

for (const catalogMode of ["recovery", "mixed", "codex"]) {
  test(`${catalogMode} catalog exposes recovery status only when needed`, async (t) => {
    const f = fixture(t, async () => ({ sessions: [], roots: [], catalogMode }));
    f.controller.open();
    await settle();
    assert.equal(f.$("[data-import-discovery]").textContent.includes("恢复列表"), catalogMode !== "codex");
  });
}

test("group check excludes unresolved rows but permits their version chooser", async (t) => {
  const f = fixture(
    t,
    importRequest(() => [
      groupedSession(),
      groupedSession({
        logicalId: "unresolved",
        selectionState: "unresolved",
        currentSourceId: undefined
      })
    ])
  );
  f.controller.open();
  await settle();
  const check = f.$("[data-import-group-check]");
  check.checked = true;
  check.dispatchEvent(new f.window.Event("change"));
  assert.equal(check.checked, true);
  assert.equal(check.indeterminate, false);
  assert.match(f.$("[data-import-start]").textContent, /\(1\)/);
  const choosers = f.$("[data-import-list]").querySelectorAll("[data-import-version]");
  assert.equal(choosers[1].disabled, false);
});
