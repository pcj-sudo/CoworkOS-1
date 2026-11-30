import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const read = async (name) => (await readFile(join(root, name), "utf8")).trimEnd().split("\n").map(JSON.parse);
const typed = (records, type) => records.filter((record) => record.type === type);
const text = (item) => item?.content?.map((part) => part.text).join("") ?? "";

// Oracle encodes the protocol-level observable contract; it intentionally does not port Codex's reducer.
const parent = await read("parent.jsonl");
const child = await read("child.jsonl");
const meta = child[0].payload;
assert.equal(meta.history_mode, "paginated");
assert.deepEqual(meta.history_base, {
  thread_id: "parent-uuid",
  end_ordinal_exclusive: 3,
  end_byte_offset: Buffer.byteLength(
    parent
      .slice(0, 3)
      .map((x) => JSON.stringify(x))
      .join("\n") + "\n"
  )
});
const inherited = parent
  .slice(1, meta.history_base.end_ordinal_exclusive)
  .map((record) => text(record.payload));
assert.deepEqual(inherited, ["parent-before-cutoff", "parent-cutoff-item"]);
assert(!inherited.includes("parent-after-cutoff-must-not-leak"));
assert.equal(text(child[1].payload), "child-own-turn");

const single = await read("single.jsonl");
assert.deepEqual(
  typed(single, "response_item").map((r) => r.payload.type),
  ["message", "function_call", "function_call_output", "message"]
);
assert.equal(
  typed(single, "response_item")[1].payload.call_id,
  typed(single, "response_item")[2].payload.call_id
);
assert.equal(typed(single, "response_item")[2].payload.output, "result-alpha");

const replacement = await read("replacement.jsonl");
const compacted = typed(replacement, "compacted")[0].payload;
assert.deepEqual(compacted.replacement_history.map(text), ["replacement-user", "replacement-assistant"]);
assert.equal(compacted.message, "summary text is not the model-history replacement");
assert.equal(compacted.replacement_history_metadata.length, compacted.replacement_history.length);
assert.equal(compacted.replacement_history_metadata[0].client_authored, true);
assert.equal(compacted.replacement_history_metadata[0].fallback_token_limit_override, 777);
assert.equal(
  compacted.replacement_history_metadata[1].delivered_assistant_message,
  "codex:code-mode-delivery:v1:complete"
);
assert.equal(compacted.retained_context.assistant_messages[0].value.text, "approved output");
assert.equal(compacted.guardian_history.items.length, 1);
assert.equal(compacted.mcp_resource_origins.origins[0].uri, "file:///fixture");
assert.equal(compacted.resume_metadata.previous_turn_settings.model, "gpt-test");
assert.equal(compacted.window_id, "win-seven");
assert.equal(typed(replacement, "world_state")[0].payload.full, true);
assert.deepEqual(typed(replacement, "world_state")[1].payload.state, { files: { a: "new" } });

const rollback = await read("rollback.jsonl");
const checkpointIndex = rollback.findIndex((record) => record.type === "compacted");
const checkpoint = rollback[checkpointIndex].payload;
assert.equal(checkpoint.replacement_history[0].content[0].text, "replacement-survives-rollback");
assert.equal(rollback.at(-1).payload.num_turns, 1);
assert.equal(checkpoint.window_number, 4);
// Official reconstruction selects a surviving replacement checkpoint before replaying its suffix;
// subsequent rollback only removes user turns in that suffix, not the replacement base.
const expectedAfterRollback = checkpoint.replacement_history.map(text);
assert.deepEqual(expectedAfterRollback, ["replacement-survives-rollback", "replacement-answer"]);
assert(!expectedAfterRollback.includes("rolled-back-turn"));
console.log("Codex paginated fixture protocol-oracle assertions passed (4 scenarios).");
