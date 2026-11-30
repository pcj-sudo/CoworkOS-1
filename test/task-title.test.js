import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { createTaskTitleService } from "../dist/src/runtime/task-title-service.js";
import { createModelStreams } from "../dist/src/runtime/model-provider.js";
import { createCoworkModel } from "../dist/src/runtime/model-profile.js";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { TITLE_UNDO_MS, settleTaskTitle } from "../dist/src/domain/task-title.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cowork-title-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalWorkspaceStore(root);
  await store.createTask("task", { goal: "分析评测异常" });
  await store.updateTask("task", { activeRunId: "run", title: "分析评测异常" });
  const action = (titleAction) => store.updateTask("task", {}, { titleAction, preserveUpdatedAt: true });
  return { root, store, action };
}
async function eventually(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(10);
  }
  throw new Error("Title did not settle");
}

test("provisional title persists deadline, undo is atomic and excludes suggestion from history", async (t) => {
  const { root, store, action } = await fixture(t);
  const original = await store.readTask("task");
  await action({ kind: "begin", requestId: "a", runId: "run" });
  await action({ kind: "suggest", requestId: "a", runId: "run", title: "调整评测脚本" });
  const task = await new LocalWorkspaceStore(root).readTask("task");
  assert.equal(task.title, "调整评测脚本");
  assert.equal(task.updatedAt, original.updatedAt);
  assert.equal(
    Date.parse(task.titleChange.expiresAt) - Date.parse(task.titleChange.createdAt),
    TITLE_UNDO_MS
  );
  assert.equal(
    task.titleHistory.some((item) => item.title === task.title),
    false
  );
  await action({ kind: "undo", changeId: "a" });
  const undone = await store.readTask("task");
  assert.equal(undone.title, original.title);
  assert.equal(undone.titleChange, undefined);
  assert.deepEqual(undone.titleHistory, original.titleHistory);
  await assert.rejects(action({ kind: "undo", changeId: "a" }), /无法撤回/);
});

test("expiry is stable across restart, commits once, rejects expired undo and persists on next update", async (t) => {
  const { root, store, action } = await fixture(t);
  await action({ kind: "begin", requestId: "a", runId: "run" });
  const task = await action({ kind: "suggest", requestId: "a", runId: "run", title: "核对重跑结果" });
  const expired = settleTaskTitle(task, Date.parse(task.titleChange.expiresAt));
  assert.equal(expired.titleChange, undefined);
  assert.equal(expired.titleHistory.at(-1).title, "核对重跑结果");
  assert.deepEqual(settleTaskTitle(expired), expired);
  // Persist a past deadline to exercise the normal disk recovery path.
  const { writeFile } = await import("node:fs/promises");
  const file = join(root, "task", "task.json");
  const disk = JSON.parse(await readFile(file, "utf8"));
  disk.titleChange.expiresAt = "2000-01-01T00:00:00.000Z";
  await writeFile(file, JSON.stringify(disk));
  assert.equal(
    (await new LocalWorkspaceStore(root).readTask("task")).titleHistory.at(-1).title,
    "核对重跑结果"
  );
  await assert.rejects(action({ kind: "undo", changeId: "a" }), /无法撤回/);
  await store.updateTask("task", { pinned: true });
  assert.equal(JSON.parse(await readFile(file, "utf8")).titleChange, undefined);
});

test("NA, stale results, manual rename and superseding suggestions preserve the stable baseline", async (t) => {
  const { store, action } = await fixture(t);
  await action({ kind: "begin", requestId: "a", runId: "run" });
  await action({ kind: "suggest", requestId: "a", runId: "run", title: "NA" });
  assert.equal((await store.readTask("task")).titleChange, undefined);
  await action({ kind: "begin", requestId: "b", runId: "run" });
  await action({ kind: "suggest", requestId: "a", runId: "run", title: "迟到结果" });
  assert.equal((await store.readTask("task")).title, "分析评测异常");
  await action({ kind: "suggest", requestId: "b", runId: "run", title: "调整脚本" });
  await action({ kind: "begin", requestId: "c", runId: "run" });
  await action({ kind: "suggest", requestId: "c", runId: "run", title: "核对结果" });
  await assert.rejects(action({ kind: "undo", changeId: "b" }), /无法撤回/);
  await action({ kind: "undo", changeId: "c" });
  assert.equal((await store.readTask("task")).title, "分析评测异常");
  await action({ kind: "begin", requestId: "d", runId: "run" });
  await store.updateTask("task", { title: "手动名称" });
  await action({ kind: "suggest", requestId: "d", runId: "run", title: "覆盖手动" });
  assert.equal((await store.readTask("task")).title, "手动名称");
});

for (const api of ["openai-completions", "openai-responses"]) {
  test(`${api}: parallel title request uses exact full prefix, NA is silent and next query triggers once`, async (t) => {
    const { store } = await fixture(t);
    let release;
    let titleCount = 0;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const provider = await modelProtocolFixture(api, async (body) => {
      if (JSON.stringify(body).includes("为本会话判断当前任务标题")) {
        titleCount++;
        assert.equal(body.max_completion_tokens ?? body.max_tokens ?? body.max_output_tokens, 128);
        assert.equal(body.reasoning_effort ?? body.reasoning?.effort, "minimal");
        if (titleCount === 1) await gate;
        return { text: titleCount === 1 ? "调整评测脚本" : "NA" };
      }
      return { text: "Main completed" };
    });
    t.after(() => provider.close());
    const service = createTaskTitleService(store, "task", "run");
    t.after(() => service.close());
    const model = createCoworkModel({
      api,
      baseUrl: provider.baseUrl,
      model: "protocol-fixture",
      supportsReasoningEffort: true
    });
    const raw = createModelStreams(api);
    const observed = [];
    const streams = service.wrap({
      ...raw,
      streamSimple: (m, context, options) => {
        observed.push(structuredClone(context));
        return raw.streamSimple(m, context, options);
      }
    });
    const context = normalizeContext({
      systemPrompt: "Full system and tool context.",
      messages: [
        { role: "user", content: "Analyze the previous problem", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "Previous work" }],
          api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
          },
          stopReason: "stop",
          timestamp: 2
        },
        { role: "user", content: "Now adjust the evaluation script", timestamp: 3 }
      ]
    });
    service.arm("query-one");
    for await (const _event of streams.streamSimple(model, context, { apiKey: "fixture" })) {
      /* Main never waits on title. */
    }
    assert.equal((await store.readTask("task")).title, "分析评测异常");
    await eventually(() => observed.length === 2);
    const titleContext = observed.find((item) => item.messages.length === context.messages.length + 1);
    assert.deepEqual(titleContext.messages.slice(0, -1), context.messages);
    // Normal print-mode shutdown must drain, not discard a slower title call.
    if (api === "openai-completions") {
      const closing = service.close({ drain: true });
      release();
      await closing;
      assert.equal((await store.readTask("task")).title, "调整评测脚本");
      return;
    }
    release();
    await eventually(async () => (await store.readTask("task")).title === "调整评测脚本");
    const first = await store.readTask("task");
    service.arm("query-one"); // A tool loop / repeated hook must not launch another title call.
    for await (const _event of streams.streamSimple(model, context, { apiKey: "fixture" })) {
      /* consume */
    }
    assert.equal(titleCount, 1);
    service.arm("query-two");
    for await (const _event of streams.streamSimple(model, context, { apiKey: "fixture" })) {
      /* consume */
    }
    await eventually(() => titleCount === 2);
    await delay(30);
    const second = await store.readTask("task");
    assert.equal(second.title, first.title);
    assert.deepEqual(second.titleChange, first.titleChange);
  });
}
