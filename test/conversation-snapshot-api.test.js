import assert from "node:assert/strict";
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { startDashboard } from "./dashboard-fixture.mjs";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";

test("real detail HTTP returns a compact revisioned snapshot without losing messages", async (t) => {
  const dashboard = await startDashboard();
  t.after(() => dashboard.stop());
  const response = await fetch(`${dashboard.base}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      taskId: "history-fixture",
      goal: "history fixture",
      projectId: dashboard.projectId
    })
  });
  assert.equal(response.status, 201);
  const store = new LocalWorkspaceStore(dashboard.workspaceRoot);
  await store.updateTask("history-fixture", { activeRunId: "run", status: "completed" });
  const directory = join(dashboard.workspaceRoot, "history-fixture", "runs", "run");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "run.json"), JSON.stringify({ createdAt: "2026-01-01T00:00:00.000Z" }));
  const user = { role: "user", content: [{ type: "text", text: "question" }], timestamp: 1 };
  const assistant = {
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
    timestamp: 2,
    stopReason: "stop"
  };
  const events = [
    { type: "message_end", message: user },
    { type: "message_start", message: { ...assistant, content: [] } },
    ...Array.from({ length: 5000 }, () => ({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" }
    })),
    { type: "message_end", message: assistant }
  ];
  const path = join(directory, "runtime-output.log");
  await writeFile(path, events.map((event) => JSON.stringify(event) + "\n").join(""));
  const get = async () => {
    const result = await fetch(`${dashboard.base}/api/tasks/history-fixture`);
    assert.equal(result.status, 200);
    return result.json();
  };
  const detail = await get();
  assert.equal(detail.runtimeEventsProjected, true);
  assert.equal(detail.runtimeCursor.runId, "run");
  assert.equal(detail.runtimeCursor.index, 5002);
  assert.equal(detail.runtimeEvents.length, 3);
  assert.deepEqual(
    detail.messages.map((message) => message.role),
    ["user", "assistant"]
  );
  assert.ok(detail.viewBytes < 10000);
  assert.equal((await get()).viewRevision, detail.viewRevision);
  await appendFile(path, JSON.stringify({ type: "agent_end", messages: [] }) + "\n");
  const changed = await get();
  assert.notEqual(changed.viewRevision, detail.viewRevision);
  assert.equal(changed.runtimeCursor.index, 5003);
});
