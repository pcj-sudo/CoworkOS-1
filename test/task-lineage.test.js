import assert from "node:assert/strict";
import { test } from "node:test";
import { readTaskTitleLineage } from "../dist/src/runtime/task-lineage.js";
import {
  applyTitleAction,
  initializeTaskTitle,
  normalizeTaskTitleHistory,
  settleTaskTitle
} from "../dist/src/domain/task-title.js";

const start = "2026-01-01T00:00:00.000Z";
const later = "2026-01-02T00:00:00.000Z";
const entry = (id, title, effectiveAt = start) => ({ id, title, effectiveAt });
const fork = (parentTaskId, atEntryId) => ({ parentTaskId, atEntryId, kind: "workspace", createdAt: later });
function resolver(snapshots, accessibleTaskIds = snapshots.map((value) => value.taskId)) {
  const loaded = [];
  return {
    loaded,
    accessibleTaskIds,
    async load(id) {
      loaded.push(id);
      const value = snapshots.find((snapshot) => snapshot.taskId === id);
      if (!value) throw new Error("missing fixture");
      return structuredClone(value);
    }
  };
}

test("initial displayed title is recorded once, including goal-only tasks", () => {
  const initial = initializeTaskTitle({ goal: "分析评测异常\n详细说明", createdAt: start });
  assert.deepEqual(initial, [entry("initial", "分析评测异常")]);
  assert.deepEqual(initializeTaskTitle({ title: "明确标题", createdAt: start }), [
    entry("initial", "明确标题")
  ]);
  assert.deepEqual(initializeTaskTitle({ taskId: "task-1", createdAt: start }), [entry("initial", "task-1")]);
  assert.equal(initializeTaskTitle({ title: "不要重写", createdAt: later, titleHistory: initial }), initial);
  const empty = [];
  assert.equal(initializeTaskTitle({ title: "不虚构", createdAt: start, titleHistory: empty }), empty);
});

test("legacy IDs remain deterministic across reads and keep explicit identities", () => {
  const history = [{ title: "旧名", effectiveAt: start }, entry("official", "新名", later)];
  const normalized = normalizeTaskTitleHistory(history);
  assert.equal(normalized[0].id, `legacy:0:${start}`);
  assert.equal(normalized[1].id, "official");
  assert.deepEqual(normalizeTaskTitleHistory(structuredClone(history)), normalized);
  assert.equal(history[0].id, undefined);
});

test("expiry commits proposal identity and original query, while undo and replacement stay out of history", () => {
  const task = {
    taskId: "task",
    createdAt: start,
    goal: "初始目标",
    activeRunId: "run",
    titleRequestId: "a"
  };
  const suggestion = applyTitleAction(
    task,
    { kind: "suggest", runId: "run", requestId: "a", queryId: "query-a", title: "新目标" },
    1000
  );
  assert.deepEqual(suggestion.titleHistory, [entry("initial", "初始目标")]);
  const pending = { ...task, ...suggestion };
  const committed = settleTaskTitle(pending, Date.parse(pending.titleChange.expiresAt));
  assert.deepEqual(committed.titleHistory.at(-1), {
    id: "a",
    title: "新目标",
    effectiveAt: pending.titleChange.expiresAt,
    queryId: "query-a"
  });
  assert.deepEqual(settleTaskTitle(committed), committed);
  const undone = { ...pending, ...applyTitleAction(pending, { kind: "undo", changeId: "a" }, 1100) };
  assert.deepEqual(undone.titleHistory, suggestion.titleHistory);
  const newer = { ...pending, titleRequestId: "b" };
  const replacement = {
    ...newer,
    ...applyTitleAction(newer, { kind: "suggest", runId: "run", requestId: "b", title: "另一个目标" }, 1200)
  };
  assert.equal(
    replacement.titleHistory.some((value) => value.title === "新目标"),
    false
  );
  assert.deepEqual(
    applyTitleAction(replacement, { kind: "suggest", runId: "run", requestId: "b", title: "NA" }, 1300),
    {}
  );
});

test("connected sibling and nested histories use exact inclusive cuts, not matching names", async () => {
  const initial = entry("initial", "分析");
  const childName = entry("child-title", "分支结果", later);
  const snapshots = [
    { taskId: "parent", createdAt: start, titleHistory: [initial, entry("later", "主线结果", later)] },
    {
      taskId: "child",
      createdAt: later,
      titleFork: fork("parent", "initial"),
      titleHistory: [initial, childName]
    },
    {
      taskId: "nested",
      createdAt: later,
      titleFork: fork("child", "child-title"),
      titleHistory: [initial, childName, entry("nested-title", "新工作", later)]
    },
    { taskId: "sibling", createdAt: later, titleFork: fork("parent", "initial"), titleHistory: [initial] },
    { taskId: "unrelated", createdAt: start, titleHistory: [initial] }
  ];
  const source = resolver(snapshots);
  const before = structuredClone(snapshots);
  const result = await readTaskTitleLineage("nested", source);
  assert.deepEqual(
    result.branches.map((branch) => branch.taskId),
    ["parent", "child", "nested", "sibling"]
  );
  assert.equal(result.incomplete, undefined);
  assert.deepEqual(
    result.branches.find((branch) => branch.taskId === "child").entries.map((value) => value.inherited),
    [true, false]
  );
  assert.deepEqual(
    result.branches.find((branch) => branch.taskId === "nested").entries.map((value) => value.inherited),
    [true, true, false]
  );
  assert.equal(result.branches.find((branch) => branch.taskId === "parent").entries.length, 2);
  assert.deepEqual(snapshots, before);
  assert.equal(source.loaded.length, snapshots.length);
});

test("legacy cut stays attached to its exact stable index without title matching", async () => {
  const history = [
    { title: "重复", effectiveAt: start },
    { title: "重复", effectiveAt: later }
  ];
  const cut = normalizeTaskTitleHistory(history)[0].id;
  const result = await readTaskTitleLineage(
    "child",
    resolver([
      { taskId: "parent", createdAt: start, titleHistory: history },
      { taskId: "child", createdAt: later, titleHistory: history.slice(0, 1), titleFork: fork("parent", cut) }
    ])
  );
  assert.equal(result.branches[1].fork.atEntryId, cut);
  assert.equal(result.branches[1].entries[0].inherited, true);
  assert.equal(result.branches[0].entries[1].inherited, false);
});

test("cold archived tasks are read through the resolver and missing records produce incomplete history", async () => {
  const result = await readTaskTitleLineage(
    "child",
    resolver(
      [
        {
          taskId: "child",
          createdAt: later,
          titleHistory: [entry("own", "自己")],
          titleFork: fork("missing", "cut")
        }
      ],
      ["child", "missing", "unrelated-broken"]
    )
  );
  assert.equal(result.incomplete, true);
  assert.equal(result.branches.length, 1);
  assert.equal(result.branches[0].fork.parentTaskId, "missing");
  assert.equal(result.branches[0].entries[0].inherited, false);
});

test("missing source cuts remain explicit rather than being guessed from equal titles", async () => {
  const result = await readTaskTitleLineage(
    "child",
    resolver([
      { taskId: "parent", createdAt: start, titleHistory: [entry("other", "同名")] },
      {
        taskId: "child",
        createdAt: later,
        titleHistory: [entry("child", "同名")],
        titleFork: fork("parent", "absent")
      }
    ])
  );
  assert.equal(result.incomplete, true);
  assert.equal(result.branches[1].fork.atEntryId, "absent");
  assert.equal(result.branches[1].entries[0].inherited, false);
});

test("inaccessible identities are neither loaded nor exposed in fork references", async () => {
  const source = resolver(
    [
      { taskId: "secret", createdAt: start, titleHistory: [entry("x", "私有")] },
      {
        taskId: "child",
        createdAt: later,
        titleHistory: [entry("c", "当前")],
        titleFork: fork("secret", "x")
      }
    ],
    ["child"]
  );
  const result = await readTaskTitleLineage("child", source);
  assert.deepEqual(source.loaded, ["child"]);
  assert.equal(result.branches[0].fork, null);
  assert.equal(JSON.stringify(result).includes("secret"), false);
  await assert.rejects(readTaskTitleLineage("secret", source), /不可用/);
});

test("source cycles are finite and visibly incomplete", async () => {
  const result = await readTaskTitleLineage(
    "a",
    resolver([
      { taskId: "a", createdAt: start, titleHistory: [entry("a", "甲")], titleFork: fork("b", "b") },
      { taskId: "b", createdAt: start, titleHistory: [entry("b", "乙")], titleFork: fork("a", "a") }
    ])
  );
  assert.equal(result.incomplete, true);
  assert.equal(result.branches.length, 2);
});

test("target read failure, wrong identity and cancellation fail instead of returning a fabricated history", async () => {
  await assert.rejects(readTaskTitleLineage("missing", resolver([], ["missing"])), /missing fixture/);
  await assert.rejects(
    readTaskTitleLineage("task", {
      accessibleTaskIds: ["task"],
      load: async () => ({ taskId: "wrong", createdAt: start })
    }),
    /归属/
  );
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const source = resolver([{ taskId: "task", createdAt: start }]);
  await assert.rejects(readTaskTitleLineage("task", source, controller.signal), /cancelled/);
  assert.deepEqual(source.loaded, []);
});
