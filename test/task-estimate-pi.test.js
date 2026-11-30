import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDashboard } from "./dashboard-fixture.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { TaskEstimateStore } from "../dist/src/runtime/task-estimate-store.js";

async function request(dashboard, path, body) {
  const response = await fetch(
    `${dashboard.base}${path}`,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        }
  );
  const value = await response.json();
  assert.ok(response.ok, JSON.stringify(value));
  return value;
}
async function waitFor(check) {
  for (let i = 0; i < 600; i++) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  throw new Error("Pi lifecycle did not settle");
}

for (const api of ["openai-completions", "openai-responses"]) {
  test(
    `${api}: real Pi dispatches exactly two prefix-sharing sidecars per query and calibrates only completed runs across restart`,
    { timeout: 60000 },
    async (t) => {
      const mains = [],
        titles = [],
        estimates = [];
      let blockMain = false;
      const provider = await modelProtocolFixture(api, async (body) => {
        const text = JSON.stringify(body);
        // The estimate must never contain the title instruction or vice versa.
        if (text.includes("Predict the total wall-clock seconds")) {
          assert.ok(!text.includes("为本会话判断当前任务标题"));
          estimates.push(body);
          await delay(500);
          return { text: "120" };
        }
        if (text.includes("为本会话判断当前任务标题")) {
          titles.push(body);
          await delay(100);
          return { text: "NA" };
        }
        mains.push(body);
        if (blockMain) await delay(2000);
        return { text: "Main work completed." };
      });
      t.after(() => provider.close());
      const dashboard = await startDashboard({
        modelEndpoint: provider.baseUrl,
        model: "protocol-fixture",
        env: {
          COWORK_MODEL_API: api
        }
      });
      t.after(() => dashboard.stop());
      const store = new TaskEstimateStore(dashboard.workspaceRoot);
      await request(dashboard, "/api/tasks", {
        taskId: "estimate-pi",
        goal: "Estimate fixture",
        projectId: dashboard.projectId
      });
      const first = await request(dashboard, "/api/tasks/estimate-pi/run", {
        prompt: "Complete the fixture task."
      });
      await waitFor(async () => {
        const detail = await request(dashboard, "/api/tasks/estimate-pi");
        return !detail.runtime.active && detail.task.status === "completed";
      });
      const observation = await store.current("estimate-pi", first.runId);
      assert.equal(observation.state, "ready");
      assert.equal(observation.rawSeconds, 120);
      assert.equal(observation.calibrationSamples, 0);
      assert.equal(observation.outcome, "completed");
      assert.ok(observation.settledAt >= observation.startedAt);
      assert.equal(
        observation.endedAt,
        observation.settledAt,
        "sidecar shutdown wait must not inflate actual execution"
      );
      assert.equal(mains.length, 1);
      assert.equal(titles.length, 1);
      assert.equal(estimates.length, 1);
      const field = api === "openai-responses" ? "input" : "messages";
      assert.deepEqual(estimates[0][field].slice(0, -1), mains[0][field]);
      assert.deepEqual(titles[0][field].slice(0, -1), mains[0][field]);
      await dashboard.restart();
      const second = await request(dashboard, "/api/tasks/estimate-pi/run", {
        prompt: "Complete another independent fixture request."
      });
      await waitFor(async () => (await store.current("estimate-pi", second.runId))?.outcome === "completed");
      const calibrated = await store.current("estimate-pi", second.runId);
      assert.equal(calibrated.calibrationSamples, 1);
      assert.ok(
        Math.abs(calibrated.correctedSeconds - (observation.endedAt - observation.startedAt) / 1000) < 1e-8
      );
      assert.equal(mains.length, 2);
      assert.equal(titles.length, 2);
      assert.equal(estimates.length, 2);
      blockMain = true;
      const multi = await request(dashboard, "/api/tasks/estimate-pi/run", {
        prompt: "Wait for my follow-up request."
      });
      await waitFor(async () => (await store.current("estimate-pi", multi.runId))?.state === "ready");
      await request(dashboard, "/api/tasks/estimate-pi/interject", {
        message: "Now complete the updated request.",
        delivery: "followUp"
      });
      await waitFor(async () => {
        const history = (await store.read("estimate-pi")).queries.filter(
          (item) => item.runId === multi.runId
        );
        return history.length === 2 && history[1].outcome === "completed";
      });
      const multiQueries = (await store.read("estimate-pi")).queries.filter(
        (item) => item.runId === multi.runId
      );
      assert.equal(multiQueries[0].state, "superseded");
      assert.equal(multiQueries[0].outcome, undefined);
      assert.equal(multiQueries[1].calibrationSamples, 2);
      assert.equal(estimates.length, 4, "one estimate for each human query, not each loop step");
      assert.equal(titles.length, 4);
      const cancelled = await request(dashboard, "/api/tasks/estimate-pi/run", {
        prompt: "A request to be cancelled."
      });
      await waitFor(async () => (await store.current("estimate-pi", cancelled.runId))?.state === "ready");
      await request(dashboard, "/api/tasks/estimate-pi/action", { action: "cancel" });
      await waitFor(
        async () => (await store.current("estimate-pi", cancelled.runId))?.outcome === "cancelled"
      );
      assert.equal(
        (await store.read("estimate-pi")).queries.filter((item) => item.outcome === "completed").length,
        3
      );
    }
  );
}
