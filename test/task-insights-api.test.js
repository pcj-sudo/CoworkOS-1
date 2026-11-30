import assert from "node:assert/strict";
import { test } from "node:test";
import { startDashboard } from "./dashboard-fixture.mjs";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";

test("cold archived title history remains queryable with exact fork branches and no activation", async (t) => {
  const dashboard = await startDashboard();
  t.after(() => dashboard.stop());
  const store = new LocalWorkspaceStore(dashboard.workspaceRoot);
  const entries = [
    { id: "initial", title: "Analysis", effectiveAt: "2026-01-01T00:00:00.000Z" },
    { id: "later", title: "Implementation", effectiveAt: "2026-01-02T00:00:00.000Z" }
  ];
  for (const id of ["parent", "child"]) {
    const created = await fetch(`${dashboard.base}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: id, goal: id, projectId: dashboard.projectId })
    });
    assert.equal(created.status, 201);
  }
  await store.updateTask("parent", { titleHistory: entries, archived: true });
  await store.updateTask("child", {
    titleHistory: [
      entries[0],
      { id: "child-title", title: "Alternative", effectiveAt: "2026-01-03T00:00:00.000Z" }
    ],
    titleFork: {
      parentTaskId: "parent",
      atEntryId: "initial",
      kind: "workspace",
      createdAt: "2026-01-01T01:00:00.000Z"
    }
  });
  const before = await store.readTask("parent");
  const result = await fetch(`${dashboard.base}/api/tasks/child/title-history`);
  assert.equal(result.status, 200);
  const lineage = await result.json();
  assert.notEqual(lineage.incomplete, true);
  const child = lineage.branches.find((branch) => branch.taskId === "child");
  assert.deepEqual(
    child.entries.map((entry) => entry.title),
    ["Analysis", "Alternative"]
  );
  assert.equal(child.fork.atEntryId, "initial");
  const parent = lineage.branches.find((branch) => branch.taskId === "parent");
  assert.deepEqual(
    parent.entries.map((entry) => entry.title),
    ["Analysis", "Implementation"]
  );
  const tasks = await (await fetch(`${dashboard.base}/api/tasks`)).json();
  assert.equal(tasks.tasks.find((task) => task.taskId === "parent").activity.state, "archived");
  assert.deepEqual(await store.readTask("parent"), before);
});
