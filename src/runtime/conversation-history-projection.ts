type EventRecord = Record<string, unknown>;

/** Lossless-for-display projection: completed assistant messages carry their
 * final thinking/text/tool-call arguments on message_end. Keep every other
 * boundary/ledger/tool event, and ALL deltas of unfinished messages. No IDs are
 * synthesized or renumbered; the input is never mutated. */
export function compactTaskRuntimeEvents(events: EventRecord[]): EventRecord[] {
  return project(events).map(({ event }) => event);
}

export function indexedConversationProjection(
  events: EventRecord[]
): Array<{ event: EventRecord; index: number }> {
  return project(events);
}

function project(events: EventRecord[]): Array<{ event: EventRecord; index: number }> {
  const omitted = new Set<number>();
  let active: { message: EventRecord; updates: number[]; runId: unknown } | undefined;
  for (let index = 0; index < events.length; index++) {
    const record = events[index]!;
    const event = record.type === "runtime_event" ? (record.payload as EventRecord) : record;
    if (!event) continue;
    if (active && record.runId !== active.runId) active = undefined;
    const message = event.message as EventRecord | undefined;
    if (event.type === "message_start") {
      active = message?.role === "assistant" ? { message, updates: [], runId: record.runId } : undefined;
    } else if (event.type === "message_update" && active) {
      active.updates.push(index);
    } else if (event.type === "message_end") {
      if (
        active &&
        message?.role === "assistant" &&
        sameMessage(active.message, message) &&
        Array.isArray(message.content) &&
        message.content.length > 0 &&
        !["error", "aborted", "length"].includes(String(message.stopReason))
      ) {
        for (const update of active.updates) omitted.add(update);
      }
      active = undefined;
    } else if (event.type === "turn_end" || event.type === "agent_end") {
      active = undefined;
    }
  }
  const completedTools = new Map<unknown, Set<string>>();
  return events.flatMap((record, index) => {
    if (omitted.has(index)) return [];
    const wrapped = record.type === "runtime_event";
    const source = wrapped ? (record.payload as EventRecord) : record;
    if (!source) return [{ event: record, index }];
    let event = source;
    // These aggregate copies are never read by activity/exchange/work-log UI.
    // Keep the event itself (and its original ID) as a lifecycle/cursor boundary.
    if (source.type === "agent_end" && "messages" in source) {
      event = { ...source };
      delete event.messages;
    } else if (source.type === "turn_end" && "toolResults" in source) {
      event = { ...source };
      delete event.toolResults;
    }
    let tools = completedTools.get(record.runId);
    if (!tools) {
      tools = new Set();
      completedTools.set(record.runId, tools);
    }
    if (source.type === "tool_execution_end" && typeof source.toolCallId === "string") {
      tools.add(source.toolCallId);
    }
    const message = source.message as EventRecord | undefined;
    if (
      ["message_start", "message_end"].includes(String(source.type)) &&
      message?.role === "toolResult" &&
      typeof message.toolCallId === "string" &&
      tools.has(message.toolCallId)
    ) {
      // buildWorkLog only uses toolResult identity and timestamp. Actual result
      // diagnostics are rendered from the preceding tool_execution_end.result.
      const projected = { ...message };
      delete projected.content;
      delete projected.details;
      event = { ...event, message: projected };
    }
    return [{ event: event === source ? record : wrapped ? { ...record, payload: event } : event, index }];
  });
}

function sameMessage(start: EventRecord, end: EventRecord): boolean {
  if (start.id !== undefined && end.id !== undefined) return start.id === end.id;
  if (start.timestamp !== undefined && end.timestamp !== undefined) return start.timestamp === end.timestamp;
  return true;
}
