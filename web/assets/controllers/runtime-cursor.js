export function runtimeCursorFor(detail, runId) {
  const cursor = detail?.runtimeCursor;
  // Unedited conversations legitimately have no conversationVersion. The caller
  // compares versions before merging; cursor identity itself belongs to a run.
  return typeof runId === "string" &&
    cursor?.runId === runId &&
    Number.isInteger(cursor.index) &&
    cursor.index >= -1
    ? cursor
    : undefined;
}

/** Projected snapshots intentionally omit old deltas; never merge those back. */
export function eventsAfterSnapshot(detail, streamed = []) {
  if (!detail.runtimeEventsProjected) return streamed;
  const cursor = runtimeCursorFor(detail, detail.task?.activeRunId);
  if (!cursor) return [];
  const prefix = `runtime-${cursor.runId}-`;
  return streamed.filter((record) => {
    if (record.runId !== cursor.runId) return false;
    const suffix =
      typeof record.eventId === "string" && record.eventId.startsWith(prefix)
        ? record.eventId.slice(prefix.length)
        : "";
    const index = record.runtimeIndex ?? (/^\d+$/.test(suffix) ? Number(suffix) : undefined);
    return Number.isInteger(index) && index > cursor.index;
  });
}
