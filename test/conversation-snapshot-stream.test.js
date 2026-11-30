import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { streamRunEvents } from "../dist/src/dashboard/event-stream.js";

async function fixture(t, query = "") {
  const root = await mkdtemp(join(tmpdir(), "cowork-snapshot-stream-"));
  const directory = join(root, "task", "runs", "run");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "runtime-output.log");
  const request = new EventEmitter();
  request.url = `/api/tasks/task/stream${query}`;
  const response = new EventEmitter();
  const records = [];
  response.writeHead = () => {};
  response.write = (chunk) => {
    const line = String(chunk)
      .split("\n")
      .find((value) => value.startsWith("data: "));
    if (line) records.push(JSON.parse(line.slice(6)));
    return true;
  };
  response.end = () => response.emit("close");
  t.after(async () => {
    request.emit("close");
    response.emit("close");
    await rm(root, { recursive: true, force: true });
  });
  return { path, records, start: () => streamRunEvents(request, response, "task", "run", root) };
}
async function waitFor(check) {
  const end = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < end, "stream should publish within fixture deadline");
    await delay(10);
  }
}
const line = (event) => JSON.stringify(event) + "\n";
const start = { type: "message_start", message: { role: "assistant", timestamp: 1, content: [] } };
const update = {
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "text" }
};
const end = {
  type: "message_end",
  message: { role: "assistant", timestamp: 1, content: [{ type: "text", text: "text" }] }
};

test("SSE initial replay folds settled deltas but follows new live deltas with original IDs", async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, [start, update, end].map(line).join(""));
  f.start();
  await waitFor(() => f.records.length >= 2);
  assert.deepEqual(
    f.records.map((event) => event.eventId),
    ["runtime-run-0", "runtime-run-2"]
  );
  await appendFile(f.path, line(update));
  await waitFor(() => f.records.length === 3);
  assert.equal(f.records[2].eventId, "runtime-run-3");
  assert.equal(f.records[2].payload.type, "message_update");
});

test("SSE snapshot cursor skips covered events and retains the unseen suffix", async (t) => {
  const f = await fixture(t, "?afterRun=run&after=1");
  await writeFile(f.path, [start, update, end].map(line).join(""));
  f.start();
  await waitFor(() => f.records.length === 1);
  assert.equal(f.records[0].eventId, "runtime-run-2");
});

test("a cursor from a different run cannot hide the new run", async (t) => {
  const f = await fixture(t, "?afterRun=old-run&after=999");
  await writeFile(f.path, [start, update, end].map(line).join(""));
  f.start();
  await waitFor(() => f.records.length >= 2);
  assert.equal(f.records[0].eventId, "runtime-run-0");
});
