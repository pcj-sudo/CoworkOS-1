import assert from "node:assert/strict";
import { test } from "node:test";
import { createTaskViewCache, detailViewSignature } from "../web/assets/controllers/task-view-cache.js";
import { createCoalescedRead } from "../web/assets/controllers/coalesced-read.js";
import { eventsAfterSnapshot, runtimeCursorFor } from "../web/assets/controllers/runtime-cursor.js";

const detail = (taskId) => ({ task: { taskId }, messages: [{ content: taskId }] });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test("Task snapshots restore scroll, evict least recently used and reject A-B-A navigation identity", () => {
  const cache = createTaskViewCache({ limit: 2, maxRecords: 5 });
  const a = cache.enter("a");
  cache.remember(detail("a"), 123);
  cache.enter("b");
  cache.remember(detail("b"));
  const newA = cache.enter("a");
  assert.equal(cache.current(a), false);
  assert.equal(cache.current(newA), true);
  assert.equal(cache.restore("a").scrollTop, 123);
  assert.equal(cache.restore("a"), undefined, "active view owns the snapshot while SSE grows it");
  cache.remember(detail("a"), 123);
  cache.remember(detail("c"));
  assert.equal(cache.restore("b"), undefined);
  cache.remember({ ...detail("a"), loading: true });
  assert.equal(cache.restore("a").scrollTop, 123);
  cache.remember({ ...detail("a"), messages: Array(6).fill({}) });
  assert.equal(cache.restore("a"), undefined);
});

test("byte budgets evict retained snapshots and oversized individual payloads without serialization", () => {
  const cache = createTaskViewCache({ maxEntryBytes: 12000, maxTotalBytes: 18000 });
  const snapshot = (taskId) => ({
    ...detail(taskId),
    viewBytes: 10000,
    runtimeEventsProjected: true,
    conversationVersion: 1,
    runtimeCursor: { runId: "run", index: 4 },
    task: { taskId, activeRunId: "run" },
    runtimeEvents: []
  });
  const a = snapshot("a");
  a.messages.toJSON = () => {
    throw Error("must not serialize");
  };
  cache.remember(a);
  cache.remember(snapshot("b"));
  assert.equal(cache.restore("a"), undefined, "total budget evicts the oldest snapshot");
  assert.equal(cache.restore("b").detail.task.taskId, "b");
  cache.remember({ ...snapshot("huge"), viewBytes: 20000 });
  assert.equal(cache.restore("huge"), undefined);
  cache.remember({ ...detail("legacy"), messages: [{ content: "x".repeat(5000) }] });
  assert.equal(cache.restore("legacy"), undefined, "one giant legacy message exceeds the byte estimate");
  const active = snapshot("live");
  cache.remember(active);
  const restored = cache.restore("live").detail;
  restored.runtimeEvents.push({ runId: "run", eventId: "runtime-run-5", content: "x".repeat(5000) });
  cache.remember(restored);
  assert.equal(cache.restore("live"), undefined, "new SSE bytes are accounted beyond viewBytes");
});

test("default budgets admit a 28MiB projected view but bound retained snapshots to 64MiB", () => {
  const cache = createTaskViewCache();
  const snapshot = (taskId, mib = 28) => ({
    ...detail(taskId),
    viewBytes: mib * 1024 * 1024,
    runtimeEventsProjected: true,
    runtimeCursor: { runId: "run", index: 4 },
    task: { taskId, activeRunId: "run" },
    runtimeEvents: []
  });
  cache.remember(snapshot("a"));
  assert.equal(cache.restore("a").detail.task.taskId, "a");
  for (const taskId of ["a", "b", "c"]) cache.remember(snapshot(taskId));
  assert.equal(cache.restore("a"), undefined);
  assert.equal(cache.restore("b").detail.task.taskId, "b");
  assert.equal(cache.restore("c").detail.task.taskId, "c");
  cache.remember(snapshot("oversized", 33));
  assert.equal(cache.restore("oversized"), undefined);
});

test("continuous soft invalidations deliver each slow first frame, hard mutations reject old data", async () => {
  const gates = [],
    applied = [];
  const request = createCoalescedRead(async (_key, { isCurrent }) => {
    const gate = deferred();
    gates.push(gate);
    await gate.promise;
    applied.push(isCurrent());
  });
  const pending = request("a");
  for (let i = 0; i < 3; i++) {
    request("a", { soft: true });
    request("a", { soft: true });
    gates[i].resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(applied[i], true);
  }
  request("a");
  gates[3].resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(applied[3], false);
  gates[4].resolve();
  await pending;
  assert.equal(applied[4], true);
});

test("revision signatures do not serialize large history but retain metadata, SSE and legacy semantics", () => {
  const value = { ...detail("a"), viewRevision: "one", events: [], runtimeEvents: [] };
  value.messages.toJSON = () => {
    throw Error("large history serialized");
  };
  const before = detailViewSignature(value);
  assert.equal(detailViewSignature({ ...value, statistics: { elapsedMs: 2 } }), before);
  assert.notEqual(detailViewSignature({ ...value, viewRevision: "two" }), before);
  assert.notEqual(detailViewSignature({ ...value, runtimeEvents: [{}] }), before);
  assert.notEqual(detailViewSignature({ ...value, editableMessage: { messageId: "edit" } }), before);
  assert.notEqual(detailViewSignature(detail("a")), detailViewSignature({ ...detail("a"), messages: [] }));
});

test("projected cursors retain new same-run SSE records even for unedited unversioned conversations", () => {
  const snapshot = {
    task: { activeRunId: "run-a" },
    conversationVersion: 1,
    runtimeEventsProjected: true,
    runtimeCursor: { runId: "run-a", index: 4 }
  };
  const records = [3, 4, 5].map((index) => ({ runId: "run-a", eventId: `runtime-run-a-${index}` }));
  assert.deepEqual(eventsAfterSnapshot(snapshot, records), [records[2]]);
  assert.deepEqual(eventsAfterSnapshot(snapshot, [{ runId: "run-b", runtimeIndex: 8 }]), []);
  assert.equal(runtimeCursorFor(snapshot, "run-b"), undefined);
  const unversioned = { ...snapshot, conversationVersion: undefined };
  assert.deepEqual(runtimeCursorFor(unversioned, "run-a"), snapshot.runtimeCursor);
  assert.deepEqual(eventsAfterSnapshot(unversioned, records), [records[2]]);
  assert.equal(runtimeCursorFor({ runtimeCursor: { index: 4 } }, undefined), undefined);
  assert.deepEqual(eventsAfterSnapshot({}, records), records);
});
