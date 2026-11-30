import assert from "node:assert/strict";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { decodeCodexZstd } from "../dist/src/runtime/session-import/codex-zstd.js";
import { parseCodexSnapshot } from "../dist/src/runtime/session-import/codex-format.js";
import {
  CODEX_PAGINATED_ADAPTER,
  reduceCodexPaginatedSnapshot
} from "../dist/src/runtime/session-import/codex-paginated-reducer.js";
const encoded = (rows) => Buffer.from(rows.map(JSON.stringify).join("\n") + "\n");
const message = (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const frame = (rows) => zstdCompressSync(encoded(rows));
function history(raw) {
  const parsed = parseCodexSnapshot(raw, { selfContained: true });
  return reduceCodexPaginatedSnapshot({
    ...parsed,
    adapterVersion: CODEX_PAGINATED_ADAPTER,
    lineage: { selectedThreadId: "thread", selectedRolloutId: "rollout", revision: "fixture", objects: [] }
  });
}
test("all concatenated Zstd frames are decoded, including the user message after a metadata-only frame", () => {
  const first = [{ ordinal: 0, type: "session_meta", payload: { id: "thread", history_mode: "paginated" } }];
  const last = [{ ordinal: 1, type: "response_item", payload: message("USER IN SECOND FRAME") }];
  const raw = decodeCodexZstd(Buffer.concat([frame(first), frame(last)]), 10000);
  assert.deepEqual(raw, Buffer.concat([encoded(first), encoded(last)]));
  const r = history(raw);
  assert.equal(r.status, "supported");
  assert.ok(JSON.stringify(r.effectiveRecords).includes("USER IN SECOND FRAME"));
});
test("checkpoint and rollback across frames preserve only the surviving history", () => {
  const first = [
    { ordinal: 0, type: "session_meta", payload: { id: "thread", history_mode: "paginated" } },
    {
      ordinal: 1,
      type: "compacted",
      payload: { replacement_history: [message("CHECKPOINT KEPT")], window_number: 1 }
    }
  ];
  const second = [{ ordinal: 2, type: "response_item", payload: message("TURN REMOVED") }];
  const third = [{ ordinal: 3, type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }];
  const r = history(decodeCodexZstd(Buffer.concat([frame(first), frame(second), frame(third)]), 10000));
  assert.equal(r.status, "supported", JSON.stringify(r.blockers));
  const messages = JSON.stringify(r.effectiveRecords);
  assert.ok(messages.includes("CHECKPOINT KEPT"));
  assert.ok(!messages.includes("TURN REMOVED"));
});
test("corrupt, incomplete and trailing frames are rejected rather than accepting a first-frame prefix", () => {
  const one = zstdCompressSync(Buffer.from("one\n")),
    two = zstdCompressSync(Buffer.from("second\n"));
  for (const bad of [
    Buffer.from("garbage"),
    two.subarray(0, two.length - 1),
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff])
  ])
    assert.throws(() => decodeCodexZstd(Buffer.concat([one, bad]), 1000));
});
test("decoded cap applies to total frames and seekable skip frames are consumed exactly", () => {
  const one = zstdCompressSync(Buffer.from("a".repeat(100))),
    two = zstdCompressSync(Buffer.from("b".repeat(100)));
  assert.throws(() => decodeCodexZstd(Buffer.concat([one, two]), 150));
  const seek = Buffer.alloc(12);
  seek.writeUInt32LE(0x184d2a5e);
  seek.writeUInt32LE(4, 4);
  assert.equal(decodeCodexZstd(Buffer.concat([one, seek, two]), 300).length, 200);
  assert.throws(() => decodeCodexZstd(Buffer.concat([one, seek.subarray(0, 9)]), 300));
});
