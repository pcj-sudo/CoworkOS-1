import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCodexSnapshot } from "../dist/src/runtime/session-import/codex-format.js";
import {
  CODEX_PAGINATED_ADAPTER,
  CODEX_PAGINATED_REFERENCE,
  reduceCodexPaginatedSnapshot
} from "../dist/src/runtime/session-import/codex-paginated-reducer.js";

const meta = { type: "session_meta", payload: { id: "thread-1", history_mode: "paginated" } };
const msg = (text, role = "user", turn) => ({
  type: "message",
  role,
  content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
  ...(turn ? { internal_chat_message_metadata_passthrough: { turn_id: turn } } : {})
});
const response = (p, metadata) => ({ type: "response_item", payload: p, ...(metadata ? { metadata } : {}) });
const event = (type, p = {}) => ({
  type: "event_msg",
  payload: {
    type: type === "turn_started" ? "task_started" : type === "turn_complete" ? "task_complete" : type,
    ...p
  }
});
const compact = (history, p = {}) => ({
  type: "compacted",
  payload: { message: "summary", replacement_history: history, window_number: 1, ...p }
});
const world = (state, full = true) => ({ type: "world_state", payload: { full, state } });
const context = (turn, model = turn) => ({
  type: "turn_context",
  payload: { turn_id: turn, model, realtime_active: false }
});
const turn = (id, tail = []) => [
  event("turn_started", { turn_id: id }),
  event("user_message", { message: id }),
  context(id),
  response(msg(id, "user", id)),
  ...tail,
  event("turn_complete", { turn_id: id })
];
function snapshot(records, lineage = true) {
  const parsed = parseCodexSnapshot(
    records.map((x, ordinal) => JSON.stringify({ ordinal, ...x })).join("\n") + "\n",
    { selfContained: lineage }
  );
  return {
    ...parsed,
    adapterVersion: CODEX_PAGINATED_ADAPTER,
    ...(lineage
      ? {
          lineage: {
            selectedRolloutId: "rollout-1",
            selectedThreadId: "thread-1",
            revision: "rev-1",
            objects: [
              {
                rolloutId: "rollout-1",
                threadId: "thread-1",
                includedByteEnd: parsed.byteLength,
                includedOrdinalEnd: records.length
              }
            ]
          }
        }
      : {})
  };
}
const reduce = (records) => reduceCodexPaginatedSnapshot(snapshot([meta, ...records]));
const texts = (r) => r.effectiveRecords.filter((x) => x.kind === "message").map((x) => x.raw.content[0].text);
function supported(r) {
  assert.deepEqual(r.blockers, []);
  assert.equal(r.status, "supported");
}

test("unknown event kinds and model-item types at the wrong rollout layer fail closed", () => {
  for (const entry of [
    event("future_model_context_mutation", { content: "not display-only" }),
    { type: "additional_tools", payload: { tools: [] } },
    { type: "configuration_update", payload: { reasoning: "future" } }
  ]) {
    const r = reduce([response(msg("valid")), entry]);
    assert.equal(r.status, "unsupported-required-format");
    assert.ok(r.blockers.some((b) => ["unknown-required-event", "unknown-required-record"].includes(b.code)));
  }
});

test("pinned complete simple input preserves canonical payload and envelope", () => {
  const raw = msg("fixture");
  const r = reduce([response(raw, { user_input_order: 7 })]);
  supported(r);
  assert.deepEqual(r.effectiveRecords[1].raw, raw);
  assert.deepEqual(r.effectiveRecords[1].metadata, { user_input_order: 7 });
  assert.equal(r.source.records[1].value.ordinal, 1);
  assert.equal(CODEX_PAGINATED_REFERENCE.commit, "d2c035639366e0bf2c316aa2065c24aabc12bcdc");
});
test("paginated checkpoint without resume metadata never borrows older companions (official 1713)", () => {
  for (const extras of [{}, { resume_metadata: {} }]) {
    const r = reduce([
      context("old"),
      world({ old: true }),
      response(msg("old")),
      compact([msg("summary", "assistant")], extras)
    ]);
    supported(r);
    assert.deepEqual(texts(r), ["summary"]);
    assert.equal(r.reconstruction.worldStateBaseline, null);
    assert.equal(r.reconstruction.referenceContextItem, undefined);
    assert.equal(r.reconstruction.previousTurnSettings, undefined);
    assert.equal(r.reconstruction.turnAttribution, undefined);
  }
});
test("replacement metadata is optional; explicit metadata stays aligned and canonical", () => {
  const payload = msg("summary", "assistant");
  const r = reduce([
    compact([payload], {
      replacement_history_metadata: [{ inherited_user_message: true, user_input_order: 9, future: { a: 1 } }]
    })
  ]);
  supported(r);
  assert.deepEqual(r.effectiveRecords[1].raw, payload);
  assert.equal(r.effectiveRecords[1].metadata.future.a, 1);
});
test("mismatched or orphaned replacement metadata blocks", () => {
  assert.ok(
    reduce([compact([msg("x")], { replacement_history_metadata: [] })]).blockers.some(
      (x) => x.code === "replacement-metadata-mismatch"
    )
  );
  assert.ok(
    reduce([{ type: "compacted", payload: { replacement_history_metadata: [{}] } }]).blockers.some(
      (x) => x.code === "replacement-metadata-mismatch"
    )
  );
});
test("rollback affects suffix while surviving paginated checkpoint remains baseline", () => {
  const r = reduce([
    response(msg("old")),
    compact([msg("checkpoint", "assistant")]),
    ...turn("new"),
    event("thread_rolled_back", { num_turns: 1 })
  ]);
  supported(r);
  assert.deepEqual(texts(r), ["checkpoint"]);
  assert.equal(r.reconstruction.window.number, 1);
});
test("newest complete checkpoint bounds even rollback across its preceding turn", () => {
  const r = reduce([
    ...turn("old"),
    compact([msg("checkpoint", "assistant")]),
    event("thread_rolled_back", { num_turns: 1 })
  ]);
  supported(r);
  assert.deepEqual(texts(r), ["checkpoint"]);
});
test("newest incomplete checkpoint cannot cause fallback to an older input checkpoint", () => {
  const r = reduce([
    ...turn("old"),
    compact([msg("base", "assistant")]),
    ...turn("new", [
      { type: "compacted", payload: { message: "other", replacement_history: [msg("bad", "assistant")] } }
    ]),
    event("thread_rolled_back", { num_turns: 1 })
  ]);
  supported(r);
  assert.deepEqual(texts(r), ["base"]);
});
test("completed and incomplete rollback keep items/metadata synchronized (official 582,733)", () => {
  for (const complete of [true, false]) {
    const next = turn("new");
    if (!complete) next.pop();
    const r = reduce([...turn("old"), ...next, event("thread_rolled_back", { num_turns: 1 })]);
    supported(r);
    assert.deepEqual(texts(r), ["old"]);
    assert.equal(r.reconstruction.previousTurnSettings.model, "old");
    assert.equal(r.reconstruction.referenceContextItem.turn_id, "old");
  }
});
test("rollback skips context-only segments and preserves pre-user prefix", () => {
  const r = reduce([
    response(msg("prefix", "developer")),
    ...turn("old"),
    event("turn_started", { turn_id: "startup" }),
    context("startup"),
    event("thread_rolled_back", { num_turns: 9 })
  ]);
  supported(r);
  assert.deepEqual(texts(r), ["prefix"]);
  assert.equal(r.reconstruction.previousTurnSettings, undefined);
});
test("world-state full/merge/delete/array and checkpoint reset (official 1521)", () => {
  const r = reduce([
    world({ old: true }),
    compact([msg("base", "assistant")]),
    world({ ignored: 1 }, false),
    ...turn("a", [
      world({ a: { x: 1, y: 2 }, list: [1], gone: true }),
      world({ a: { x: null, z: 3 }, list: [2, 3], gone: null }, false)
    ])
  ]);
  supported(r);
  assert.deepEqual(r.reconstruction.worldStateBaseline, { a: { y: 2, z: 3 }, list: [2, 3] });
  assert.ok(r.notices.some((x) => x.code === "world-state-patch-without-baseline"));
});
test("world-state belonging to rolled back turn cannot overwrite baseline", () => {
  const r = reduce([
    ...turn("old", [world({ old: 1 })]),
    ...turn("new", [world({ new: 2 })]),
    event("thread_rolled_back", { num_turns: 1 })
  ]);
  supported(r);
  assert.deepEqual(r.reconstruction.worldStateBaseline, { old: 1 });
});
test("context-only full world-state establishes settings baseline", () => {
  const r = reduce([context("fork"), world({ env: 1 })]);
  supported(r);
  assert.equal(r.reconstruction.previousTurnSettings.model, "fork");
  assert.equal(r.reconstruction.referenceContextItem.turn_id, "fork");
});
test("checkpoint resume settings win over incomplete companion; completed companion wins", () => {
  for (const completed of [true, false]) {
    const tail = [context("new"), world({ env: 1 })];
    if (completed) tail.push(event("turn_complete", { turn_id: "new" }));
    const r = reduce([
      compact([], {
        resume_metadata: { previous_turn_settings: { model: "saved" }, last_started_turn_id: "new" }
      }),
      ...tail
    ]);
    supported(r);
    assert.equal(r.reconstruction.previousTurnSettings.model, completed ? "new" : "saved");
  }
});
test("late completion and abort cannot overwrite newest attribution", () => {
  for (const terminal of ["turn_complete", "turn_aborted"]) {
    const r = reduce([
      event("turn_started", { turn_id: "old", turn_attribution: { turn_id: "old" } }),
      event("user_message"),
      event("turn_started", { turn_id: "new", turn_attribution: { turn_id: "new", future: "kept" } }),
      event(terminal, { turn_id: "old" })
    ]);
    supported(r);
    assert.deepEqual(r.reconstruction.turnAttribution, { turn_id: "new", future: "kept" });
    assert.equal(r.reconstruction.lastStartedTurnId, "new");
  }
});
test("new record families survive without duplicate event transcripts; config provenance enforced", () => {
  const r = reduce([
    response({ type: "additional_tools", tools: [{ name: "x" }] }),
    response({ type: "configuration_update", config: "yes" }, { harness_authored_configuration: true }),
    response({ type: "configuration_update", config: "no" }),
    response({
      type: "agent_message",
      author: "/a",
      recipient: "/b",
      content: [{ type: "input_text", text: "task" }]
    }),
    event("agent_message", { message: "duplicate" }),
    { type: "token_usage_record", payload: { input_tokens: 1 } },
    { type: "realtime_item", payload: { type: "audio", audio: "opaque" } }
  ]);
  supported(r);
  assert.deepEqual(
    r.effectiveRecords.map((x) => x.kind),
    ["source_environment", "additional_tools", "configuration_update", "agent_message"]
  );
});
test("interagent communication maps plaintext/encrypted payload to canonical agent_message", () => {
  const r = reduce([
    {
      type: "inter_agent_communication",
      payload: { author: "/root/a", recipient: "/root/b", content: "task", trigger_turn: true }
    },
    {
      type: "inter_agent_communication",
      payload: {
        author: "/root/a",
        recipient: "/root/b",
        content: "",
        trigger_turn: false,
        encrypted_content: "cipher"
      }
    }
  ]);
  supported(r);
  assert.deepEqual(r.effectiveRecords[1].raw.content, [{ type: "input_text", text: "task" }]);
  assert.equal(r.effectiveRecords[2].raw.content[1].encrypted_content, "cipher");
});
test("retained checkpoint and idempotent events stay outside model items", () => {
  const entry = {
    type: "verified_answer",
    turn_id: "t",
    call_id: "c",
    acceptance_order: 3,
    questions: [{ id: "q", answers: ["yes"] }]
  };
  const r = reduce([
    compact([], { retained_context: { verified_answers: [], next_order: 0 } }),
    { type: "retained_context", payload: entry },
    { type: "retained_context", payload: entry }
  ]);
  supported(r);
  assert.equal(r.reconstruction.retainedContext.verified_answers.length, 1);
  assert.equal(r.reconstruction.retainedContext.next_order, 4);
  assert.equal(r.effectiveRecords.length, 1);
});
test("retained facts and delayed assistant inputs rollback at acceptance boundary", () => {
  const r = reduce([
    response(msg("old", "user", "t"), { user_input_order: 0 }),
    response(msg("delayed", "assistant", "t"), { user_input_order: 5 }),
    {
      type: "retained_context",
      payload: { type: "verified_answer", turn_id: "t", call_id: "q", acceptance_order: 2, questions: [] }
    },
    response(msg("new", "user", "t"), { user_input_order: 3 }),
    event("thread_rolled_back", { num_turns: 1 })
  ]);
  supported(r);
  assert.deepEqual(texts(r), ["old"]);
  assert.equal(r.reconstruction.retainedContext.verified_answers.length, 1);
});
test("ancestor thread metadata does not replace selected identity", () => {
  const r = reduceCodexPaginatedSnapshot(
    snapshot([
      { type: "session_meta", payload: { id: "parent", history_mode: "paginated" } },
      response(msg("parent")),
      meta,
      response(msg("child"))
    ])
  );
  supported(r);
  assert.equal(r.threadId, "thread-1");
  assert.deepEqual(texts(r), ["parent", "child"]);
});
test("tool calls associate only with unique matching turn-local instances", () => {
  const r = reduce([
    response({ type: "function_call", call_id: "c", name: "read", arguments: "{}" }),
    response({ type: "function_call_output", call_id: "c", output: "ok" })
  ]);
  supported(r);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].result.raw.output, "ok");
});
test("lineage attestation and unknown required semantics still fail closed", () => {
  const r = reduceCodexPaginatedSnapshot(snapshot([meta, response(msg("x"))], false));
  assert.ok(r.blockers.some((x) => x.code === "missing-lineage-attestation"));
  assert.ok(
    reduce([{ type: "future_rollout_control", payload: {} }]).blockers.some(
      (x) => x.code === "unknown-required-record"
    )
  );
});

test("duplicate session metadata and nonzero initial ordinals are legitimate paginated input", () => {
  const s = snapshot([meta, meta, response(msg("current"))]);
  s.records[0].value.ordinal = 8252;
  const r = reduceCodexPaginatedSnapshot(s);
  supported(r);
  assert.deepEqual(texts(r), ["current"]);
});
test("context fragments do not consume response rollback boundaries, preturn mixed context clears reference", () => {
  const r = reduce([
    ...turn("old"),
    event("turn_started", { turn_id: "new" }),
    context("new"),
    response({
      type: "message",
      role: "developer",
      content: [
        { type: "input_text", text: "<model_switch>new</model_switch>" },
        { type: "input_text", text: "persistent" }
      ]
    }),
    response(msg("<environment_context>new</environment_context>")),
    response(msg("new", "user", "new")),
    event("thread_rolled_back", { num_turns: 1 })
  ]);
  supported(r);
  assert.deepEqual(texts(r), ["old"]);
  assert.equal(r.reconstruction.referenceContextItem, undefined);
});
test("window IDs follow official UUIDv7 contract including legacy numeric window_id", () => {
  const id = "0195f1f0-0000-7000-8000-000000000001";
  const r = reduce([compact([], { window_number: 4, window_id: id, first_window_id: id })]);
  supported(r);
  assert.equal(r.reconstruction.window.id, id);
  assert.equal(
    reduce([compact([], { window_number: undefined, window_id: 3 })]).reconstruction.window.number,
    3
  );
  assert.equal(
    reduce([compact([], { window_id: "550e8400-e29b-41d4-a716-446655440000" })]).reconstruction.window.id,
    null
  );
});
test("retained families use official eight-record bound and retain incompleteness", () => {
  const events = Array.from({ length: 9 }, (_, i) => ({
    type: "retained_context",
    payload: { type: "verified_answer", turn_id: "t", call_id: String(i), questions: [], acceptance_order: i }
  }));
  const r = reduce(events);
  supported(r);
  assert.equal(r.reconstruction.retainedContext.verified_answers.length, 8);
  assert.equal(r.reconstruction.retainedContext.verified_answers[0].call_id, "1");
  assert.equal(r.reconstruction.retainedContext.incomplete, true);
});
test("retained text uses official guardian 900-token UTF8 truncation without changing canonical message", () => {
  const text = "é".repeat(2500);
  const r = reduce([response({ ...msg(text, "assistant", "t"), id: "m" })]);
  supported(r);
  assert.equal(texts(r)[0], text);
  const captured = r.reconstruction.retainedContext.assistant_messages[0];
  assert.equal(captured.complete, false);
  assert.ok(captured.text.includes('<truncated omitted_approx_tokens="350" />'));
  assert.ok(Buffer.byteLength(captured.text) <= 3600);
  assert.ok(!captured.text.includes("�"));
});

test("actual task_started/task_complete wire and v2 aliases produce identical surviving segments", () => {
  const wire = [
    ...turn("old", [world({ old: true })]),
    ...turn("new", [world({ new: true })]),
    event("thread_rolled_back", { num_turns: 1 })
  ];
  assert.equal(wire[0].payload.type, "task_started");
  const a = reduce(wire);
  const b = reduce(
    wire.map((r) =>
      r.type === "event_msg"
        ? {
            ...r,
            payload: {
              ...r.payload,
              type:
                r.payload.type === "task_started"
                  ? "turn_started"
                  : r.payload.type === "task_complete"
                    ? "turn_complete"
                    : r.payload.type
            }
          }
        : r
    )
  );
  supported(a);
  supported(b);
  assert.deepEqual(a.reconstruction, b.reconstruction);
  assert.deepEqual(texts(a), ["old"]);
  assert.equal(a.reconstruction.previousTurnSettings.model, "old");
  assert.deepEqual(a.reconstruction.worldStateBaseline, { old: true });
  assert.equal(a.source.records[1].value.payload.type, "task_started");
});
test("unknown response variants and guardian transcript rollback explicitly block", () => {
  assert.ok(
    reduce([response({ type: "future_response" })]).blockers.some((x) => x.code === "unknown-response-item")
  );
  const r = reduce([
    compact([msg("base", "assistant")], { guardian_history: { sections: [] } }),
    ...turn("new"),
    event("thread_rolled_back", { num_turns: 1 })
  ]);
  assert.ok(r.blockers.some((x) => x.code === "guardian-transcript-rollback"));
});
