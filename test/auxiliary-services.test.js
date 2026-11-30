import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { TaskEstimateStore } from "../dist/src/runtime/task-estimate-store.js";
import { createTaskTitleService } from "../dist/src/runtime/task-title-service.js";
import { createTaskEstimateService } from "../dist/src/runtime/task-estimate-service.js";

const model = { provider: "fixture", id: "fixture", reasoning: false };
const context = { messages: [{ role: "user", content: "Task", timestamp: 1 }] };
async function eventually(check) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await delay(10);
  }
  throw new Error("Auxiliary request did not settle");
}
function done(text) {
  return { type: "done", message: { stopReason: "stop", content: [{ type: "text", text }] } };
}
async function setup(t, kind, settings = {}) {
  const root = await mkdtemp(join(tmpdir(), "cowork-aux-services-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outcomes = [];
  const store = kind === "title" ? new LocalWorkspaceStore(root) : new TaskEstimateStore(root);
  if (kind === "title") {
    await store.createTask("task", { goal: "Original" });
    await store.updateTask("task", { title: "Original", activeRunId: "run" });
  }
  const service = (kind === "title" ? createTaskTitleService : createTaskEstimateService)(
    store,
    "task",
    "run",
    {
      onOutcome: (outcome) => outcomes.push(outcome),
      ...settings
    }
  );
  t.after(() => service.close());
  return { store, service, outcomes };
}
function provider(reply) {
  let main = 0;
  const attempts = [];
  const stream = (m, c, options) =>
    (async function* () {
      if (c.messages.length === 1) {
        main++;
        yield done("Main");
        return;
      }
      attempts.push({ context: structuredClone(c), options });
      yield* reply(attempts.length, options);
    })();
  return { streams: { stream, streamSimple: stream }, attempts, mainCount: () => main };
}
async function start(service, raw, query = "q", options = {}) {
  service.arm(query);
  for await (const event of service.wrap(raw).streamSimple(model, context, options)) void event;
}

for (const kind of ["title", "estimate"]) {
  test(`${kind}: SDK error event retries only sidecar and keeps immutable prefix`, async (t) => {
    const { store, service } = await setup(t, kind);
    const raw = provider(async function* (attempt) {
      if (attempt === 1)
        yield {
          type: "error",
          reason: "error",
          error: { stopReason: "error", errorMessage: "503 Service Unavailable", content: [] }
        };
      else yield done(kind === "title" ? "Recovered title" : "120");
    });
    await start(service, raw.streams);
    await eventually(async () =>
      kind === "title"
        ? (await store.readTask("task")).title === "Recovered title"
        : (await store.current("task"))?.state === "ready"
    );
    assert.equal(raw.attempts.length, 2);
    assert.equal(raw.mainCount(), 1);
    assert.deepEqual(raw.attempts[0].context, raw.attempts[1].context);
    assert.deepEqual(raw.attempts[0].context.messages.slice(0, -1), context.messages);
  });
  test(`${kind}: disabled retries report auth failure and diagnostics cannot fail Main`, async (t) => {
    let reported = 0;
    const { service, outcomes } = await setup(t, kind, {
      maxRetries: 0,
      onError() {
        reported++;
        throw new Error("diagnostic failure");
      }
    });
    const raw = provider(async function* () {
      yield {
        type: "error",
        reason: "error",
        error: { stopReason: "error", errorMessage: "401 Unauthorized", content: [] }
      };
    });
    await start(service, raw.streams);
    await service.close({ drain: true });
    assert.equal(raw.attempts.length, 1);
    assert.equal(raw.mainCount(), 1);
    assert.equal(outcomes.length, 1);
    if (kind === "estimate") assert.equal(reported, 1);
  });
  test(`${kind}: cancellation prevents another attempt even after a late error`, async (t) => {
    const { service } = await setup(t, kind);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const raw = provider(async function* () {
      await gate;
      yield {
        type: "error",
        reason: "error",
        error: { stopReason: "error", errorMessage: "503 Service Unavailable", content: [] }
      };
    });
    await start(service, raw.streams);
    await eventually(() => raw.attempts.length === 1);
    await service.close();
    release();
    await delay(20);
    assert.equal(raw.attempts.length, 1);
  });
  test(`${kind}: foreground abort immediately cancels auxiliary before close`, async (t) => {
    const { service, outcomes } = await setup(t, kind);
    const controller = new AbortController();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const raw = provider(async function* () {
      await gate;
      yield {
        type: "error",
        reason: "error",
        error: { stopReason: "error", errorMessage: "503 Service Unavailable", content: [] }
      };
    });
    await start(service, raw.streams, "q", { signal: controller.signal });
    await eventually(() => raw.attempts.length === 1);
    controller.abort();
    await eventually(() => outcomes.length === 1);
    assert.equal(outcomes[0].status, "cancelled");
    assert.equal(raw.attempts[0].options.signal.aborted, true);
    release();
    await service.close({ drain: true });
    assert.equal(raw.attempts.length, 1);
  });
  test(`${kind}: invalid response retries twice then recovers without replaying Main`, async (t) => {
    const { store, service } = await setup(t, kind);
    const raw = provider(async function* (attempt) {
      yield done(
        attempt < 3
          ? kind === "title"
            ? "bad\nresponse"
            : "120 seconds"
          : kind === "title"
            ? "Recovered title"
            : "120"
      );
    });
    await start(service, raw.streams);
    await service.close({ drain: true });
    assert.equal(raw.attempts.length, 3);
    assert.equal(raw.mainCount(), 1);
    assert.equal(
      kind === "title" ? (await store.readTask("task")).title : (await store.current("task")).rawSeconds,
      kind === "title" ? "Recovered title" : 120
    );
  });
}

for (const response of ["NA", "Original", "x".repeat(101), "first\nsecond"]) {
  test(`title: unchanged or invalid output ${JSON.stringify(response.slice(0, 16))} never replays`, async (t) => {
    const { store, service, outcomes } = await setup(t, "title", { maxRetries: 0 });
    const raw = provider(async function* () {
      yield done(response);
    });
    await start(service, raw.streams);
    await service.close({ drain: true });
    assert.equal((await store.readTask("task")).title, "Original");
    assert.equal(raw.attempts.length, 1);
    assert.equal(outcomes.length, 1);
    if (response === "NA" || response === "Original") {
      assert.equal(outcomes[0].status, "succeeded");
      assert.equal(outcomes[0].result, "unchanged");
    } else {
      assert.equal(outcomes[0].status, "failed");
      assert.equal(outcomes[0].reason, "invalid_response");
      assert.equal(outcomes[0].result, undefined);
    }
  });
}

test("title: new input aborts old request and late non-cooperative response cannot replace newest title", async (t) => {
  const { store, service } = await setup(t, "title");
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const raw = provider(async function* (attempt) {
    if (attempt === 1) {
      await gate;
      yield done("Stale title");
    } else yield done("Newest title");
  });
  await start(service, raw.streams);
  await eventually(() => raw.attempts.length === 1);
  await start(service, raw.streams, "next");
  await eventually(async () => (await store.readTask("task")).title === "Newest title");
  assert.equal(raw.attempts[0].options.signal.aborted, true);
  release();
  await service.close({ drain: true });
  assert.equal((await store.readTask("task")).title, "Newest title");
  assert.equal(raw.mainCount(), 2);
});
