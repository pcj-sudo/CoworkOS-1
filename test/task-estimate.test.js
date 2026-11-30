import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TaskEstimateStore } from "../dist/src/runtime/task-estimate-store.js";
import { createTaskEstimateService } from "../dist/src/runtime/task-estimate-service.js";
import { parseRunSeconds, runEstimateRemaining } from "../dist/src/domain/run-estimate.js";
import { createModelStreams } from "../dist/src/runtime/model-provider.js";
import { createCoworkModel } from "../dist/src/runtime/model-profile.js";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cowork-estimate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: new TaskEstimateStore(root) };
}
async function eventually(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(10);
  }
  throw new Error("Estimate did not settle");
}

test("strict numeric seconds and remaining clock exclude terminal runs", () => {
  assert.equal(parseRunSeconds(" 12.5 "), 12.5);
  for (const text of ["0", "-1", "NaN", "Infinity", "1e2", "120 seconds", "1\n2"])
    assert.throws(() => parseRunSeconds(text));
  const estimate = { state: "ready", correctedSeconds: 120, startedAt: 1000 };
  assert.equal(runEstimateRemaining(estimate, 11000), 110);
  assert.equal(runEstimateRemaining(estimate, 150000), 0);
  assert.equal(runEstimateRemaining({ ...estimate, outcome: "completed" }, 11000), undefined);
});

test("durable raw/actual geometric calibration isolates routes and ignores failures, superseded queries and duplicate finish", async (t) => {
  const { root, store } = await fixture(t);
  const begin = (runId, route = "route") =>
    store.begin("task", { runId, queryId: runId, route, startedAt: 1000 });
  await begin("a");
  await store.predicted("task", "a", "a", 300);
  assert.equal((await store.current("task")).correctedSeconds, 300);
  await store.finishRun("task", "a", "completed", 101000);
  await store.finishRun("task", "a", "completed", 201000);
  await begin("bad");
  await store.predicted("task", "bad", "bad", 900);
  await store.finishRun("task", "bad", "failed", 2000);
  await begin("superseded");
  await store.predicted("task", "superseded", "superseded", 900);
  await begin("b");
  await store.finishRun("task", "superseded", "completed", 2000);
  const restored = new TaskEstimateStore(root);
  await restored.predicted("task", "b", "b", 600);
  const calibrated = await restored.current("task");
  assert.ok(Math.abs(calibrated.correctedSeconds - 200) < 1e-9);
  assert.equal(calibrated.calibrationSamples, 1);
  await begin("other", "other-model");
  await store.predicted("task", "other", "other", 600);
  assert.equal((await store.current("task")).correctedSeconds, 600);
  assert.equal(await begin("other", "other-model"), false);
});

test("completion before late prediction is measured once and malformed persisted data fails visibly", async (t) => {
  const { root, store } = await fixture(t);
  await store.begin("task", { runId: "a", queryId: "a", route: "r", startedAt: 1000 });
  await store.finishRun("task", "a", "completed", 11000);
  await store.predicted("task", "a", "a", 20);
  await store.begin("task", { runId: "b", queryId: "b", route: "r", startedAt: 12000 });
  await store.predicted("task", "b", "b", 20);
  assert.ok(Math.abs((await store.current("task")).correctedSeconds - 10) < 1e-9);
  await writeFile(join(root, "task", "run-estimates.json"), "{}");
  await assert.rejects(store.read("task"), /Invalid run estimate history/);
  await assert.rejects(store.read("../escape"), /Invalid task identity/);
});

for (const api of ["openai-completions", "openai-responses"]) {
  test(`${api}: independent numeric sidecar preserves exact main prefix, never blocks main, and deduplicates query`, async (t) => {
    const { store } = await fixture(t);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let estimates = 0;
    const provider = await modelProtocolFixture(api, async (body) => {
      if (JSON.stringify(body).includes("Predict the total wall-clock seconds")) {
        estimates++;
        await gate;
        return { text: "120" };
      }
      return { text: "Main completed" };
    });
    t.after(() => provider.close());
    const service = createTaskEstimateService(store, "task", "run");
    t.after(() => service.close());
    const model = createCoworkModel({ api, baseUrl: provider.baseUrl, model: "protocol-fixture" });
    const raw = createModelStreams(api);
    const observed = [];
    const streams = service.wrap({
      ...raw,
      streamSimple: (model, context, options) => {
        observed.push(structuredClone(context));
        return raw.streamSimple(model, context, options);
      }
    });
    const context = {
      systemPrompt: "Exact shared system prefix",
      messages: [{ role: "user", content: "Perform task", timestamp: 1 }]
    };
    service.arm("query", 1000);
    let mainDone = false;
    for await (const event of streams.streamSimple(model, context, { apiKey: "fixture" }))
      if (event.type === "done") mainDone = true;
    assert.equal(mainDone, true);
    await eventually(() => estimates === 1);
    const auxiliary = observed.find((item) => item.messages.length === 2);
    assert.deepEqual(auxiliary.messages.slice(0, -1), context.messages);
    assert.equal(auxiliary.systemPrompt, context.systemPrompt);
    release();
    await eventually(async () => (await store.current("task"))?.state === "ready");
    assert.equal((await store.current("task")).rawSeconds, 120);
    service.arm("query");
    for await (const event of streams.streamSimple(model, context, { apiKey: "fixture" })) void event;
    assert.equal(estimates, 1);
  });
}

test("invalid output never creates calibration samples or fails main", async (t) => {
  const { store } = await fixture(t);
  const provider = await modelProtocolFixture("openai-completions", async (body) => {
    if (JSON.stringify(body).includes("Predict the total wall-clock seconds")) return { text: "120 seconds" };
    return { text: "Main completed" };
  });
  t.after(() => provider.close());
  const service = createTaskEstimateService(store, "task", "run");
  t.after(() => service.close());
  const model = createCoworkModel({
    api: "openai-completions",
    baseUrl: provider.baseUrl,
    model: "protocol-fixture"
  });
  const streams = service.wrap(createModelStreams(model.api));
  service.arm("q");
  for await (const event of streams.streamSimple(
    model,
    { messages: [{ role: "user", content: "Task", timestamp: 1 }] },
    { apiKey: "fixture" }
  ))
    void event;
  await eventually(async () => (await store.current("task"))?.state === "unavailable");
  await service.finish("failed");
  assert.equal((await store.current("task")).rawSeconds, undefined);
  assert.equal((await store.current("task")).outcome, "failed");
});

for (const cancellation of ["timeout", "close", "superseded"]) {
  test(`${cancellation}: aborts sidecar without committing a late prediction`, async (t) => {
    const { store } = await fixture(t);
    let entered = false;
    const provider = await modelProtocolFixture("openai-completions", async (body) => {
      if (JSON.stringify(body).includes("Predict the total wall-clock seconds")) {
        entered = true;
        await delay(150);
        return { text: "120" };
      }
      return { text: "Main completed" };
    });
    t.after(() => provider.close());
    const service = createTaskEstimateService(store, "task", "run", {
      timeoutMs: cancellation === "timeout" ? 60 : 30000
    });
    t.after(() => service.close());
    const model = createCoworkModel({
      api: "openai-completions",
      baseUrl: provider.baseUrl,
      model: "protocol-fixture"
    });
    const streams = service.wrap(createModelStreams(model.api));
    const context = { messages: [{ role: "user", content: "Task", timestamp: 1 }] };
    service.arm("q1");
    for await (const event of streams.streamSimple(model, context, { apiKey: "fixture" })) void event;
    await eventually(() => entered);
    if (cancellation === "timeout")
      await eventually(async () => (await store.current("task"))?.state === "unavailable");
    if (cancellation === "close") await service.close();
    if (cancellation === "superseded") {
      service.arm("q2");
      for await (const event of streams.streamSimple(model, context, { apiKey: "fixture" })) void event;
      await eventually(async () => (await store.current("task"))?.queryId === "q2");
      await service.close();
    }
    await service.finish("cancelled");
    assert.equal(
      (await store.read("task")).queries.some((item) => item.rawSeconds !== undefined),
      false
    );
    assert.equal((await store.current("task")).outcome, "cancelled");
  });
}
