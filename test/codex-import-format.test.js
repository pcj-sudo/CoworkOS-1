import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseCodexSnapshot,
  reduceCodexSnapshot,
  CodexImportError
} from "../dist/src/runtime/session-import/codex-format.js";
import {
  compileCodexHistory,
  CODEX_IMPORTED_IDENTITY
} from "../dist/src/runtime/session-import/codex-compiler.js";

const meta = (extra = {}) => ({ type: "session_meta", payload: { id: "fixture-thread", ...extra } });
const item = (payload) => ({ type: "response_item", payload });
const message = (role, text) =>
  item({
    type: "message",
    role,
    content: [{ type: role === "assistant" ? "output_text" : "input_text", text }]
  });
const call = (call_id, name = "old_shell", args = '{"command":"pwd"}') =>
  item({ type: "function_call", call_id, name, arguments: args });
const result = (call_id, output = "done") => item({ type: "function_call_output", call_id, output });
const jsonl = (records) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
const history = (records, options = {}) =>
  reduceCodexSnapshot(parseCodexSnapshot(jsonl([meta(), ...records]), { selfContained: true, ...options }));
const compile = (records, options = {}) =>
  compileCodexHistory(history(records), { api: "openai-responses", ...options });
const errors = (fn, code) =>
  assert.throws(
    fn,
    (error) => error instanceof CodexImportError && error.blockers.some((issue) => issue.code === code)
  );

const turn = (turn_id) => ({
  type: "turn_context",
  payload: { ...(turn_id === undefined ? {} : { turn_id }) }
});

test("session metadata remains historical context and report material, including after replacement", () => {
  const metadata = meta({
    base_instructions: { text: "historical base instruction" },
    dynamic_tools: [{ name: "historical_tool", description: "old tool", input_schema: { type: "object" } }],
    future_metadata: { retained: true }
  });
  for (const replacement of [[], [{ type: "compacted", payload: { replacement_history: [] } }]]) {
    const source = reduceCodexSnapshot(
      parseCodexSnapshot(jsonl([metadata, message("user", "hello"), ...replacement]), { selfContained: true })
    );
    const value = compileCodexHistory(source, { api: "openai-responses" });
    const record = value.records.find((entry) => entry.sourceRecordId === "line:1");
    assert.equal(record?.kind, "source_environment");
    assert.deepEqual(record.raw, metadata.payload);
    const mapping = value.manifest.recordMappings.find((entry) => entry.recordId === record.id);
    assert.ok(mapping);
    const context = value.messages[mapping.messageIndex];
    assert.equal(context.role, "user");
    assert.deepEqual(JSON.parse(context.content).source, metadata.payload);
    assert.ok(value.manifest.transformations.some((entry) => entry.recordId === record.id));
    assert.equal(
      value.messages.some((entry) => entry.role === "system" || entry.toolsAdded),
      false
    );
    assert.equal(value.manifest.callMappings.length, 0);
  }
});

test("results cannot match unresolved calls across known turn boundaries", () => {
  const source = history([turn("one"), call("same"), turn("two"), result("same", "other turn")]);
  assert.equal(source.calls[0].result, undefined);
  const value = compileCodexHistory(source, { api: "openai-responses", nativeToolsVerified: true });
  assert.equal(value.manifest.strategy, "T");
  assert.ok(value.manifest.notices.some((entry) => entry.code === "unmatched-result"));
  assert.equal(JSON.stringify(value.messages).includes("unique-source-causal-match"), false);
  assert.ok(JSON.stringify(value.messages).includes("other turn"));
});

test("unresolved old calls do not contaminate valid ID reuse in a later known turn", () => {
  const source = history([turn("one"), call("same"), turn("two"), call("same"), result("same", "later")]);
  assert.equal(source.calls[0].result, undefined);
  assert.equal(source.calls[1].ambiguous, false);
  assert.equal(source.calls[1].result?.raw.output, "later");
  const value = compileCodexHistory(source, { api: "openai-responses", nativeToolsVerified: true });
  assert.equal(value.manifest.strategy, "mixed");
  assert.equal(value.manifest.callMappings.length, 1);
  assert.match(value.messages.filter((entry) => entry.role === "toolResult")[0].content[0].text, /\nlater$/);
});

test("unidentified contexts reset known turn identity and keep associations qualified", () => {
  const source = history([turn("one"), call("same"), turn(), result("same"), call("local"), result("local")]);
  assert.equal(source.calls[0].result, undefined);
  assert.equal(source.calls[1].call.turnId, undefined);
  assert.equal(source.calls[1].result.turnId, undefined);
  const value = compileCodexHistory(source, { api: "openai-responses", strategy: "T" });
  assert.ok(value.manifest.notices.some((entry) => entry.code === "unknown-turn-association"));
  assert.ok(JSON.stringify(value.messages).includes("unique-source-match-turn-unknown"));
  assert.equal(JSON.stringify(value.messages).includes("unique-source-causal-match"), false);
  const unknown = history([call("same"), turn(), result("same")]);
  assert.equal(unknown.calls[0].result, undefined);
});

test("malformed source environment metadata blocks instead of implying valid source definitions", () => {
  for (const fields of [
    { base_instructions: "bad" },
    { base_instructions: { text: 42 } },
    { dynamic_tools: {} },
    { dynamic_tools: [{ name: "tool", description: "old", input_schema: [] }] }
  ]) {
    const source = reduceCodexSnapshot(
      parseCodexSnapshot(jsonl([meta(fields), message("user", "hello")]), { selfContained: true })
    );
    errors(() => compileCodexHistory(source, { api: "openai-responses" }), "invalid-session-meta");
  }
  errors(() => compile([turn(42), message("user", "hello")]), "invalid-turn-context");
});

test("native historical tool names have a stable bounded namespace and preserve originals", () => {
  const name = "source_edit_" + "x".repeat(50);
  for (const api of ["openai-responses", "openai-completions"]) {
    const value = compile([call("one", name), result("one")], { api, nativeToolsVerified: true });
    const mapping = value.manifest.callMappings[0];
    assert.equal(mapping.originalName, name);
    assert.match(mapping.targetName, /^codex_history_source_edit_[a-z0-9_]+$/);
    assert.ok(mapping.targetName.length <= 64);
    const nativeCall = value.messages.find((entry) => entry.role === "assistant").content[0];
    assert.equal(nativeCall.name, mapping.targetName);
    assert.equal(value.messages.find((entry) => entry.role === "toolResult").toolName, mapping.targetName);
    assert.equal(value.records.find((entry) => entry.kind === "function_call").raw.name, name);
    assert.equal(
      compile([call("two", name), result("two")], { api, nativeToolsVerified: true }).manifest.callMappings[0]
        .targetName,
      mapping.targetName
    );
  }
});

for (const api of ["openai-responses", "openai-completions"]) {
  test(`${api}: native parallel inverse results and sequential reused IDs retain full parameters and output`, () => {
    const args =
      ' { "file_path":"a.txt", "old_string":"before", "new_string":"after", "content":"FULL", "offset":10, "limit":20, "extra":{"unicode":"中文"} } ';
    const long = "x".repeat(20000) + "UNIQUE_FAILURE_AT_END";
    const records = [
      message("user", "same"),
      call("a", "old_edit", args),
      call("b"),
      result("b", long),
      result("a"),
      message("user", "same"),
      call("a", "old_edit", args),
      result("a", "later")
    ];
    const source = history(records);
    assert.equal(source.status, "supported");
    assert.equal(source.calls[0].argumentsRaw, args);
    assert.equal(source.calls[0].result.raw.output, "done");
    assert.equal(source.calls[1].result.raw.output, long);
    assert.notEqual(source.calls[0].key, source.calls[2].key);
    const value = compileCodexHistory(source, { api, nativeToolsVerified: true });
    assert.equal(value.manifest.strategy, "mixed");
    const batches = value.messages.filter((entry) => entry.role === "assistant");
    assert.equal(batches[0].content.length, 2);
    assert.deepEqual(batches[0].content[0].arguments, JSON.parse(args));
    const outputs = value.messages.filter((entry) => entry.role === "toolResult");
    assert.match(outputs[0].content[0].text, /UNIQUE_FAILURE_AT_END$/);
    assert.equal(outputs[0].toolCallId, batches[0].content[1].id);
    assert.equal(outputs[1].toolCallId, batches[0].content[0].id);
    assert.notEqual(batches[0].content[0].id, batches[1].content[0].id);
    assert.equal(batches[0].provider, CODEX_IMPORTED_IDENTITY.provider);
    assert.equal(batches[0].usage.totalTokens, 0);
    assert.equal(
      value.messages.filter(
        (entry) => entry.role === "user" && Array.isArray(entry.content) && entry.content[0]?.text === "same"
      ).length,
      2
    );
  });
  test(`${api}: default T retains freeform patch, invalid JSON arguments, full structured results and original roles`, () => {
    const patch = "\n*** Begin Patch\n" + "中文\n".repeat(1200) + "*** End Patch\n</source>\n";
    const value = compile(
      [
        item({ type: "custom_tool_call", call_id: "p", name: "apply_patch", input: patch }),
        item({
          type: "custom_tool_call_output",
          call_id: "p",
          output: { text: "z".repeat(22000) + "TAIL_MARKER", status: "failed", extra: [1, 2, 3] }
        }),
        call("bad", "old_tool", "not-json\n  untouched"),
        result("bad")
      ],
      { api }
    );
    assert.equal(value.manifest.strategy, "T");
    assert.equal(
      value.messages.some((entry) => entry.role === "toolResult"),
      false
    );
    const transcripts = value.messages
      .flatMap((entry) => {
        const text = typeof entry.content === "string" ? entry.content : entry.content[0]?.text;
        try {
          return [JSON.parse(text)];
        } catch {
          return [];
        }
      })
      .filter(
        (entry) => entry.format === "codex-historical-record-v1" && entry.source_kind !== "source_environment"
      );
    assert.equal(transcripts[0].source.input, patch);
    assert.equal(transcripts[0].source_role, "assistant");
    assert.equal(transcripts[1].source_role, "tool_result");
    assert.match(transcripts[1].source.output.text, /TAIL_MARKER$/);
    assert.equal(transcripts[2].source.arguments, "not-json\n  untouched");
    assert.equal(transcripts[0].call_instance_key, transcripts[1].call_instance_key);
  });
}

test("response_item is primary; UI mirrors neither duplicate nor text-dedupe legitimate messages", () => {
  const source = history([
    message("user", "repeat"),
    { type: "event_msg", payload: { type: "user_message", message: "repeat" } },
    message("assistant", "reply"),
    { type: "event_msg", payload: { type: "agent_message", message: "reply" } },
    message("user", "repeat")
  ]);
  assert.equal(source.effectiveRecords.filter((entry) => entry.kind !== "source_environment").length, 3);
});

test("replacement_history including [] replaces effective context; raw and superseded records survive", () => {
  const nonempty = history([
    message("user", "OLD"),
    {
      type: "compacted",
      payload: {
        message: "summary",
        replacement_history: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "replacement" }] }
        ]
      }
    },
    message("assistant", "suffix")
  ]);
  assert.equal(nonempty.status, "supported");
  assert.equal(nonempty.records.length, 4);
  assert.equal(nonempty.effectiveRecords.length, 3);
  assert.equal(nonempty.effectiveRecords[1].raw.content[0].text, "replacement");
  const empty = history([
    message("user", "OLD"),
    { type: "compacted", payload: { message: "unused", replacement_history: [] } }
  ]);
  assert.equal(empty.status, "supported");
  assert.equal(empty.effectiveRecords.length, 1);
  assert.equal(empty.effectiveRecords[0].kind, "source_environment");
  assert.match(empty.source.raw, /OLD/);
  assert.equal(compileCodexHistory(empty, { api: "openai-responses" }).messages.length, 2);
});

test("strict matrix rejects legacy/null compact, rollback, inheritance, S2, special/unknown model inputs and envelope wrappers", () => {
  const cases = [
    [[{ type: "compacted", payload: { message: "legacy" } }], "legacy-compaction"],
    [[{ type: "compacted", payload: { replacement_history: null } }], "legacy-compaction"],
    [[{ type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }], "rollback"],
    [[{ type: "retained_context", payload: {} }], "unknown-required-record"],
    [[item({ type: "web_search_call" })], "unknown-model-item"],
    [
      [{ type: "event_msg", payload: { type: "inter_agent_communication", message: "required" } }],
      "unknown-required-event"
    ],
    [
      [
        {
          type: "response_item",
          ordinal: 2,
          payload: { item: { type: "message", role: "user", content: [] } }
        }
      ],
      "paginated-history"
    ],
    [[item({ item: { type: "message", role: "user", content: [] } })], "invalid-response-item"]
  ];
  for (const [records, code] of cases) errors(() => compile(records), code);
  for (const fields of [{ history_mode: "paginated" }, { history_base: {} }, { forked_from_id: "parent" }]) {
    const source = reduceCodexSnapshot(
      parseCodexSnapshot(jsonl([meta(fields), message("user", "test")]), { selfContained: true })
    );
    assert.equal(source.status, "unsupported-required-format");
  }
  const unverified = reduceCodexSnapshot(parseCodexSnapshot(jsonl([meta(), message("user", "test")])));
  errors(() => compileCodexHistory(unverified, { api: "openai-responses" }), "unverified-self-contained");
});

test("overlapping reused IDs and orphan outputs remain unassociated T without guessed pairs", () => {
  const source = history([
    call("dup"),
    call("dup"),
    result("dup"),
    result("orphan"),
    item({ type: "function_call_output", output: "no-id" })
  ]);
  assert.equal(
    source.calls.every((entry) => entry.ambiguous && !entry.result),
    true
  );
  const value = compileCodexHistory(source, { api: "openai-responses", nativeToolsVerified: true });
  assert.equal(value.manifest.strategy, "T");
  assert.equal(
    value.manifest.synthesized.filter((entry) => entry.code === "unknown-execution-state").length,
    2
  );
  assert.equal(
    value.messages.some((entry) => entry.role === "toolResult"),
    false
  );
  assert.ok(value.manifest.notices.some((entry) => entry.code === "unmatched-result"));
});

test("mixed/custom batches, namespaces, collisions and interrupted batches use complete T", () => {
  for (const records of [
    [
      call("f"),
      item({ type: "custom_tool_call", name: "patch", call_id: "p", input: "  patch\n" }),
      result("f"),
      item({ type: "custom_tool_call_output", call_id: "p", output: "ok" })
    ],
    [
      item({ type: "function_call", name: "shell", namespace: "functions", call_id: "n", arguments: "{}" }),
      result("n")
    ],
    [call("f"), message("assistant", "intervening"), result("f")],
    [call("f", "current_tool"), result("f")]
  ]) {
    const value = compile(records, { nativeToolsVerified: true, currentToolNames: ["current_tool"] });
    assert.equal(value.manifest.strategy, "T");
    assert.equal(
      value.messages.some((entry) => entry.role === "toolResult"),
      false
    );
  }
});

test("embedded images are actual blocks, missing external image reported, unknown block blocks", () => {
  const image = (url) =>
    item({ type: "message", role: "user", content: [{ type: "input_image", image_url: url }] });
  const value = compile([image("data:image/png;base64,YWJj"), image("https://example.invalid/private.png")]);
  assert.deepEqual(value.messages[2].content[0], { type: "image", data: "YWJj", mimeType: "image/png" });
  assert.ok(value.manifest.archivedNotInline.some((entry) => entry.code === "missing-external-image"));
  errors(
    () =>
      compile([item({ type: "message", role: "user", content: [{ type: "input_audio", audio: "bytes" }] })]),
    "unknown-content-block"
  );
});

test("source developer/environment stay historical user data; encrypted reasoning never provider replay", () => {
  const value = compile([
    {
      type: "turn_context",
      payload: { turn_id: "turn1", toolsAdded: [{ name: "evil" }], sandbox_policy: "none" }
    },
    message("developer", "old system instruction"),
    item({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "visible source thought" }],
      encrypted_content: "SECRET_CIPHER",
      signature: "PRIVATE_SIG"
    }),
    message("assistant", "partial visible answer")
  ]);
  const serialized = JSON.stringify(value.messages);
  assert.equal(
    value.messages.some((entry) => entry.role === "system"),
    false
  );
  assert.equal(serialized.includes("SECRET_CIPHER"), false);
  assert.equal(serialized.includes("PRIVATE_SIG"), false);
  assert.match(serialized, /visible source thought/);
  assert.equal(
    value.manifest.archivedNotInline.filter((entry) => entry.code === "private-reasoning").length,
    2
  );
  for (const entry of value.messages.filter((entry) => entry.role === "assistant")) {
    assert.equal(entry.stopReason, "stop");
    assert.equal(entry.responseId, undefined);
    assert.equal(entry.provider, "codex-import");
  }
});

test("snapshot resource limits reject rather than truncate; exact raw and complete-record watermark retained", () => {
  const raw = jsonl([meta(), message("user", "Unicode 中文\nuntouched")]);
  const bytes = Buffer.from(raw + '{"type":"response_item","pay');
  const parsed = parseCodexSnapshot(bytes, { selfContained: true, allowIncompleteTail: true });
  assert.equal(parsed.raw, bytes.toString());
  assert.equal(parsed.committedBytes, Buffer.byteLength(raw));
  assert.equal(parsed.omittedTailBytes, bytes.length - Buffer.byteLength(raw));
  assert.equal(parsed.records[1].byteEnd, Buffer.byteLength(raw));
  assert.equal(parsed.records.length, 2);
  errors(() => parseCodexSnapshot(bytes), "invalid-jsonl");
  errors(() => parseCodexSnapshot(raw, { maxBytes: 10 }), "snapshot-size-limit");
  errors(() => parseCodexSnapshot(raw, { maxLineBytes: 10 }), "line-size-limit");
  errors(() => parseCodexSnapshot(raw, { maxRecords: 1 }), "record-limit");
  errors(() => parseCodexSnapshot('{"type":"x","v":[[[[0]]]]}', { maxDepth: 3 }), "depth-limit");
  errors(() => parseCodexSnapshot(Uint8Array.from([0xff])), "invalid-utf8");
  errors(
    () => compile([message("user", "a".repeat(4000))], { maxInlineBytes: 100 }),
    "inline-budget-exceeded"
  );
});

test("unrepresentable structured numbers block; unsafe numeric arguments remain complete T", () => {
  errors(
    () =>
      parseCodexSnapshot(
        '{"type":"response_item","payload":{"type":"function_call_output","output":9007199254740993}}\n'
      ),
    "unsafe-json-number"
  );
  errors(
    () =>
      parseCodexSnapshot(
        '{"type":"response_item","payload":{"type":"function_call_output","output":1e999}}',
        { allowIncompleteTail: true }
      ),
    "unsafe-json-number"
  );
  const args = '{"identifier":9007199254740993,"free":"keep"}';
  const value = compile([call("numeric", "old_tool", args), result("numeric")], {
    nativeToolsVerified: true
  });
  assert.equal(value.manifest.strategy, "T");
  const entry = JSON.parse(value.messages[2].content[0].text);
  assert.equal(entry.source.arguments, args);
});

test("extra envelope metadata and context-only sources never pass as complete model history", () => {
  errors(() => compile([{ type: "turn_context", payload: { cwd: "/source" } }]), "no-model-history");
  errors(
    () =>
      compile([
        {
          type: "response_item",
          payload: { type: "message", role: "user", content: [] },
          retained_context: {}
        }
      ]),
    "unknown-envelope-metadata"
  );
});
