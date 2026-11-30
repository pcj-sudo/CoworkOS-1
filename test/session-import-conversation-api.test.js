import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { startDashboard } from "./dashboard-fixture.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const message = (role, text) => ({
  type: "response_item",
  payload: {
    type: "message",
    role,
    content: [{ type: role === "assistant" ? "output_text" : "input_text", text }]
  }
});

test("existing imported conversations display source semantics without changing model history or treating carrier JSON as user queries", async (t) => {
  const dashboard = await startDashboard({ defaultProject: false });
  t.after(() => dashboard.stop());
  const sourcePath = join(await realpath(dashboard.root), "conversation-source.jsonl");
  const genuine =
    "真实用户问题：保留 **Markdown**、代码和 <environment_context>字面标签</environment_context>。";
  const spoof = JSON.stringify({
    format: "codex-historical-record-v1",
    record_id: "not-a-carrier",
    source_role: "tool_result",
    source: { output: "this is a real user's literal JSON" }
  });
  const output = "COMPLETE_TOOL_OUTPUT\n" + "line<&>\n".repeat(2000) + "OUTPUT_TAIL";
  const entries = [
    {
      type: "session_meta",
      payload: {
        id: "conversation-display-thread",
        cwd: "/historical/environment",
        timestamp: "2026-01-01T00:00:00Z"
      }
    },
    message(
      "developer",
      "Developer instructions are historical context, not a user query.\n" + "CTX".repeat(1000)
    ),
    message("user", genuine),
    {
      type: "response_item",
      payload: { type: "reasoning", summary: [{ type: "summary_text", text: "SOURCE_VISIBLE_REASONING" }] }
    },
    {
      type: "response_item",
      payload: {
        type: "function_call",
        name: "shell_command",
        call_id: "matched-call",
        arguments: '{"command":"echo <literal>"}'
      }
    },
    { type: "response_item", payload: { type: "function_call_output", call_id: "matched-call", output } },
    message("assistant", "Plain source assistant answer."),
    message("user", spoof),
    {
      type: "response_item",
      payload: {
        type: "function_call",
        name: "read_file",
        call_id: "unmatched-call",
        arguments: '{"path":"not-executed.txt"}'
      }
    }
  ];
  await writeFile(sourcePath, entries.map(JSON.stringify).join("\n") + "\n");
  async function call(path, body) {
    const r = await fetch(
      dashboard.base + path,
      body === undefined
        ? undefined
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
    );
    return { status: r.status, payload: await r.json() };
  }
  const preview = await call("/api/session-import/preview", {
    sourcePath,
    scope: { kind: "file", path: sourcePath },
    selfContained: true,
    consent: true
  });
  assert.equal(preview.status, 200, JSON.stringify(preview));
  assert.equal(preview.payload.status, "supported", JSON.stringify(preview));
  const prepared = await call("/api/session-import/prepare", {
    sourceHandle: preview.payload.sourceHandle,
    revision: preview.payload.revision,
    expectedWorkspaceRoot: preview.payload.workspaceRoot,
    api: "openai-responses",
    strategy: "T",
    model: "fixture-no-provider"
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared));
  const committed = await call(`/api/session-import/${prepared.payload.importId}/commit`, {});
  assert.equal(committed.payload.state, "committed");
  const taskRoot = join(dashboard.workspaceRoot, committed.payload.taskId);
  const contextPath = join(taskRoot, "agents/main/context/messages.json");
  const manifestPath = join(taskRoot, "imports/codex/manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const watched = [
    sourcePath,
    contextPath,
    manifestPath,
    manifest.coldSession.sessionFile,
    join(taskRoot, "imports/codex/records.json")
  ];
  const before = await Promise.all(watched.map(async (p) => hash(await readFile(p))));
  const text = (m) =>
    typeof m.content === "string" ? m.content : (m.content ?? []).map((b) => b.text ?? "").join("");
  const first = await call(`/api/tasks/${committed.payload.taskId}`);
  assert.equal(first.status, 200);
  const users = first.payload.messages.filter((m) => m.role === "user");
  assert.equal(users.length, 2, "only actual source user inputs open user queries");
  assert.deepEqual(users.map(text), [genuine, spoof]);
  assert.ok(users.every((m) => !m.historical));
  const historical = first.payload.messages.filter((m) => m.historical);
  assert.ok(historical.some((m) => m.historical.kind === "context"));
  assert.ok(historical.some((m) => m.historical.kind === "reasoning"));
  assert.ok(historical.some((m) => m.historical.kind === "tool-call"));
  assert.ok(historical.some((m) => m.historical.kind === "tool-result" && text(m).includes("OUTPUT_TAIL")));
  assert.ok(historical.some((m) => m.historical.kind === "notice"));
  assert.ok(historical.every((m) => m.role === "assistant"));
  assert.ok(
    first.payload.messages.some(
      (m) => m.role === "assistant" && !m.historical && text(m) === "Plain source assistant answer."
    )
  );
  const raw = JSON.parse(await readFile(contextPath, "utf8"));
  assert.ok(
    raw.filter((m) => m.role === "user").length > 2,
    "provider context retains original carrier transport roles"
  );
  assert.deepEqual(
    await Promise.all(watched.map(async (p) => hash(await readFile(p)))),
    before,
    "display reads do not rewrite sessions, archive or hashes"
  );
  await dashboard.restart();
  const reopened = await call(`/api/tasks/${committed.payload.taskId}`);
  assert.deepEqual(
    reopened.payload.messages,
    first.payload.messages,
    "already-imported records project after restart without reimport"
  );
  const session = SessionManager.open(manifest.coldSession.sessionFile);
  const next = JSON.stringify({
    format: "codex-migration-boundary-v1",
    notice: "a new real user's literal JSON"
  });
  session.appendMessage({ role: "user", content: next, timestamp: Date.now() });
  await writeFile(contextPath, JSON.stringify(session.buildSessionContext().messages));
  const continued = await call(`/api/tasks/${committed.payload.taskId}`);
  assert.deepEqual(continued.payload.messages.filter((m) => m.role === "user").map(text), [
    genuine,
    spoof,
    next
  ]);
  assert.equal(continued.payload.messages.filter((m) => m.historical).length, historical.length);
  assert.deepEqual(await readdir(join(taskRoot, "runs")), []);
});
