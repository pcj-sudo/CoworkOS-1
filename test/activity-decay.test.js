import assert from "node:assert/strict";
import { test } from "node:test";
import { activityView, compareActivity } from "../dist/src/domain/activity-decay.js";
const DAY = 86400000;
const at = Date.UTC(2026, 10, 27);
const item = (days, extra = {}) => ({
  createdAt: new Date(at - 20 * DAY).toISOString(),
  updatedAt: new Date(at - days * DAY).toISOString(),
  ...extra
});
test("three/seven day activity transitions use strict thresholds and stable archive times", () => {
  assert.equal(activityView(item(3), at).state, "active");
  assert.equal(activityView(item(3.01), at).state, "faded");
  assert.equal(activityView(item(7), at).state, "faded");
  const archived = activityView(item(8), at);
  assert.equal(archived.state, "archived");
  assert.equal(archived.archivedAt, new Date(at - DAY).toISOString());
  assert.deepEqual(activityView(item(8), at + DAY), archived);
});
test("running and malformed dates stay accessible, new activity revives without touching old data", () => {
  assert.equal(activityView(item(20, { status: "running" }), at).state, "active");
  assert.equal(activityView(item(20, { updatedAt: "bad" }), at).state, "active");
  const old = item(20);
  const before = JSON.stringify(old);
  activityView(old, at);
  assert.equal(JSON.stringify(old), before);
  assert.equal(activityView({ ...old, lastActivityAt: new Date(at).toISOString() }, at).state, "active");
});
test("natural fading sorts after active work, and archived work remains last", () => {
  const records = [8, 4, 1].map((days) => ({ days, activity: activityView(item(days), at) }));
  assert.deepEqual(
    records.sort(compareActivity).map((record) => record.days),
    [1, 4, 8]
  );
});
