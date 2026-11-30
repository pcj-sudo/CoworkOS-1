import { eventsAfterSnapshot, runtimeCursorFor } from "./runtime-cursor.js";

// A conservative, allocation-free string estimate, not another history serialization.
// Stop early on oversized/deep input rather than walking an unbounded transcript.
function estimateBytes(value, budget) {
  let bytes = 0;
  let nodes = 0;
  const seen = new WeakSet();
  function visit(item, depth) {
    if (bytes > budget) return;
    if (++nodes > 200000 || depth > 64) {
      bytes = Infinity;
      return;
    }
    if (typeof item === "string") {
      bytes += item.length * 3 + 16;
      return;
    }
    if (!item || typeof item !== "object") {
      bytes += 16;
      return;
    }
    if (seen.has(item)) return;
    seen.add(item);
    bytes += 32;
    if (Array.isArray(item)) {
      for (const child of item) {
        visit(child, depth + 1);
        if (bytes > budget) break;
      }
    } else {
      for (const key of Object.keys(item)) {
        bytes += key.length * 3 + 8;
        visit(item[key], depth + 1);
        if (bytes > budget) break;
      }
    }
  }
  visit(value, 0);
  return bytes;
}

function snapshotBytes(detail, budget) {
  if (!Number.isFinite(detail.viewBytes) || detail.viewBytes < 0) return estimateBytes(detail, budget);
  if (detail.viewBytes > budget) return detail.viewBytes;
  const { messages: _messages, events: _events, runtimeEvents, ...metadata } = detail;
  // viewBytes covers the HTTP snapshot, but SSE may have appended since then.
  const extraEvents =
    runtimeCursorFor(detail, detail.task?.activeRunId) && detail.runtimeEventsProjected
      ? eventsAfterSnapshot(detail, runtimeEvents)
      : runtimeEvents;
  return detail.viewBytes + estimateBytes([metadata, extraEvents], budget - detail.viewBytes);
}

/** Bounded LRU snapshots; pending reads belong to a navigation, not just a Task. */
export function createTaskViewCache({
  limit = 4,
  maxRecords = 50000,
  maxEntryBytes = 32 * 1024 * 1024,
  maxTotalBytes = 64 * 1024 * 1024
} = {}) {
  const views = new Map();
  let totalBytes = 0;
  const remove = (taskId) => {
    totalBytes -= views.get(taskId)?.bytes || 0;
    views.delete(taskId);
  };
  let navigation = { taskId: undefined };
  return {
    enter(taskId) {
      if (navigation.taskId !== taskId) navigation = { taskId };
      return navigation;
    },
    current(identity) {
      return navigation === identity;
    },
    remember(detail, scrollTop = 0) {
      const taskId = detail?.task?.taskId;
      if (!taskId || detail.loading) return;
      remove(taskId);
      const records =
        (detail.messages?.length || 0) + (detail.runtimeEvents?.length || 0) + (detail.events?.length || 0);
      if (records > maxRecords) return;
      const bytes = snapshotBytes(detail, Math.min(maxEntryBytes, maxTotalBytes));
      if (bytes > maxEntryBytes || bytes > maxTotalBytes) return;
      views.set(taskId, { detail, scrollTop, bytes });
      totalBytes += bytes;
      while (views.size > limit || totalBytes > maxTotalBytes) remove(views.keys().next().value);
    },
    restore(taskId) {
      const saved = views.get(taskId);
      if (!saved) return;
      // Transfer ownership to the active view: SSE may grow its arrays in place.
      // Re-admit and re-account it only when navigating away again.
      remove(taskId);
      return saved;
    }
  };
}

/** New servers revision the large transcript. Old servers retain value equality. */
export function detailViewSignature(detail) {
  const { elapsedMs: _elapsed, observedAt: _observed, ...statistics } = detail.statistics || {};
  if (detail.viewRevision === undefined) return JSON.stringify({ ...detail, statistics });
  const { messages: _messages, runtimeEvents: _runtimeEvents, events: _events, ...metadata } = detail;
  // SSE appends in place between HTTP snapshots, independently of viewRevision.
  return JSON.stringify({ ...metadata, statistics, streamLength: detail.runtimeEvents?.length });
}
