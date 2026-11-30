import assert from "node:assert/strict";
import { test } from "node:test";
import { compactTaskRuntimeEvents } from "../dist/src/runtime/conversation-history-projection.js";
import { buildLiveActivity } from "../web/assets/activity.js";
import { buildConversationExchanges } from "../web/assets/conversation.js";
import { buildWorkLog } from "../web/assets/work-log.js";

const wrap = (payload, index, runId = "run") => ({
  type: "runtime_event",
  runId,
  eventId: `runtime-${runId}-${index}`,
  payload
});

test("UI-only redundant payload removal preserves real activity, exchanges and work log", () => {
  const large = "complete tool diagnostics\n".repeat(4000);
  const user = { role: "user", id: "user-1", timestamp: 1700000000000, content: "read file" };
  const thought = {
    role: "assistant",
    id: "a",
    timestamp: 1700000000001,
    content: [
      { type: "thinking", thinking: "Need the complete file." },
      { type: "toolCall", id: "call", name: "read", arguments: { path: "file.txt" } }
    ],
    stopReason: "toolUse"
  };
  const result = { content: [{ type: "text", text: large }], details: { full: large } };
  const toolMessage = {
    role: "toolResult",
    toolCallId: "call",
    toolName: "read",
    content: result.content,
    details: result.details,
    timestamp: 1700000000004,
    isError: false
  };
  const answer = {
    role: "assistant",
    id: "b",
    timestamp: 1700000000005,
    content: [{ type: "text", text: "The file was read." }],
    stopReason: "stop"
  };
  const raw = [
    { type: "message_start", message: user },
    { type: "message_end", message: user },
    { type: "turn_start" },
    { type: "message_start", message: { ...thought, content: [] } },
    {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Need the complete file." }
    },
    { type: "message_end", message: thought },
    {
      type: "tool_execution_start",
      toolCallId: "call",
      toolName: "read",
      args: { path: "file.txt" },
      timestamp: 1700000000002
    },
    {
      type: "tool_execution_end",
      toolCallId: "call",
      toolName: "read",
      result,
      timestamp: 1700000000003,
      isError: false
    },
    { type: "message_start", message: toolMessage },
    { type: "message_end", message: toolMessage },
    { type: "turn_end", message: thought, toolResults: [toolMessage] },
    { type: "turn_start" },
    { type: "message_start", message: { ...answer, content: [] } },
    { type: "message_end", message: answer },
    { type: "turn_end", message: answer, toolResults: [] },
    { type: "agent_end", messages: [thought, toolMessage, answer] }
  ].map((event, index) => wrap(event, index));
  const before = structuredClone(raw);
  const compact = compactTaskRuntimeEvents(raw);
  assert.deepEqual(raw, before, "projection must not mutate disk-cache/full replay records");
  assert.deepEqual(buildLiveActivity(compact), buildLiveActivity(raw));
  const exchangeView = (events) =>
    buildConversationExchanges([user, { ...answer, content: "The file was read." }], events).map(
      ({ events, ...exchange }) => ({
        ...exchange,
        activity: buildLiveActivity(events),
        boundaries: events
          .filter((record) => record.payload.type !== "message_update")
          .map((record) => record.eventId)
      })
    );
  assert.deepEqual(exchangeView(compact), exchangeView(raw));
  assert.deepEqual(
    buildWorkLog({ runtimeEvents: compact, task: { activeRunId: "run" } }),
    buildWorkLog({ runtimeEvents: raw, task: { activeRunId: "run" } })
  );
  assert.ok(JSON.stringify(compact).length < JSON.stringify(raw).length / 3);
  assert.deepEqual(
    compact.find((record) => record.payload.type === "tool_execution_end").payload.result,
    result
  );
  for (const record of compact.filter((record) => record.payload.message?.role === "toolResult")) {
    assert.equal(record.payload.message.content, undefined);
    assert.equal(record.payload.message.details, undefined);
    assert.equal(record.payload.message.timestamp, toolMessage.timestamp);
  }
  assert.equal(compact.at(-1).payload.messages, undefined);
  assert.equal(compact.find((record) => record.payload.type === "turn_end").payload.toolResults, undefined);
});

test("failed, interrupted and malformed end snapshots preserve partial assistant deltas", () => {
  for (const final of [
    { content: [], stopReason: "error" },
    { content: [{ type: "text", text: "incomplete" }], stopReason: "error" },
    { content: [], stopReason: "aborted" },
    { content: [], stopReason: "length" },
    { content: [], stopReason: "stop" },
    { content: undefined, stopReason: "stop" },
    { content: "legacy plain text", stopReason: "stop" }
  ]) {
    const events = [
      { type: "message_start", message: { role: "assistant", id: "partial", content: [] } },
      {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "partial thought" }
      },
      { type: "message_end", message: { role: "assistant", id: "partial", ...final } }
    ];
    assert.deepEqual(compactTaskRuntimeEvents(events), events);
  }
});

test("tool-result payloads without a preceding same-run execution end remain complete", () => {
  const message = {
    role: "toolResult",
    toolCallId: "same",
    content: [{ type: "text", text: "only surviving result" }],
    details: { important: true }
  };
  const raw = [
    wrap({ type: "message_end", message }, 0),
    wrap({ type: "tool_execution_end", toolCallId: "same", result: { content: [] } }, 1),
    wrap({ type: "message_start", message }, 2, "different-run"),
    wrap({ type: "message_end", message: { ...message, toolCallId: "missing" } }, 3)
  ];
  assert.deepEqual(compactTaskRuntimeEvents(raw), raw);
  const compact = compactTaskRuntimeEvents([
    { type: "tool_execution_end", toolCallId: "same", result: {} },
    { type: "message_end", message }
  ]);
  assert.equal(compact[1].message.content, undefined);
  assert.deepEqual(message.details, { important: true });
});
