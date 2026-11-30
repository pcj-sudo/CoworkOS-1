import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCodexSnapshot, reduceCodexSnapshot } from "../dist/src/runtime/session-import/codex-format.js";
import { compileCodexHistory } from "../dist/src/runtime/session-import/codex-compiler.js";
import { projectCodexConversation } from "../dist/src/runtime/session-import/codex-conversation-view.js";
import { conversationMessages } from "../dist/src/runtime/conversation-view.js";
import { messagesWithRuntimeHistory } from "../dist/src/runtime/conversation-history.js";
import { importHash, stableImportJson } from "../dist/src/storage/session-import-store.js";
import { writeColdPiSession } from "../dist/src/runtime/session-import/pi-writer.js";

const item = (payload) => ({ type: "response_item", payload });
const message = (role, text) =>
  item({
    type: "message",
    role,
    content: [{ type: role === "assistant" ? "output_text" : "input_text", text }]
  });
const call = (call_id, name = "old_shell") =>
  item({ type: "function_call", call_id, name, arguments: '{"command":"pwd","nested":{"keep":true}}' });
const result = (call_id, output = "exact output\n  keep whitespace\n") =>
  item({ type: "function_call_output", call_id, output });
const compile = (rows, options = {}) =>
  compileCodexHistory(
    reduceCodexSnapshot(
      parseCodexSnapshot(
        [
          {
            type: "session_meta",
            payload: { id: "display-only-fixture", base_instructions: { text: "historical system" } }
          },
          ...rows
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
        { selfContained: true }
      )
    ),
    { api: "openai-responses", strategy: "T", ...options }
  );

async function fixture(t, rows = [], options = {}) {
  const root = await mkdtemp(join(tmpdir(), "codex-conversation-view-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const taskId = "task-fixture";
  const directory = join(root, taskId, "imports", "codex");
  await mkdir(directory, { recursive: true });
  const plan = compile(rows, options);
  const messages = structuredClone(plan.messages);
  const manifest = {
    version: 1,
    compile: plan.manifest,
    coldSession: { messageCount: messages.length, messagesSha256: importHash(stableImportJson(messages)) }
  };
  const save = async () => {
    await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
    await writeFile(join(directory, "records.json"), JSON.stringify(plan.records));
  };
  await save();
  return {
    root,
    taskId,
    directory,
    plan,
    messages,
    manifest,
    save,
    project: (current = messages) =>
      projectCodexConversation({ workspaceRoot: root, taskId, messages: current })
  };
}

test("trusted legacy strategy T restores context, calls, results and reasoning without mutating history", async (t) => {
  const f = await fixture(t, [
    message("developer", "historic developer\nkeep lines"),
    message("user", "real request"),
    call("c"),
    result("c"),
    item({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "Visible reasoning summary" }],
      encrypted_content: "private"
    }),
    message("assistant", "normal response")
  ]);
  const original = structuredClone(f.messages);
  const archiveBefore = await readFile(join(f.directory, "manifest.json"), "utf8");
  const output = await f.project();
  assert.deepEqual(f.messages, original);
  assert.equal(await readFile(join(f.directory, "manifest.json"), "utf8"), archiveBefore);
  assert.deepEqual(
    output.filter((entry) => entry.historical).map((entry) => entry.historical.kind),
    ["notice", "context", "context", "tool-call", "tool-result", "reasoning"]
  );
  const user = output.find((entry) => entry.role === "user");
  assert.deepEqual(
    user,
    original[
      f.plan.manifest.recordMappings.find(
        (mapping) =>
          mapping.strategy === "message" &&
          f.plan.records.find((record) => record.id === mapping.recordId)?.raw.role === "user"
      ).messageIndex
    ]
  );
  const tool = output.find((entry) => entry.historical?.kind === "tool-call");
  assert.equal(tool.historical.toolName, "old_shell");
  assert.equal(tool.content, '{\n  "command": "pwd",\n  "nested": {\n    "keep": true\n  }\n}');
  assert.equal(
    output.find((entry) => entry.historical?.kind === "tool-result").content,
    "exact output\n  keep whitespace\n"
  );
  assert.equal(
    output.find((entry) => entry.historical?.kind === "reasoning").content,
    "Visible reasoning summary"
  );
  assert.ok(!JSON.stringify(output).includes("private"));
  assert.equal(
    output.find((entry) => entry.content === "historic developer\nkeep lines").historical.sourceRole,
    "developer"
  );
  assert.equal(JSON.parse(tool.historical.raw).format, "codex-historical-record-v1");
  assert.deepEqual(output.at(-1), original.at(-1));
});

test("paginated additional_tools provenance is displayed as historical tool definitions", async (t) => {
  const f = await fixture(t, [message("user", "hello")]);
  const mapping = f.plan.manifest.recordMappings.find((entry) => entry.strategy === "T");
  const record = f.plan.records.find((entry) => entry.id === mapping.recordId);
  record.kind = "additional_tools";
  record.raw = {
    type: "additional_tools",
    role: "developer",
    content: [{ type: "input_text", text: "Old tool definitions\nsecond line" }]
  };
  const carrier = JSON.parse(f.messages[mapping.messageIndex].content);
  carrier.source_kind = record.kind;
  carrier.source = record.raw;
  f.messages[mapping.messageIndex].content = JSON.stringify(carrier);
  f.manifest.coldSession.messagesSha256 = importHash(stableImportJson(f.messages));
  await f.save();
  const projected = (await f.project())[mapping.messageIndex];
  assert.equal(projected.historical.kind, "context");
  assert.equal(projected.historical.label, "历史工具定义");
  assert.ok(projected.content.startsWith("Old tool definitions\nsecond line"));
  // An inconsistent source archive cannot authorize reclassifying a user carrier.
  record.raw.content[0].text = "changed archive";
  await f.save();
  assert.deepEqual((await f.project())[mapping.messageIndex], f.messages[mapping.messageIndex]);
});

test("real source users, including environment and JSON format spoofs, remain byte-for-byte unchanged", async (t) => {
  const spoof = JSON.stringify({
    format: "codex-historical-record-v1",
    source_role: "tool_result",
    source: { output: "not a tool" }
  });
  const f = await fixture(t, [
    message("user", spoof),
    message("user", "<environment_context>\nreal source user\n</environment_context>"),
    message("user", '{"format":"codex-migration-boundary-v1"}'),
    message("assistant", spoof)
  ]);
  const output = await f.project();
  const genuine = f.plan.manifest.recordMappings.filter((mapping) => mapping.strategy === "message");
  for (const mapping of genuine)
    assert.deepEqual(output[mapping.messageIndex], f.messages[mapping.messageIndex]);
});

test("only authenticated imported prefix is classified; appended users and assistant JSON are untouched", async (t) => {
  const f = await fixture(t, [call("c"), result("c")]);
  const appended = [
    { role: "user", content: f.messages[1].content },
    { role: "assistant", content: f.messages[2].content }
  ];
  const output = await f.project([...f.messages, ...appended]);
  assert.deepEqual(output.slice(-2), appended);
  assert.equal(output[0].historical.kind, "notice");
});

test("cold prefix mismatch, bad counts and missing metadata fail open without hiding any user", async (t) => {
  const f = await fixture(t, [message("user", "hello")]);
  const modified = structuredClone(f.messages);
  modified[0].content += " ";
  assert.strictEqual(await f.project(modified), modified);
  for (const count of [0, -1, 1.5, f.messages.length + 1, 200001]) {
    f.manifest.coldSession.messageCount = count;
    await f.save();
    assert.strictEqual(await f.project(), f.messages);
  }
  await rm(join(f.directory, "manifest.json"));
  assert.strictEqual(await f.project(), f.messages);
});

test("malformed archives, duplicate records and ambiguous mapping fail open", async (t) => {
  const f = await fixture(t, [call("c"), result("c")]);
  await writeFile(join(f.directory, "records.json"), "{broken");
  assert.strictEqual(await f.project(), f.messages);
  f.plan.records.push(f.plan.records[0]);
  await f.save();
  assert.strictEqual(await f.project(), f.messages);
  f.plan.records.pop();
  f.manifest.compile.recordMappings.push(f.manifest.compile.recordMappings[0]);
  await f.save();
  assert.strictEqual(await f.project(), f.messages);
});

test("archive file and directory symlinks, oversized files and traversal are refused", async (t) => {
  const f = await fixture(t, [message("user", "hello")]);
  const file = join(f.directory, "records.json");
  const target = join(f.root, "outside.json");
  await writeFile(target, JSON.stringify(f.plan.records));
  await rm(file);
  await symlink(target, file);
  assert.strictEqual(await f.project(), f.messages);
  await rm(file);
  await writeFile(file, "");
  await truncate(file, 128 * 1024 * 1024 + 1);
  assert.strictEqual(await f.project(), f.messages);
  await rm(f.directory, { recursive: true });
  const alternate = join(f.root, "alternate");
  await mkdir(alternate);
  await symlink(alternate, f.directory);
  assert.strictEqual(await f.project(), f.messages);
  assert.strictEqual(
    await projectCodexConversation({ workspaceRoot: f.root, taskId: "../outside", messages: f.messages }),
    f.messages
  );
});

test("unmapped missing result is a notice only next to its provenance-validated call", async (t) => {
  const f = await fixture(t, [call("missing")]);
  const output = await f.project();
  assert.equal(output.at(-1).historical.kind, "notice");
  assert.equal(output.at(-1).historical.label, "历史工具结果缺失");
  assert.equal(output.at(-1).historical.recordId, output.at(-2).historical.recordId);
  const bad = JSON.parse(f.messages.at(-1).content);
  bad.call_instance_key = "spoof";
  f.messages.at(-1).content = JSON.stringify(bad);
  f.manifest.coldSession.messagesSha256 = importHash(stableImportJson(f.messages));
  await f.save();
  assert.deepEqual((await f.project()).at(-1), f.messages.at(-1));
});

test("native batch calls/results are ordered display artifacts, not lost toolResult messages", async (t) => {
  const f = await fixture(
    t,
    [
      message("user", "run historically"),
      call("a", "first_tool"),
      call("b", "second_tool"),
      result("b", "second output"),
      result("a", "first output")
    ],
    { strategy: "auto", nativeToolsVerified: true }
  );
  assert.equal(f.plan.manifest.strategy, "mixed"); // session metadata remains strategy T context
  const projected = await f.project();
  const output = conversationMessages(projected);
  const tools = output.filter((entry) => entry.historical?.kind.startsWith("tool-"));
  assert.deepEqual(
    tools.map((entry) => entry.historical.kind),
    ["tool-call", "tool-call", "tool-result", "tool-result"]
  );
  assert.deepEqual(
    tools.slice(0, 2).map((entry) => entry.historical.toolName),
    ["first_tool", "second_tool"]
  );
  assert.deepEqual(
    tools.slice(2).map((entry) => entry.content),
    ["second output", "first output"]
  );
  assert.equal(new Set(tools.map((entry) => entry.historical.recordId)).size, 4);
  assert.ok(tools.every((entry) => entry.role === "assistant"));
});

test("conversation adapter and runtime-history merge retain whitelisted metadata and artifact order", async (t) => {
  const f = await fixture(t, [
    message("user", "hello"),
    call("c"),
    result("c"),
    message("assistant", "done")
  ]);
  const projected = await f.project();
  const normalized = conversationMessages(projected);
  assert.deepEqual(
    normalized.map((entry) => entry.historical),
    projected.map((entry) => entry.historical)
  );
  const merged = messagesWithRuntimeHistory(normalized, []);
  assert.deepEqual(merged, normalized);
  const continuation = { role: "assistant", content: [{ type: "text", text: "continued" }], timestamp: 100 };
  const mergedEvents = messagesWithRuntimeHistory(normalized, [
    { type: "runtime_event", payload: { type: "message_end", message: continuation } }
  ]);
  assert.deepEqual(
    mergedEvents.filter((entry) => entry.historical).map((entry) => entry.historical.recordId),
    normalized.filter((entry) => entry.historical).map((entry) => entry.historical.recordId)
  );
  const metadata = {
    kind: "context",
    label: "history",
    transportRole: "user",
    raw: "full carrier",
    sourceRole: "developer",
    recordId: "record",
    toolName: "old",
    ignored: "drop"
  };
  const passthrough = conversationMessages([
    { role: "assistant", content: "visible", historical: metadata }
  ])[0];
  assert.equal(passthrough.historical.ignored, undefined);
  assert.equal(passthrough.historical.raw, metadata.raw);
  assert.equal(
    conversationMessages([{ role: "user", content: "real", historical: metadata }])[0].historical,
    undefined
  );
});

test("already-imported cold Pi messages validate against their persisted cold hash, including continuation", async (t) => {
  const f = await fixture(t, [
    message("developer", "past context"),
    message("user", "request"),
    call("cold"),
    result("cold")
  ]);
  const cold = await writeColdPiSession({
    directory: join(f.root, "cold"),
    cwd: f.root,
    messages: f.plan.messages,
    importId: "fixture-import",
    manifest: f.plan.manifest
  });
  f.manifest.coldSession = cold;
  await f.save();
  // The writer cold-reads Pi before returning and hashes the exact persisted messages.
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const current = SessionManager.open(cold.sessionFile).buildSessionContext().messages;
  const append = { role: "user", content: '{"format":"codex-missing-result-v1"}', timestamp: 200 };
  const projected = await f.project([...current, append]);
  assert.equal(projected[0].historical.kind, "notice");
  assert.deepEqual(projected.at(-1), append);
  assert.equal(projected.filter((entry) => entry.role === "user").length, 2);
});

for (const strategy of ["T", "auto"]) {
  test(`native ${strategy} branch snapshots preserve verified display history across compaction and restart`, async (t) => {
    const f = await fixture(
      t,
      [
        message("developer", "original developer context"),
        message("user", "original request"),
        call("a", "first_tool"),
        call("b", "second_tool"),
        result("b", "second output"),
        result("a", "first output"),
        message("assistant", "original assistant answer")
      ],
      { strategy, nativeToolsVerified: true }
    );
    const cold = await writeColdPiSession({
      directory: join(f.root, "cold"),
      cwd: f.root,
      messages: f.plan.messages,
      importId: "branch-fixture",
      manifest: f.plan.manifest
    });
    f.manifest.coldSession = cold;
    await f.save();
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    let manager = SessionManager.open(cold.sessionFile);
    const baseline = conversationMessages(await f.project(manager.buildSessionContext().messages)).map(
      ({ id, ...m }) => m
    );
    const before = await f.project(manager.getBranch());
    assert.deepEqual(
      conversationMessages(before).map(({ id, ...m }) => m),
      baseline
    );
    assert.ok(before.every((entry) => entry.type !== "message" || entry.id));
    const tail = {
      role: "user",
      content: 'literal {"format":"codex-historical-record-v1"}',
      timestamp: Date.now()
    };
    manager.appendMessage(tail);
    const keepId = manager
      .getBranch()
      .filter((entry) => entry.type === "message")
      .at(-2).id;
    manager.appendCompaction("NATIVE MODEL SUMMARY", keepId, 100000);
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "new answer" }],
      timestamp: Date.now() + 1
    });
    const branch = manager.getBranch();
    const original = structuredClone(branch);
    const fileBefore = await readFile(cold.sessionFile, "utf8");
    const output = await f.project(branch);
    assert.deepEqual(branch, original, "display must not mutate native entries");
    assert.deepEqual(
      output.filter((e) => e.type !== "message"),
      branch.filter((e) => e.type !== "message")
    );
    const visible = conversationMessages(output);
    assert.deepEqual(
      messagesWithRuntimeHistory(visible, []),
      visible,
      "native batch display IDs must survive history deduplication"
    );
    assert.deepEqual(
      visible.slice(0, baseline.length).map(({ id, ...m }) => m),
      baseline
    );
    assert.deepEqual(
      visible.filter((m) => m.role === "user").map((m) => m.content),
      [baseline.find((m) => m.role === "user").content, tail.content]
    );
    assert.equal(visible.at(-1).content[0].text, "new answer");
    assert.ok(
      !JSON.stringify(visible).includes("NATIVE MODEL SUMMARY"),
      "checkpoint is not a duplicate assistant/user turn"
    );
    assert.ok(
      manager.buildSessionContext().messages.length < branch.filter((e) => e.type === "message").length
    );
    assert.equal(await readFile(cold.sessionFile, "utf8"), fileBefore);
    manager = SessionManager.open(cold.sessionFile);
    assert.deepEqual(conversationMessages(await f.project(manager.getBranch())), visible);
    const corrupted = structuredClone(branch);
    corrupted.find((e) => e.type === "message").message.content = "untrusted replacement";
    assert.deepEqual(await f.project(corrupted), corrupted, "branch wrappers must not weaken prefix binding");
    const summaryOnly = manager.buildSessionContext().messages;
    assert.deepEqual(
      await f.project(summaryOnly),
      summaryOnly,
      "model summary cannot authorize source carriers"
    );
  });
}
