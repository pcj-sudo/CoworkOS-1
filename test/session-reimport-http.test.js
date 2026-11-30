import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDashboard } from "./dashboard-fixture.mjs";

// All mutation goes through the production HTTP boundary. The source and both
// generations live under isolated fixtures; this test never starts a model Run.
test("HTTP reimport after deletion creates one visible successor across Dashboard restart", async (t) => {
  const codexHome = await realpath(await mkdtemp(join(tmpdir(), "cowork-reimport-http-")));
  t.after(() => rm(codexHome, { recursive: true, force: true }));
  const sourceDirectory = join(codexHome, "sessions", "2026", "01", "02");
  await mkdir(sourceDirectory, { recursive: true });
  const sourceFile = join(sourceDirectory, "rollout-reimport.jsonl");
  const sourceBytes = Buffer.from(
    [
      {
        type: "session_meta",
        payload: { id: "reimport-thread", cwd: codexHome, timestamp: "2026-01-02T03:04:05Z" }
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "保留历史并重新导入" }]
        }
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Historical answer remains intact." }]
        }
      }
    ]
      .map(JSON.stringify)
      .join("\n") + "\n"
  );
  await writeFile(sourceFile, sourceBytes);
  const dashboard = await startDashboard({ env: { CODEX_HOME: codexHome } });
  t.after(() => dashboard.stop());
  async function request(path, method = "GET", body) {
    const response = await fetch(`${dashboard.base}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json() };
  }
  async function preview() {
    const discovery = await request("/api/session-import/discover");
    assert.equal(discovery.status, 200, JSON.stringify(discovery));
    const session = discovery.body.sessions.find((entry) => entry.threadId === "reimport-thread");
    assert.ok(session, "the same immutable source remains discoverable");
    const result = await request("/api/session-import/preview", "POST", {
      sourceId: session.sourceId,
      consent: true
    });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.body.status, "supported");
    return result.body;
  }
  const preparedFrom = async (source) =>
    request("/api/session-import/prepare", "POST", {
      sourceHandle: source.sourceHandle,
      revision: source.revision,
      expectedWorkspaceRoot: source.workspaceRoot,
      projectId: dashboard.projectId,
      model: "fixture-model",
      api: "openai-responses",
      strategy: "auto"
    });
  async function catalogContains(expectedId, absentId) {
    const result = await request("/api/tasks");
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.deepEqual(
      result.body.tasks.map((task) => task.taskId),
      expectedId ? [expectedId] : []
    );
    assert.ok(!result.body.tasks.some((task) => task.taskId === absentId));
    const project = result.body.projects.find((entry) => entry.projectId === dashboard.projectId);
    assert.ok(project, "the selected project remains visible even without a conversation");
    assert.deepEqual(
      project.tasks.map((task) => task.taskId),
      expectedId ? [expectedId] : []
    );
    assert.ok(!result.body.projects.flatMap((entry) => entry.tasks).some((task) => task.taskId === absentId));
  }
  const originalPreview = await preview();
  const original = await preparedFrom(originalPreview);
  assert.equal(original.status, 200, JSON.stringify(original));
  assert.equal(
    (await request(`/api/session-import/${original.body.importId}/commit`, "POST", {})).body.state,
    "committed"
  );
  await catalogContains(original.body.taskId);
  const duplicate = await preparedFrom(originalPreview);
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate));
  assert.equal(duplicate.body.importId, original.body.importId);
  assert.equal(duplicate.body.taskId, original.body.taskId);
  const oldReceipt = join(
    dashboard.workspaceRoot,
    ".session-imports",
    "operations",
    original.body.importId,
    "journal.json"
  );
  const receiptBytes = await readFile(oldReceipt);
  assert.equal((await request(`/api/tasks/${original.body.taskId}`, "DELETE")).status, 200);
  await catalogContains(undefined, original.body.taskId);
  await dashboard.restart();
  const missing = await request(`/api/session-import/${original.body.importId}/status`);
  assert.equal(missing.status, 200, JSON.stringify(missing));
  assert.equal(missing.body.state, "missing");
  const oldCommit = await request(`/api/session-import/${original.body.importId}/commit`, "POST", {});
  assert.equal(oldCommit.status, 400, JSON.stringify(oldCommit));
  assert.match(oldCommit.body.error, /missing/);
  await catalogContains(undefined, original.body.taskId);
  assert.deepEqual(
    await readFile(oldReceipt),
    receiptBytes,
    "status and stale commit do not rewrite the original receipt"
  );
  const sourceAgain = await preview();
  assert.equal(sourceAgain.revision, originalPreview.revision);
  const successors = await Promise.all([preparedFrom(sourceAgain), preparedFrom(sourceAgain)]);
  for (const successor of successors) assert.equal(successor.status, 200, JSON.stringify(successor));
  const successor = successors[0].body;
  assert.equal(successors[1].body.importId, successor.importId);
  assert.equal(successors[1].body.taskId, successor.taskId);
  assert.notEqual(successor.importId, original.body.importId);
  assert.notEqual(successor.taskId, original.body.taskId);
  await dashboard.restart();
  const committed = await request(`/api/session-import/${successor.importId}/commit`, "POST", {});
  assert.equal(committed.status, 200, JSON.stringify(committed));
  assert.equal(committed.body.state, "committed");
  assert.equal(committed.body.taskId, successor.taskId);
  await catalogContains(successor.taskId, original.body.taskId);
  const thirdPreview = await preview();
  const sameGeneration = await preparedFrom(thirdPreview);
  assert.equal(sameGeneration.status, 200, JSON.stringify(sameGeneration));
  assert.equal(sameGeneration.body.importId, successor.importId);
  assert.equal(sameGeneration.body.taskId, successor.taskId);
  assert.equal((await request(`/api/session-import/${original.body.importId}/status`)).body.state, "missing");
  assert.deepEqual(await readFile(oldReceipt), receiptBytes);
  assert.deepEqual(await readFile(sourceFile), sourceBytes);
  const detail = await request(`/api/tasks/${successor.taskId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.task.projectId, dashboard.projectId);
  assert.equal(detail.body.task.activeRunId, undefined);
  assert.equal(detail.body.runtime.active, false);
  await catalogContains(successor.taskId, original.body.taskId);
});
