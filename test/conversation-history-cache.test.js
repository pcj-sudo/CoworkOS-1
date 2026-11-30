import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, appendFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationHistoryFileCache } from "../dist/src/runtime/conversation-history-cache.js";
import {
  readTaskRuntimeEvents,
  readTaskConversationSnapshot,
  compactTaskRuntimeEvents
} from "../dist/src/runtime/conversation-history.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cowork-history-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const line = (value) => `${JSON.stringify(value)}\n`;

test("JSONL cache reuses unchanged records and reads only appended bytes plus guard", async (t) => {
  const root = await fixture(t);
  const path = join(root, "events");
  const cache = new ConversationHistoryFileCache();
  await writeFile(path, Array.from({ length: 10000 }, (_, index) => line({ index })).join(""));
  const first = await cache.read(path);
  const bytes = cache.stats.bytesRead;
  assert.equal(await cache.read(path), first);
  assert.equal(cache.stats.bytesRead, bytes);
  await appendFile(path, line({ index: 10000 }));
  const next = await cache.read(path);
  assert.equal(next.length, 10001);
  assert.equal(next[0], first[0]);
  assert.ok(cache.stats.bytesRead - bytes < 300);
  assert.equal(cache.stats.incrementalReads, 1);
  const concurrent = await Promise.all([cache.read(path), cache.read(path)]);
  assert.equal(concurrent[0], concurrent[1]);
});

test("partial UTF-8 and valid unterminated records are reconciled exactly once", async (t) => {
  const root = await fixture(t);
  const path = join(root, "events");
  const cache = new ConversationHistoryFileCache();
  const bytes = Buffer.from(line({ text: "中文" }));
  const split = bytes.indexOf(Buffer.from("中")) + 1;
  await writeFile(path, bytes.subarray(0, split));
  assert.deepEqual(await cache.read(path), []);
  await appendFile(path, bytes.subarray(split, bytes.length - 1));
  assert.deepEqual(await cache.read(path), [{ text: "中文" }]);
  await appendFile(path, `\ninvalid\n${line({ second: true })}{"pending":`);
  assert.deepEqual(await cache.read(path), [{ text: "中文" }, { second: true }]);
  await appendFile(path, "true}\n");
  assert.deepEqual(await cache.read(path), [{ text: "中文" }, { second: true }, { pending: true }]);
});

test("replacement, truncation, rewrite, deletion and eviction never retain stale history", async (t) => {
  const root = await fixture(t);
  const path = join(root, "events");
  const cache = new ConversationHistoryFileCache(10000, 1);
  await writeFile(path, line({ original: "long record" }));
  await cache.read(path);
  await writeFile(join(root, "replacement"), line({ replaced: true }));
  await rename(join(root, "replacement"), path);
  assert.deepEqual(await cache.read(path), [{ replaced: true }]);
  await writeFile(path, line({ x: 1 }));
  assert.deepEqual(await cache.read(path), [{ x: 1 }]);
  await writeFile(path, line({ x: 2 }));
  assert.deepEqual(await cache.read(path), [{ x: 2 }]);
  await writeFile(path, line({ grown: "after truncation grows longer than before" }));
  assert.deepEqual(await cache.read(path), [{ grown: "after truncation grows longer than before" }]);
  const other = join(root, "other");
  await writeFile(other, line({ other: true }));
  await cache.read(other);
  assert.equal(cache.size, 1);
  const reads = cache.stats.fullReads;
  await cache.read(path);
  assert.equal(cache.stats.fullReads, reads + 1);
  await rm(path);
  assert.deepEqual(await cache.read(path), []);
  assert.equal(cache.size, 0);
  const tiny = new ConversationHistoryFileCache(1);
  assert.deepEqual(await tiny.read(other), [{ other: true }]);
  assert.equal(tiny.size, 0);
});

test("UI projection drops completed deltas only, retaining final thinking/tool args, live deltas and raw indexes", async (t) => {
  const root = await fixture(t);
  const run = join(root, "task", "runs", "run-a");
  await mkdir(run, { recursive: true });
  await writeFile(join(run, "run.json"), JSON.stringify({ createdAt: "2026-01-01" }));
  const start = { role: "assistant", timestamp: 1, content: [] };
  const final = {
    ...start,
    content: [
      { type: "thinking", thinking: "reasoning" },
      { type: "toolCall", name: "test", arguments: { final: true } }
    ]
  };
  const completed = [
    { type: "turn_start" },
    { type: "message_start", message: start },
    ...Array.from({ length: 10000 }, () => ({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "x" }
    })),
    { type: "message_end", message: final },
    { type: "tool_execution_start", toolCallId: "tool" },
    { type: "tool_execution_update", toolCallId: "tool", partialResult: { text: "partial" } },
    { type: "tool_execution_end", toolCallId: "tool", result: { text: "final" } },
    { type: "turn_end" }
  ];
  const live = [
    { type: "message_start", message: { ...start, timestamp: 2 } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "live" } }
  ];
  await writeFile(join(run, "runtime-output.log"), [...completed, ...live].map(line).join(""));
  const ledger = { type: "inbox.consumed", payload: { messageId: "user", delivery: "steer" } };
  await writeFile(join(run, "run_events.jsonl"), line(ledger));
  const full = await readTaskRuntimeEvents(root, "task");
  const compact = await readTaskConversationSnapshot(root, "task");
  assert.equal(full.length - compact.length, 10000);
  assert.deepEqual(compact, compactTaskRuntimeEvents(full));
  assert.deepEqual(compact.find((record) => record.payload?.type === "message_end").payload.message, final);
  assert.equal(
    compact.find((record) => record.payload?.type === "message_end").eventId,
    "runtime-run-a-10002"
  );
  assert.deepEqual(compact.at(-1), ledger);
  assert.deepEqual(
    compact.slice(-3, -1).map((record) => record.payload),
    live
  );
  assert.equal(full.filter((record) => record.payload?.type === "message_update").length, 10001);
  assert.deepEqual(await readTaskRuntimeEvents(root, "missing"), []);
  await appendFile(
    join(run, "runtime-output.log"),
    line({
      type: "message_end",
      message: { ...start, timestamp: 2, content: [{ type: "thinking", thinking: "live done" }] }
    })
  );
  const finished = await readTaskConversationSnapshot(root, "task");
  assert.equal(finished.filter((record) => record.payload?.type === "message_update").length, 0);
});

test("projection is conservative for missing starts, mismatched ends and run/turn boundaries", () => {
  const update = { type: "message_update" };
  assert.deepEqual(
    compactTaskRuntimeEvents([update, { type: "message_end", message: { role: "assistant" } }])[0],
    update
  );
  const events = [
    { type: "message_start", message: { role: "assistant", id: "a" } },
    update,
    { type: "message_end", message: { role: "assistant", id: "b" } }
  ];
  assert.deepEqual(compactTaskRuntimeEvents(events), events);
  const wrapped = events.map((payload, index) => ({
    type: "runtime_event",
    runId: index === 2 ? "b" : "a",
    payload
  }));
  assert.deepEqual(compactTaskRuntimeEvents(wrapped), wrapped);
});
