import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { startDashboard } from "./dashboard-fixture.mjs";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { TaskEstimateStore } from "../dist/src/runtime/task-estimate-store.js";

async function fixture(t) {
  const dashboard = await startDashboard();
  t.after(() => dashboard.stop());
  const store = new LocalWorkspaceStore(dashboard.workspaceRoot);
  const estimates = new TaskEstimateStore(dashboard.workspaceRoot);
  async function task(id, runId, status = "running") {
    const result = await fetch(`${dashboard.base}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: id, goal: id, projectId: dashboard.projectId })
    });
    assert.equal(result.status, 201);
    await store.updateTask(id, { status, activeRunId: runId });
  }
  async function predict(id, runId, seconds, queryId = `${id}-query`) {
    const startedAt = Date.now() - 1_000;
    await estimates.begin(id, { runId, queryId, startedAt, route: "private-provider-route" });
    await estimates.predicted(id, runId, queryId, seconds);
    return { queryId, runId, startedAt, state: "ready", correctedSeconds: seconds };
  }
  async function list() {
    const response = await fetch(`${dashboard.base}/api/tasks`);
    assert.equal(response.status, 200);
    return response.json();
  }
  return { ...dashboard, store, estimates, task, predict, list };
}

function indexed(payload) {
  return new Map(payload.tasks.map((task) => [task.taskId, task]));
}

function grouped(payload) {
  return new Map(payload.projects.flatMap((project) => project.tasks).map((task) => [task.taskId, task]));
}

test("sidebar index supplies each running conversation's compact estimate without selecting or loading detail", async (t) => {
  const x = await fixture(t);
  await x.task("alpha", "alpha-run");
  await x.task("beta", "beta-run");
  const alpha = await x.predict("alpha", "alpha-run", 90);
  const beta = await x.predict("beta", "beta-run", 360);
  // Poison native conversation hints: listing timing must not depend on Pi
  // transcript parsing or selected-conversation detail for either task.
  for (const id of ["alpha", "beta"]) {
    const directory = join(x.workspaceRoot, id, "sessions", "main", "pi");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "history.jsonl"), "not a Pi transcript\n");
  }
  const payload = await x.list();
  for (const tasks of [indexed(payload), grouped(payload)]) {
    assert.deepEqual(tasks.get("alpha").runEstimate, alpha);
    assert.deepEqual(tasks.get("beta").runEstimate, beta);
    assert.equal(tasks.get("alpha").runEstimate.route, undefined);
    assert.equal(tasks.get("alpha").runEstimate.rawSeconds, undefined);
  }
  assert.equal(JSON.stringify(payload).includes("private-provider-route"), false);

  await x.store.updateTask("alpha", { status: "completed" });
  await x.store.updateTask("beta", { activeRunId: "beta-next-run" });
  const changed = await x.list();
  for (const tasks of [indexed(changed), grouped(changed)]) {
    assert.equal(tasks.get("alpha").runEstimate, undefined, "completed Task cannot keep a stale label");
    assert.equal(tasks.get("beta").runEstimate, undefined, "new Run cannot inherit another Run's estimate");
  }
  const next = await x.predict("beta", "beta-next-run", 45, "beta-next-query");
  assert.deepEqual(indexed(await x.list()).get("beta").runEstimate, next);
});

test("sidebar hides settled and superseded estimates and exposes current estimating state independently", async (t) => {
  const x = await fixture(t);
  await x.task("settled", "settled-run");
  await x.predict("settled", "settled-run", 60);
  await x.estimates.finishRun("settled", "settled-run", "completed");
  await x.task("superseded", "old-run");
  await x.predict("superseded", "old-run", 120);
  await x.estimates.begin("superseded", {
    runId: "replacement-run",
    queryId: "replacement-query",
    startedAt: Date.now(),
    route: "fixture"
  });
  await x.task("estimating", "estimate-run");
  await x.estimates.begin("estimating", {
    runId: "estimate-run",
    queryId: "current-query",
    startedAt: Date.now(),
    route: "fixture"
  });
  const tasks = indexed(await x.list());
  assert.equal(tasks.get("settled").runEstimate, undefined);
  assert.equal(tasks.get("superseded").runEstimate, undefined);
  assert.equal(tasks.get("estimating").runEstimate.state, "estimating");
  assert.equal(tasks.get("estimating").runEstimate.correctedSeconds, undefined);
});

test("damaged timing metadata cannot remove the sidebar or leak content, and inactive Tasks are not read", async (t) => {
  const x = await fixture(t);
  await x.task("broken", "broken-run");
  await x.task("healthy", "healthy-run");
  await x.task("inactive", "previous-run", "completed");
  await x.task("no-run", undefined);
  const healthy = await x.predict("healthy", "healthy-run", 75);
  const sentinel = "SENTINEL_PROVIDER_SECRET_DO_NOT_PUBLISH";
  for (const id of ["broken", "inactive", "no-run"])
    await writeFile(join(x.workspaceRoot, id, "run-estimates.json"), sentinel);
  const payload = await x.list();
  assert.equal(JSON.stringify(payload).includes(sentinel), false);
  for (const tasks of [indexed(payload), grouped(payload)]) {
    assert.equal(tasks.get("broken").runEstimate, undefined);
    assert.equal(tasks.get("broken").runEstimateError, "unreadable");
    assert.deepEqual(tasks.get("healthy").runEstimate, healthy);
    for (const id of ["inactive", "no-run"]) {
      assert.equal(tasks.get(id).runEstimate, undefined);
      assert.equal(tasks.get(id).runEstimateError, undefined, "non-live timing files are never parsed");
    }
  }
});
