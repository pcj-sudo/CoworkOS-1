import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { zstdCompressSync } from "node:zlib";
import { test } from "node:test";
import { startDashboard } from "./dashboard-fixture.mjs";
import { createSessionImportService } from "../dist/src/runtime/session-import/import-service.js";
import { protocolStream } from "./model-protocol-fixture.mjs";
import { auxiliaryRequestReply } from "./auxiliary-request.mjs";

// All source text is synthetic. The fixture never opens a personal Codex home.
function rollout() {
  const entries = [];
  const add = (type, payload) => entries.push({ timestamp: "2026-01-01T00:00:00Z", type, payload });
  add("session_meta", {
    id: "source-thread-fixture",
    cwd: "/source/project",
    cli_version: "0.153.4",
    history_mode: "legacy"
  });
  const item = (payload) => add("response_item", payload);
  item({ type: "message", role: "user", content: [{ type: "input_text", text: "SOURCE_USER_MARKER" }] });
  item({
    type: "function_call",
    call_id: "parallel_a",
    name: "source_edit",
    arguments: JSON.stringify({
      file_path: "target.js",
      old_string: "OLD_UNIQUE",
      new_string: "NEW_UNIQUE",
      extra: { offset: 7, limit: 91 }
    })
  });
  item({
    type: "function_call",
    call_id: "parallel_b",
    name: "source_read",
    arguments: JSON.stringify({ file_path: "other.js", offset: 33, limit: 77 })
  });
  item({ type: "function_call_output", call_id: "parallel_b", output: "RESULT_B_UNIQUE" });
  item({
    type: "function_call_output",
    call_id: "parallel_a",
    output: "x".repeat(17000) + "LONG_RESULT_TAIL_EVIDENCE"
  });
  item({
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "SOURCE_ASSISTANT_MARKER" }]
  });
  add("event_msg", { type: "agent_message", message: "SOURCE_ASSISTANT_MARKER" });
  item({
    type: "custom_tool_call",
    call_id: "patch_call",
    name: "apply_patch",
    input: "*** Begin Patch\n" + "Unicode 樱桃 🍒\n".repeat(230) + "PATCH_TAIL_EVIDENCE\n*** End Patch"
  });
  item({ type: "custom_tool_call_output", call_id: "patch_call", output: "PATCH_RESULT_UNIQUE" });
  item({
    type: "function_call",
    call_id: "missing_call",
    name: "old_side_effect",
    arguments: '{"value":"MISSING_RESULT_ARGUMENT"}'
  });
  return entries.map((value) => JSON.stringify(value)).join("\n") + "\n";
}

async function harness(
  t,
  api,
  replyFor,
  configOverride = {},
  enableCompaction = false,
  supportsImages = false,
  env = {}
) {
  const requests = [];
  const server = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ data: [{ id: "import-fixture" }] }));
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const auxiliary = auxiliaryRequestReply(body);
    if (!auxiliary) requests.push({ raw, body, path: request.url });
    response.writeHead(200, { "content-type": "text/event-stream" });
    const reply = auxiliary ?? (await replyFor?.(requests)) ?? { text: "NEW_COWORK_ANSWER" };
    response.end(protocolStream(api, reply));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dashboard = await startDashboard({
    modelEndpoint: `http://127.0.0.1:${server.address().port}`,
    model: "import-fixture",
    defaultProject: false,
    supportsImages,
    env,
    config: { api, mainMaxTokens: 64, ...configOverride }
  });
  await mkdir(join(dashboard.root, "pi"), { recursive: true });
  await writeFile(
    join(dashboard.root, "pi", "settings.json"),
    JSON.stringify({ retry: { enabled: false }, compaction: { enabled: enableCompaction } })
  );
  t.after(async () => {
    await dashboard.stop();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  async function post(path, body) {
    const response = await fetch(`${dashboard.base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    const payload = await response.json();
    assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(payload)}`);
    return payload;
  }
  async function settle(taskId) {
    for (let i = 0; i < 400; i++) {
      const detail = await (await fetch(`${dashboard.base}/api/tasks/${taskId}`)).json();
      if (!detail.runtime.active) {
        assert.equal(detail.task.status, "completed", JSON.stringify(detail));
        return detail;
      }
      await delay(50);
    }
    assert.fail("import continuation did not settle");
  }
  return { dashboard, requests, post, settle };
}

test(
  "large Codex source imports via discovery, preserves exact bytes and resumes after restart",
  { timeout: 120000 },
  async (t) => {
    const codexHome = await realpath(await mkdtemp(join(tmpdir(), "large-codex-source-")));
    t.after(() => rm(codexHome, { recursive: true, force: true }));
    const sessions = join(codexHome, "sessions");
    await mkdir(sessions);
    const id = "01938765-4321-7123-8234-123456789abc";
    const source = join(sessions, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
    const mib = 1024 * 1024;
    const bytes = (process.env.COWORK_TEST_CODEX_512_MIB === "1" ? 512 : 48) * mib;
    const row = (ordinal, type, payload) => JSON.stringify({ ordinal, type, payload }) + "\n";
    const user = (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
    const head = row(0, "session_meta", {
      id,
      session_id: id,
      history_mode: "paginated",
      title: "Large source fixture",
      cwd: codexHome
    });
    const oldRecords = Math.ceil(bytes / (24 * mib));
    const checkpoint = row(oldRecords + 1, "compacted", {
      message: "Read from replacement history",
      replacement_history: [user("CHECKPOINT_CONTEXT_512")],
      replacement_history_metadata: [{}]
    });
    const tail = row(oldRecords + 2, "response_item", user("AFTER_CHECKPOINT_512"));
    const file = await open(source, "wx", 0o600);
    try {
      await file.writeFile(head);
      let left = bytes - Buffer.byteLength(head + checkpoint + tail);
      for (let index = 1; index <= oldRecords; index++) {
        const target = Math.floor(left / (oldRecords - index + 1));
        const opening = "SUPERSEDED_SOURCE_512:";
        const overhead = Buffer.byteLength(row(index, "response_item", user(opening)));
        await file.writeFile(row(index, "response_item", user(opening + "x".repeat(target - overhead))));
        left -= target;
      }
      await file.writeFile(checkpoint + tail);
    } finally {
      await file.close();
    }
    assert.equal((await stat(source)).size, bytes);
    const f = await harness(t, "openai-responses", undefined, {}, false, false, { CODEX_HOME: codexHome });
    const listing = await (await fetch(f.dashboard.base + "/api/session-import/discover")).json();
    const selected = listing.sessions.find((session) => session.threadId === id);
    assert.ok(selected);
    const preview = await f.post("/api/session-import/preview", {
      sourceId: selected.sourceId,
      consent: true
    });
    assert.equal(preview.bytes, bytes);
    assert.equal(preview.status, "supported", JSON.stringify(preview.blockers));
    const { importId } = await f.post("/api/session-import/prepare", {
      sourceHandle: preview.sourceHandle,
      revision: preview.revision,
      expectedWorkspaceRoot: preview.workspaceRoot,
      model: "import-fixture",
      api: "openai-responses",
      strategy: "T"
    });
    const { taskId, state } = await f.post(`/api/session-import/${importId}/commit`, {});
    assert.equal(state, "committed");
    assert.equal(f.requests.length, 0);
    const hashFile = async (path) => {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      return hash.digest("hex");
    };
    const archive = join(f.dashboard.workspaceRoot, taskId, "imports", "codex");
    const { objects } = JSON.parse(await readFile(join(archive, "lineage.json"), "utf8"));
    const originalSha256 = await hashFile(source);
    assert.equal(objects[0].sha256, originalSha256);
    assert.equal(await hashFile(join(archive, "objects", objects[0].archiveName)), originalSha256);
    assert.equal(await hashFile(join(archive, "source.jsonl")), originalSha256);
    await f.dashboard.restart({ newPort: true });
    const reopened = await (await fetch(f.dashboard.base + "/api/tasks/" + taskId)).json();
    assert.equal(reopened.task.status, "created");
    const detail = await (await fetch(f.dashboard.base + `/api/session-import/${importId}/detail`)).json();
    assert.match(JSON.stringify(detail.records), /CHECKPOINT_CONTEXT_512/);
    await f.post(`/api/tasks/${taskId}/run`, {
      prompt: "FIRST_INPUT_AFTER_512_IMPORT",
      body: "FIRST_INPUT_AFTER_512_IMPORT"
    });
    await f.settle(taskId);
    assert.equal(f.requests.length, 1);
    const context = JSON.stringify(f.requests[0].body.input);
    assert.match(context, /CHECKPOINT_CONTEXT_512/);
    assert.match(context, /AFTER_CHECKPOINT_512/);
    assert.match(context, /FIRST_INPUT_AFTER_512_IMPORT/);
    assert.doesNotMatch(context, /SUPERSEDED_SOURCE_512/);
  }
);

for (const api of ["openai-completions", "openai-responses"]) {
  for (const strategy of ["auto", "T"]) {
    test(
      `Codex ${strategy} import preserves full history through real ${api} Main and restart`,
      { timeout: 60000 },
      async (t) => {
        const f = await harness(t, api);
        const source = join(await realpath(f.dashboard.root), "synthetic-rollout.jsonl");
        await writeFile(source, rollout());
        const importer = createSessionImportService({ workspaceRoot: f.dashboard.workspaceRoot });
        const preview = await importer.preview({
          sourcePath: source,
          scope: { kind: "file", path: source },
          selfContained: true
        });
        assert.equal(preview.status, "supported", JSON.stringify(preview));
        const prepared = await importer.prepare({
          sourceHandle: preview.sourceHandle,
          revision: preview.revision,
          api,
          strategy,
          nativeToolsVerified: true,
          metadata: { model: "import-fixture", goal: "Imported fixture" }
        });
        const committed = await importer.commit(prepared.importId);
        assert.equal(committed.state, "committed", JSON.stringify(committed));
        const taskId = committed.taskId;
        assert.equal(f.requests.length, 0, "import must not call provider or start Run");
        const before = await (await fetch(`${f.dashboard.base}/api/tasks/${taskId}`)).json();
        assert.equal(before.task.status, "created");
        assert.equal(before.task.activeRunId, undefined);
        const raw = await readFile(
          join(f.dashboard.workspaceRoot, taskId, "imports", "codex", "source.jsonl"),
          "utf8"
        );
        assert.equal(raw, rollout(), "archive preserves all source bytes");
        // Cold session contents and provider body are the independent fidelity gates.
        await f.post(`/api/tasks/${taskId}/run`, { prompt: "FIRST_NEW_INPUT", body: "FIRST_NEW_INPUT" });
        await f.settle(taskId);
        assert.equal(f.requests.length, 1);
        const body = f.requests[0].body;
        const context = JSON.stringify(body.input ?? body.messages);
        for (const marker of [
          "SOURCE_USER_MARKER",
          "SOURCE_ASSISTANT_MARKER",
          "OLD_UNIQUE",
          "NEW_UNIQUE",
          "LONG_RESULT_TAIL_EVIDENCE",
          "RESULT_B_UNIQUE",
          "PATCH_TAIL_EVIDENCE",
          "PATCH_RESULT_UNIQUE",
          "MISSING_RESULT_ARGUMENT",
          "FIRST_NEW_INPUT"
        ])
          assert.ok(context.includes(marker), `missing wire evidence ${marker}`);
        const currentTools = JSON.stringify(body.tools);
        assert.doesNotMatch(currentTools, /source_edit|source_read|old_side_effect/);
        assert.doesNotMatch(context, /No result provided/);
        assert.equal(
          context.split("SOURCE_ASSISTANT_MARKER").length - 1,
          1,
          "UI mirror not repeated in model input"
        );
        if (strategy === "auto") {
          if (api === "openai-completions")
            assert.ok(body.messages.some((message) => message.tool_calls?.length === 2));
          else
            assert.equal(
              body.input.filter((item) => item.type === "function_call" && /^codex_history_/.test(item.name))
                .length,
              2
            );
        }
        await f.dashboard.restart({ newPort: true });
        await f.post(`/api/tasks/${taskId}/run`, {
          prompt: "AFTER_RESTART_INPUT",
          body: "AFTER_RESTART_INPUT"
        });
        await f.settle(taskId);
        assert.equal(f.requests.length, 2);
        const restored = JSON.stringify(f.requests[1].body.input ?? f.requests[1].body.messages);
        for (const marker of [
          "LONG_RESULT_TAIL_EVIDENCE",
          "PATCH_TAIL_EVIDENCE",
          "FIRST_NEW_INPUT",
          "NEW_COWORK_ANSWER",
          "AFTER_RESTART_INPUT"
        ])
          assert.ok(restored.includes(marker), `restart lost ${marker}`);
        assert.equal((await importer.commit(prepared.importId)).taskId, taskId);
        assert.ok(raw.includes("LONG_RESULT_TAIL_EVIDENCE"));
      }
    );
  }
}

for (const api of ["openai-completions", "openai-responses"]) {
  test(
    `Imported tools cannot execute and new current tools produce real results: ${api}`,
    { timeout: 60000 },
    async (t) => {
      const f = await harness(t, api, (requests) =>
        requests.length === 1
          ? { name: "old_side_effect", arguments: { value: "MISSING_RESULT_ARGUMENT" } }
          : requests.length === 2
            ? { name: "bash", arguments: { command: "printf NEW_LIVE_TOOL_RESULT" } }
            : { text: "NEW_COWORK_ANSWER" }
      );
      const source = join(await realpath(f.dashboard.root), "synthetic-rollout.jsonl");
      await writeFile(source, rollout());
      const service = createSessionImportService({ workspaceRoot: f.dashboard.workspaceRoot });
      const preview = await service.preview({
        sourcePath: source,
        scope: { kind: "file", path: source },
        selfContained: true
      });
      const prepared = await service.prepare({
        sourceHandle: preview.sourceHandle,
        revision: preview.revision,
        api,
        strategy: "T",
        metadata: { goal: "Imported fixture", model: "import-fixture" }
      });
      const result = await service.commit(prepared.importId);
      await f.post(`/api/tasks/${result.taskId}/run`, {
        prompt: "VERIFY_CURRENT_STATE",
        body: "VERIFY_CURRENT_STATE"
      });
      await f.settle(result.taskId);
      assert.equal(f.requests.length, 3);
      const afterRejected = JSON.stringify(f.requests[1].body.input ?? f.requests[1].body.messages);
      assert.match(afterRejected, /not found|Unknown tool|unknown tool|not available|does not exist/i);
      const afterLive = JSON.stringify(f.requests[2].body.input ?? f.requests[2].body.messages);
      assert.match(afterLive, /NEW_LIVE_TOOL_RESULT/);
      assert.ok(f.requests[2].body.tools.length > 0);
    }
  );
}

for (const api of ["openai-completions", "openai-responses"]) {
  test(
    `paginated zstd checkpoint/rollback survives real ${api} Main and restart`,
    { timeout: 60000 },
    async (t) => {
      const f = await harness(t, api);
      const uuid = "01944444-4444-7444-8444-444444444444";
      const source = join(await realpath(f.dashboard.root), `rollout-2026-11-20T00-00-00-${uuid}.jsonl.zst`);
      const entries = [];
      const add = (type, payload) =>
        entries.push({ timestamp: "2026-11-20T00:00:00Z", ordinal: entries.length, type, payload });
      const msg = (text, role = "user") => ({
        type: "message",
        role,
        content: [{ type: role === "user" ? "input_text" : "output_text", text }]
      });
      add("session_meta", {
        id: uuid,
        session_id: uuid,
        cwd: "/source/project",
        cli_version: "0.167.0-alpha.4.1",
        history_mode: "paginated"
      });
      add("response_item", msg("OLD_CONTEXT_EXCLUDED_BY_CHECKPOINT"));
      const replacement = [
        msg("NEW_PAGINATED_CHECKPOINT_USER"),
        {
          type: "custom_tool_call",
          call_id: "checkpoint-patch",
          name: "apply_patch",
          input:
            "*** Begin Patch\\n" + "完整 Unicode 🍒\\n".repeat(400) + "PAGINATED_PATCH_TAIL\\n*** End Patch"
        },
        {
          type: "custom_tool_call_output",
          call_id: "checkpoint-patch",
          output: "x".repeat(17000) + "PAGINATED_RESULT_TAIL"
        },
        msg("NEW_PAGINATED_CHECKPOINT_ANSWER", "assistant")
      ];
      add("compacted", {
        message: "SUMMARY_MUST_NOT_REPLACE_MODEL_ITEMS",
        replacement_history: replacement,
        replacement_history_metadata: replacement.map(() => ({})),
        window_number: 2,
        retained_context: {
          verified_answers: [],
          user_messages: [],
          assistant_messages: [],
          incomplete: false,
          user_messages_incomplete: false,
          assistant_messages_incomplete: false,
          next_order: 0
        }
      });
      add("event_msg", { type: "task_started", turn_id: "rolled-back" });
      add("response_item", msg("PAGINATED_ROLLED_BACK_USER"));
      add("response_item", msg("PAGINATED_ROLLED_BACK_ANSWER", "assistant"));
      add("event_msg", {
        type: "task_complete",
        turn_id: "rolled-back",
        last_agent_message: "PAGINATED_ROLLED_BACK_ANSWER"
      });
      add("event_msg", { type: "thread_rolled_back", num_turns: 1 });
      const encodeFrame = (rows) => zstdCompressSync(Buffer.from(rows.map(JSON.stringify).join("\n") + "\n"));
      await writeFile(
        source,
        Buffer.concat([encodeFrame(entries.slice(0, 3)), encodeFrame(entries.slice(3))])
      );
      const service = createSessionImportService({ workspaceRoot: f.dashboard.workspaceRoot });
      const preview = await service.preview({
        sourcePath: source,
        scope: { kind: "file", path: source },
        selfContained: true
      });
      assert.equal(preview.status, "supported", JSON.stringify(preview));
      const prepared = await service.prepare({
        sourceHandle: preview.sourceHandle,
        revision: preview.revision,
        api,
        strategy: "T",
        metadata: { goal: "New format", model: "import-fixture" }
      });
      const committed = await service.commit(prepared.importId);
      assert.equal(committed.state, "committed");
      assert.equal(f.requests.length, 0);
      await f.post(`/api/tasks/${committed.taskId}/run`, {
        prompt: "NEW_PAGINATED_CONTINUATION",
        body: "NEW_PAGINATED_CONTINUATION"
      });
      await f.settle(committed.taskId);
      let wire = JSON.stringify(f.requests[0].body.input ?? f.requests[0].body.messages);
      for (const marker of [
        "NEW_PAGINATED_CHECKPOINT_USER",
        "NEW_PAGINATED_CHECKPOINT_ANSWER",
        "PAGINATED_PATCH_TAIL",
        "PAGINATED_RESULT_TAIL",
        "NEW_PAGINATED_CONTINUATION"
      ])
        assert.ok(wire.includes(marker), `missing ${marker}`);
      for (const marker of [
        "OLD_CONTEXT_EXCLUDED_BY_CHECKPOINT",
        "PAGINATED_ROLLED_BACK_USER",
        "PAGINATED_ROLLED_BACK_ANSWER",
        "SUMMARY_MUST_NOT_REPLACE_MODEL_ITEMS"
      ])
        assert.ok(!wire.includes(marker), `replayed excluded source ${marker}`);
      assert.doesNotMatch(
        JSON.stringify(f.requests[0].body.tools),
        /checkpoint-patch|codex_history_apply_patch/
      );
      await f.dashboard.restart({ newPort: true });
      await f.post(`/api/tasks/${committed.taskId}/run`, {
        prompt: "NEW_PAGINATED_AFTER_RESTART",
        body: "NEW_PAGINATED_AFTER_RESTART"
      });
      await f.settle(committed.taskId);
      wire = JSON.stringify(f.requests[1].body.input ?? f.requests[1].body.messages);
      assert.ok(wire.includes("PAGINATED_RESULT_TAIL"));
      assert.ok(wire.includes("NEW_PAGINATED_AFTER_RESTART"));
      assert.ok(!wire.includes("PAGINATED_ROLLED_BACK_USER"));
    }
  );
}

test(
  "real Main preserves over-budget import without HTTP when automatic compaction is disabled",
  { timeout: 30000 },
  async (t) => {
    const f = await harness(t, "openai-completions", undefined, { contextWindow: 16384 }, false);
    const source = join(await realpath(f.dashboard.root), "synthetic-rollout.jsonl");
    await writeFile(source, rollout());
    const service = createSessionImportService({ workspaceRoot: f.dashboard.workspaceRoot });
    const preview = await service.preview({
      sourcePath: source,
      scope: { kind: "file", path: source },
      selfContained: true
    });
    const prepared = await service.prepare({
      sourceHandle: preview.sourceHandle,
      revision: preview.revision,
      api: "openai-completions",
      strategy: "T",
      metadata: { goal: "Imported fixture", model: "import-fixture" }
    });
    const result = await service.commit(prepared.importId);
    await f.post(`/api/tasks/${result.taskId}/run`, { prompt: "DO_NOT_TRUNCATE", body: "DO_NOT_TRUNCATE" });
    let detail;
    for (let i = 0; i < 300; i++) {
      detail = await (await fetch(`${f.dashboard.base}/api/tasks/${result.taskId}`)).json();
      if (!detail.runtime.active) break;
      await delay(50);
    }
    assert.equal(detail.runtime.active, false);
    assert.equal(detail.task.status, "failed", JSON.stringify(detail));
    assert.equal(f.requests.length, 0, "neither summary nor normal provider request may be sent");
    const manifest = JSON.parse(
      await readFile(
        join(f.dashboard.workspaceRoot, result.taskId, "imports", "codex", "manifest.json"),
        "utf8"
      )
    );
    const native = await readFile(manifest.coldSession.sessionFile, "utf8");
    assert.ok(native.includes("LONG_RESULT_TAIL_EVIDENCE"));
    assert.equal(
      native
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse)
        .filter((entry) => entry.type === "compaction").length,
      0
    );
  }
);

for (const initialFailure of [false, true, "cancel"])
  test(
    `over-budget import compacts in the same native session and cold resumes (initial failure=${initialFailure})`,
    { timeout: 60000 },
    async (t) => {
      let failSummary = initialFailure;
      let releaseSummary;
      const f = await harness(
        t,
        "openai-completions",
        () => {
          if (failSummary) {
            const mode = failSummary;
            failSummary = false;
            if (mode === "cancel")
              return new Promise((resolve) => {
                releaseSummary = () => resolve({ text: "CANCELLED_SUMMARY_MUST_NOT_COMMIT" });
              });
            return { text: "" };
          }
          return { text: "NEW_COWORK_ANSWER" };
        },
        { contextWindow: 131072 },
        true
      );
      const source = join(await realpath(f.dashboard.root), "large-synthetic.jsonl");
      const rows = rollout().trim().split("\n").map(JSON.parse);
      for (let i = 0; i < 40; i++)
        rows.push({
          type: "response_item",
          payload: {
            type: "message",
            role: i % 2 ? "assistant" : "user",
            content: [
              {
                type: i % 2 ? "output_text" : "input_text",
                text: `OLD_SEGMENT_${i}\n` + "bounded historical evidence ".repeat(1000)
              }
            ]
          }
        });
      const original = rows.map(JSON.stringify).join("\n") + "\n";
      await writeFile(source, original);
      const service = createSessionImportService({ workspaceRoot: f.dashboard.workspaceRoot });
      const preview = await service.preview({
        sourcePath: source,
        scope: { kind: "file", path: source },
        selfContained: true
      });
      const prepared = await service.prepare({
        sourceHandle: preview.sourceHandle,
        revision: preview.revision,
        api: "openai-completions",
        strategy: "T",
        metadata: { goal: "Bounded import", model: "import-fixture" }
      });
      const result = await service.commit(prepared.importId);
      const manifest = JSON.parse(
        await readFile(
          join(f.dashboard.workspaceRoot, result.taskId, "imports", "codex", "manifest.json"),
          "utf8"
        )
      );
      await f.post(`/api/tasks/${result.taskId}/run`, {
        prompt: "CURRENT_USER_ONCE",
        body: "CURRENT_USER_ONCE"
      });
      if (initialFailure) {
        if (initialFailure === "cancel") {
          for (let i = 0; i < 300 && !releaseSummary; i++) await delay(20);
          assert.ok(releaseSummary, "summary request started before cancellation");
          await f.post(`/api/tasks/${result.taskId}/action`, { action: "cancel" });
          releaseSummary();
        }
        let failed;
        for (let i = 0; i < 300; i++) {
          failed = await (await fetch(`${f.dashboard.base}/api/tasks/${result.taskId}`)).json();
          if (!failed.runtime.active) break;
          await delay(50);
        }
        assert.equal(failed.task.status, initialFailure === "cancel" ? "cancelled" : "failed");
        assert.equal(f.requests.length, 1, "failed hook cannot fall back to unbounded native summary");
        const selection = JSON.parse(
          await readFile(
            join(f.dashboard.workspaceRoot, result.taskId, "sessions", "main", "selected-session.json"),
            "utf8"
          )
        );
        const entries = (await readFile(selection.sessionFile, "utf8")).trim().split("\n").map(JSON.parse);
        assert.equal(entries.filter((entry) => entry.type === "compaction").length, 0);
        assert.ok(JSON.stringify(entries).includes("LONG_RESULT_TAIL_EVIDENCE"));
        await f.dashboard.restart({ newPort: true });
        await f.post(`/api/tasks/${result.taskId}/run`, {
          prompt: "RETRY_AFTER_SUMMARY_FAILURE",
          body: "RETRY_AFTER_SUMMARY_FAILURE"
        });
      }
      await f.settle(result.taskId);
      const selected = JSON.parse(
        await readFile(
          join(f.dashboard.workspaceRoot, result.taskId, "sessions", "main", "selected-session.json"),
          "utf8"
        )
      );
      const native = (await readFile(selected.sessionFile, "utf8")).trim().split("\n").map(JSON.parse);
      assert.equal(
        native.filter((entry) => entry.type === "compaction").length,
        1,
        JSON.stringify({
          requests: f.requests.map(({ raw }) => ({
            bytes: raw.length,
            summary: raw.includes("Historical segment")
          })),
          types: native.map((entry) => entry.type)
        })
      );
      assert.equal(
        native.filter(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            JSON.stringify(entry.message).includes("CURRENT_USER_ONCE")
        ).length,
        initialFailure === "cancel" ? 0 : 1
      );
      assert.ok(f.requests.length > 2, "bounded native summary must issue multiple requests");
      assert.ok(f.requests.length < 35, "adjacent source blocks must be packed, not one HTTP call per block");
      for (const { raw } of f.requests.slice(0, -1))
        assert.ok(Buffer.byteLength(raw) < 60000, "summary request bounded");
      assert.ok(
        f.requests.at(-1).raw.includes(initialFailure ? "RETRY_AFTER_SUMMARY_FAILURE" : "CURRENT_USER_ONCE")
      );
      assert.equal(
        await readFile(
          join(f.dashboard.workspaceRoot, result.taskId, "imports", "codex", "source.jsonl"),
          "utf8"
        ),
        original
      );
      await f.dashboard.restart({ newPort: true });
      await f.post(`/api/tasks/${result.taskId}/run`, {
        prompt: "AFTER_NATIVE_RESTART",
        body: "AFTER_NATIVE_RESTART"
      });
      await f.settle(result.taskId);
      assert.ok(f.requests.at(-1).raw.includes("AFTER_NATIVE_RESTART"));
    }
  );

for (const api of ["openai-completions", "openai-responses"]) {
  for (const supportsImages of [true, false]) {
    test(
      `Imported image visibility before ${api} HTTP (image model=${supportsImages})`,
      { timeout: 30000 },
      async (t) => {
        const f = await harness(t, api, undefined, {}, false, supportsImages);
        const source = join(await realpath(f.dashboard.root), "image-rollout.jsonl");
        const image =
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH6sAAAAASUVORK5CYII=";
        await writeFile(
          source,
          [
            { type: "session_meta", payload: { id: "image-fixture", history_mode: "legacy" } },
            {
              type: "response_item",
              payload: {
                type: "message",
                role: "user",
                content: [
                  { type: "input_text", text: "IMAGE_SOURCE_MARKER" },
                  { type: "input_image", image_url: image }
                ]
              }
            }
          ]
            .map(JSON.stringify)
            .join("\n") + "\n"
        );
        const service = createSessionImportService({ workspaceRoot: f.dashboard.workspaceRoot });
        const preview = await service.preview({
          sourcePath: source,
          scope: { kind: "file", path: source },
          selfContained: true
        });
        const prepared = await service.prepare({
          sourceHandle: preview.sourceHandle,
          revision: preview.revision,
          api,
          strategy: "T",
          metadata: { goal: "Image fixture", model: "import-fixture" }
        });
        const result = await service.commit(prepared.importId);
        await f.post(`/api/tasks/${result.taskId}/run`, { prompt: "CHECK_IMAGE", body: "CHECK_IMAGE" });
        if (supportsImages) {
          await f.settle(result.taskId);
          assert.equal(f.requests.length, 1);
          assert.ok(f.requests[0].raw.includes(image));
        } else {
          let detail;
          for (let i = 0; i < 300; i++) {
            detail = await (await fetch(`${f.dashboard.base}/api/tasks/${result.taskId}`)).json();
            if (!detail.runtime.active) break;
            await delay(50);
          }
          assert.equal(detail.runtime.active, false);
          assert.equal(detail.task.status, "failed");
          assert.equal(f.requests.length, 0, "SDK may not silently replace imported images");
        }
      }
    );
  }
}
