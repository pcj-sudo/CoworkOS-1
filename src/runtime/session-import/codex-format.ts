import { createHash } from "node:crypto";

export type CodexObject = Record<string, unknown>;
export interface CodexIssue {
  code: string;
  recordId?: string;
  detail: string;
}
export class CodexImportError extends Error {
  constructor(public readonly blockers: CodexIssue[]) {
    super(blockers.map((item) => `${item.code}: ${item.detail}`).join("; "));
    this.name = "CodexImportError";
  }
}
export interface CodexParseOptions {
  maxBytes?: number;
  maxLineBytes?: number;
  maxRecords?: number;
  maxDepth?: number;
  allowIncompleteTail?: boolean;
  /** Attestation from the snapshot acquisition layer, not an inference from a filename. */
  selfContained?: boolean;
}
export interface CodexSourceRecord {
  id: string;
  line: number;
  byteStart: number;
  byteEnd: number;
  raw?: string;
  value: CodexObject;
}
export interface CodexSourceSnapshot {
  schemaVersion: 1;
  adapterVersion: "codex-legacy-strict-v1" | "codex-paginated-alpha0.167.0-v1";
  sha256: string;
  raw?: string;
  byteLength: number;
  committedBytes: number;
  omittedTailBytes: number;
  firstBlankWithWhitespace?: number;
  selfContained: boolean;
  records: CodexSourceRecord[];
}
export interface CodexHistoricalRecord {
  id: string;
  sourceRecordId: string;
  position: number;
  turnId?: string;
  timestamp: number;
  kind: string;
  raw: CodexObject;
  /** Harness provenance is separate from the canonical API response item. */
  metadata?: CodexObject;
}
export interface CodexCallInstance {
  key: string;
  callId?: string;
  call: CodexHistoricalRecord;
  result?: CodexHistoricalRecord;
  argumentsRaw?: string;
  argumentsParsed?: CodexObject;
  argumentsValid: boolean;
  batch: number;
  ambiguous: boolean;
}
export interface CodexHistory {
  schemaVersion: 1;
  status: "supported" | "unsupported-required-format";
  source: CodexSourceSnapshot;
  threadId: string;
  blockers: CodexIssue[];
  notices: CodexIssue[];
  records: CodexHistoricalRecord[];
  effectiveRecords: CodexHistoricalRecord[];
  transitions: Array<{ recordId: string; kind: string; replacementIds: string[] }>;
  calls: CodexCallInstance[];
  /** Versioned reconstruction companions; never inserted as synthetic model text. */
  reconstruction?: {
    adapterVersion: string;
    checkpointRecordId?: string;
    worldStateBaseline: unknown;
    retainedContext: CodexObject;
    guardianHistory?: unknown;
    lastStartedTurnId?: string;
    previousTurnSettings?: CodexObject;
    referenceContextItem?: CodexObject;
    turnAttribution?: CodexObject;
    window: CodexObject;
  };
}
export const CODEX_SUPPORT_MATRIX = {
  adapter: "codex-legacy-strict-v1",
  officialReference: "af71942309704997f4bdc86c020717646423c080",
  supported: ["self-contained legacy response_item", "explicit replacement_history without rollback"],
  unsupported: [
    "paginated/S2",
    "history_base/fork inheritance",
    "legacy compaction",
    "rollback",
    "retained/realtime/inter-agent model inputs",
    "unknown required records"
  ],
  versionPolicy: "Shape-validated strict subset; no claim that a CLI version is wholly supported."
} as const;

export function codexHash(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
export function isCodexObject(value: unknown): value is CodexObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function safeJsonNumber(_key: string, value: unknown): unknown {
  if (
    typeof value === "number" &&
    (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
  ) {
    fail("unsafe-json-number", "JSON number cannot be represented without precision loss");
  }
  return value;
}
function fail(code: string, detail: string): never {
  throw new CodexImportError([{ code, detail }]);
}
function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1)
    fail("invalid-limit", "Limits must be positive safe integers");
  return value;
}
// Scan nesting before JSON.parse so a hostile deeply nested line never reaches the parser.
function checkDepth(raw: string, maximum: number, line: number): void {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < raw.length; index++) {
    const character = raw[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "[" || character === "{") {
      if (++depth > maximum) fail("depth-limit", `Line ${line} exceeds nesting limit`);
    } else if (character === "]" || character === "}") depth--;
  }
}
function parseRecord(line: string, lineNumber: number, maxDepth: number): CodexObject {
  checkDepth(line, maxDepth, lineNumber);
  const value: unknown = JSON.parse(line, safeJsonNumber);
  if (!isCodexObject(value) || typeof value.type !== "string")
    fail("invalid-record", `Missing record type at line ${lineNumber}`);
  return value;
}
/** Parses only supplied snapshot bytes. No paths, URLs, source configuration or auth are read. */
export function parseCodexSnapshot(
  input: string | Uint8Array,
  options: CodexParseOptions = {}
): CodexSourceSnapshot {
  const maxBytes = positiveLimit(options.maxBytes, 64 * 1024 * 1024);
  const maxLineBytes = positiveLimit(options.maxLineBytes, 16 * 1024 * 1024);
  const maxRecords = positiveLimit(options.maxRecords, 100_000);
  const maxDepth = positiveLimit(options.maxDepth, 64);
  const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  if (bytes.byteLength > maxBytes)
    fail("snapshot-size-limit", "Snapshot exceeds byte limit; nothing imported");
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail("invalid-utf8", "Snapshot is not valid UTF-8");
  }
  if (typeof input === "string" && raw !== input)
    fail("invalid-utf8", "Input contains unpaired Unicode surrogates");
  const records: CodexSourceRecord[] = [];
  let offset = 0;
  let omittedTailBytes = 0;
  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const hasNewline = index < lines.length - 1;
    const length = Buffer.byteLength(line) + (hasNewline ? 1 : 0);
    if (Buffer.byteLength(line) > maxLineBytes)
      fail("line-size-limit", `Line ${index + 1} exceeds byte limit`);
    if (!line.trim()) {
      offset += length;
      continue;
    }
    let value: CodexObject;
    try {
      value = parseRecord(line, index + 1, maxDepth);
    } catch (error) {
      if (error instanceof CodexImportError) throw error;
      if (!hasNewline && options.allowIncompleteTail) {
        omittedTailBytes = length;
        break;
      }
      fail("invalid-jsonl", `Invalid JSON at line ${index + 1}`);
    }
    if (records.length >= maxRecords) fail("record-limit", "Snapshot exceeds record count limit");
    records.push({
      id: `line:${index + 1}`,
      line: index + 1,
      byteStart: offset,
      byteEnd: offset + length,
      raw: line,
      value
    });
    offset += length;
  }
  return {
    schemaVersion: 1,
    adapterVersion: "codex-legacy-strict-v1",
    sha256: codexHash(bytes),
    raw,
    byteLength: bytes.byteLength,
    committedBytes: bytes.byteLength - omittedTailBytes,
    omittedTailBytes,
    selfContained: options.selfContained === true,
    records
  };
}

/** Streaming source parser. Raw bytes stay in the caller's immutable file snapshot. */
export async function parseCodexChunks(
  chunks: AsyncIterable<Uint8Array>,
  options: CodexParseOptions = {}
): Promise<CodexSourceSnapshot> {
  const maxBytes = positiveLimit(options.maxBytes, 64 * 1024 * 1024);
  const maxLineBytes = positiveLimit(options.maxLineBytes, 16 * 1024 * 1024);
  const maxRecords = positiveLimit(options.maxRecords, 100_000);
  const maxDepth = positiveLimit(options.maxDepth, 64);
  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const records: CodexSourceRecord[] = [];
  let fragments: Buffer[] = [];
  let lineBytes = 0;
  let byteLength = 0;
  let offset = 0;
  let lineNumber = 1;
  let omittedTailBytes = 0;
  let firstBlankWithWhitespace: number | undefined;
  function append(chunk: Buffer) {
    lineBytes += chunk.length;
    if (lineBytes > maxLineBytes) fail("line-size-limit", `Line ${lineNumber} exceeds byte limit`);
    if (chunk.length) fragments.push(chunk);
  }
  function finish(hasNewline: boolean) {
    const bytes = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, lineBytes);
    const byteEnd = offset + lineBytes + Number(hasNewline);
    fragments = [];
    lineBytes = 0;
    let line: string;
    try {
      line = decoder.decode(bytes);
    } catch {
      fail("invalid-utf8", "Snapshot is not valid UTF-8");
    }
    if (line && !line.trim()) firstBlankWithWhitespace ??= lineNumber;
    else if (line) {
      let value: CodexObject;
      try {
        value = parseRecord(line, lineNumber, maxDepth);
      } catch (error) {
        if (error instanceof CodexImportError) throw error;
        if (!hasNewline && options.allowIncompleteTail) {
          omittedTailBytes = byteEnd - offset;
          return;
        }
        fail("invalid-jsonl", `Invalid JSON at line ${lineNumber}`);
      }
      if (records.length >= maxRecords) fail("record-limit", "Snapshot exceeds record count limit");
      records.push({ id: `line:${lineNumber}`, line: lineNumber, byteStart: offset, byteEnd, value });
    }
    offset = byteEnd;
    lineNumber++;
  }
  for await (const value of chunks) {
    const chunk = Buffer.isBuffer(value)
      ? value
      : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    byteLength += chunk.length;
    if (byteLength > maxBytes) fail("snapshot-size-limit", "Snapshot exceeds byte limit; nothing imported");
    hash.update(chunk);
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      append(chunk.subarray(start, end));
      finish(true);
      start = end + 1;
    }
    append(chunk.subarray(start));
  }
  if (lineBytes) finish(false);
  return {
    schemaVersion: 1,
    adapterVersion: "codex-legacy-strict-v1",
    sha256: hash.digest("hex"),
    byteLength,
    committedBytes: byteLength - omittedTailBytes,
    omittedTailBytes,
    firstBlankWithWhitespace,
    selfContained: options.selfContained === true,
    records
  };
}

const supportedItems = new Set([
  "message",
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "local_shell_call",
  "local_shell_call_output",
  "reasoning"
]);
const displayEvents = new Set([
  "user_message",
  "agent_message",
  "agent_reasoning",
  "agent_reasoning_raw_content",
  "agent_reasoning_section_break",
  "token_count",
  "turn_started",
  "turn_complete",
  "task_started",
  "task_complete",
  "turn_aborted",
  "exec_command_begin",
  "exec_command_end",
  "exec_command_output_delta",
  "patch_apply_begin",
  "patch_apply_end",
  "mcp_tool_call_begin",
  "mcp_tool_call_end",
  "web_search_begin",
  "web_search_end",
  "warning",
  "error",
  "shutdown_complete",
  "stream_error",
  "session_configured"
]);
function timestamp(value: unknown): number {
  if (typeof value !== "string") return 0;
  const result = Date.parse(value);
  return Number.isFinite(result) ? result : 0;
}
export function reduceCodexSnapshot(source: CodexSourceSnapshot): CodexHistory {
  const blockers: CodexIssue[] = [];
  const notices: CodexIssue[] = [];
  const records: CodexHistoricalRecord[] = [];
  let effectiveRecords: CodexHistoricalRecord[] = [];
  const transitions: CodexHistory["transitions"] = [];
  let threadId = "";
  let turnId: string | undefined;
  let metaCount = 0;
  let sessionEnvironment: CodexHistoricalRecord | undefined;
  const block = (code: string, detail: string, recordId?: string) =>
    blockers.push({ code, detail, recordId });
  if (!source.selfContained)
    block(
      "unverified-self-contained",
      "Acquisition must attest this selected legacy rollout is complete and self-contained"
    );
  if (source.omittedTailBytes)
    notices.push({
      code: "incomplete-tail",
      detail: `${source.omittedTailBytes} uncommitted trailing bytes archived but excluded`
    });
  const add = (raw: unknown, src: CodexSourceRecord, suffix = ""): CodexHistoricalRecord | undefined => {
    if (!isCodexObject(raw) || typeof raw.type !== "string") {
      block("invalid-response-item", "Response item must be an object with type", src.id);
      return;
    }
    if (!supportedItems.has(raw.type))
      block("unknown-model-item", `Unsupported model item type ${raw.type}`, src.id);
    const record: CodexHistoricalRecord = {
      id: `${src.id}${suffix}`,
      sourceRecordId: src.id,
      position: records.length,
      turnId,
      timestamp: timestamp(src.value.timestamp),
      kind: raw.type,
      raw
    };
    records.push(record);
    return record;
  };
  for (const src of source.records) {
    const envelope = src.value;
    const payload = envelope.payload;
    if ("ordinal" in envelope)
      block("paginated-history", "Ordinal-bearing history requires the S2 resolver", src.id);
    const unknownEnvelopeKeys = Object.keys(envelope).filter(
      (key) => !["type", "payload", "timestamp", "ordinal"].includes(key)
    );
    if (unknownEnvelopeKeys.length)
      block(
        "unknown-envelope-metadata",
        `Unverified rollout metadata: ${unknownEnvelopeKeys.join(", ")}`,
        src.id
      );
    switch (envelope.type) {
      case "session_meta": {
        metaCount++;
        if (!isCodexObject(payload) || typeof payload.id !== "string" || !payload.id) {
          block("invalid-session-meta", "Session metadata needs a source identity", src.id);
          break;
        }
        threadId = payload.id;
        if (metaCount > 1 || records.length)
          block("ambiguous-session-meta", "Expected one initial session_meta", src.id);
        if (payload.history_mode !== undefined && payload.history_mode !== "legacy")
          block(
            "paginated-history",
            "Only explicit legacy or historical default legacy is supported",
            src.id
          );
        for (const field of [
          "history_base",
          "forked_from_id",
          "forked_from",
          "subagent_history_start_ordinal"
        ]) {
          if (payload[field] !== undefined && payload[field] !== null)
            block("inherited-history", `Cannot resolve ${field} with this adapter`, src.id);
        }
        if (
          payload.base_instructions !== undefined &&
          payload.base_instructions !== null &&
          (!isCodexObject(payload.base_instructions) || typeof payload.base_instructions.text !== "string")
        )
          block("invalid-session-meta", "base_instructions must contain string text", src.id);
        if (
          payload.dynamic_tools !== undefined &&
          payload.dynamic_tools !== null &&
          (!Array.isArray(payload.dynamic_tools) ||
            payload.dynamic_tools.some(
              (tool) =>
                !isCodexObject(tool) ||
                typeof tool.name !== "string" ||
                !tool.name ||
                typeof tool.description !== "string" ||
                !isCodexObject(tool.input_schema)
            ))
        )
          block(
            "invalid-session-meta",
            "dynamic_tools must contain named tool definitions with description and input_schema",
            src.id
          );
        // Preserve the whole source metadata as historical data, never current instructions/tools.
        sessionEnvironment = {
          id: src.id,
          sourceRecordId: src.id,
          position: records.length,
          timestamp: timestamp(envelope.timestamp),
          kind: "source_environment",
          raw: payload
        };
        records.push(sessionEnvironment);
        effectiveRecords.push(sessionEnvironment);
        break;
      }
      case "turn_context": {
        if (!isCodexObject(payload))
          block("invalid-turn-context", "turn_context payload must be an object", src.id);
        else {
          if (payload.turn_id !== undefined && (typeof payload.turn_id !== "string" || !payload.turn_id))
            block("invalid-turn-context", "turn_id must be a nonempty string when present", src.id);
          // An unidentified new context cannot inherit the previous context's turn identity.
          turnId = typeof payload.turn_id === "string" && payload.turn_id ? payload.turn_id : undefined;
          // Environment is historical material; never current system/tools or executable settings.
          const record: CodexHistoricalRecord = {
            id: src.id,
            sourceRecordId: src.id,
            position: records.length,
            turnId,
            timestamp: timestamp(envelope.timestamp),
            kind: "source_environment",
            raw: payload
          };
          records.push(record);
          effectiveRecords.push(record);
        }
        break;
      }
      case "response_item": {
        // New ResponseItemEnvelope metadata requires its own reducer; do not unwrap heuristically.
        const record = add(payload, src);
        if (record) effectiveRecords.push(record);
        break;
      }
      case "compacted": {
        if (!isCodexObject(payload) || !Array.isArray(payload.replacement_history)) {
          block(
            "legacy-compaction",
            "Absent/null replacement_history needs the official legacy reconstruction algorithm",
            src.id
          );
          break;
        }
        const unsupportedSidecars = Object.keys(payload).filter(
          (key) => key !== "message" && key !== "replacement_history" && payload[key] !== null
        );
        if (unsupportedSidecars.length)
          block(
            "compaction-sidecar",
            `Unverified replacement metadata: ${unsupportedSidecars.join(", ")}`,
            src.id
          );
        const replacement: CodexHistoricalRecord[] = [];
        payload.replacement_history.forEach((item, index) => {
          const record = add(item, src, `/replacement:${index}`);
          if (record) replacement.push(record);
        });
        effectiveRecords = sessionEnvironment ? [sessionEnvironment, ...replacement] : replacement;
        transitions.push({
          recordId: src.id,
          kind: "replacement_history",
          replacementIds: replacement.map((record) => record.id)
        });
        break;
      }
      case "event_msg": {
        if (!isCodexObject(payload) || typeof payload.type !== "string")
          block("invalid-event", "event_msg must have a typed payload", src.id);
        else if (payload.type === "thread_rolled_back")
          block(
            "rollback",
            "Rollback needs checkpoint segmentation and official turn-boundary semantics",
            src.id
          );
        else if (!displayEvents.has(payload.type))
          block(
            "unknown-required-event",
            `Event ${payload.type} has unverified model-context effects`,
            src.id
          );
        break;
      }
      default:
        block("unknown-required-record", `Unsupported rollout record ${String(envelope.type)}`, src.id);
    }
  }
  if (!metaCount) block("missing-session-meta", "Snapshot has no session_meta identity");
  if (!effectiveRecords.some((record) => record.kind !== "source_environment") && !transitions.length)
    block("no-model-history", "No response history or explicit empty checkpoint found");
  const calls: CodexCallInstance[] = [];
  const pending = new Map<string, CodexCallInstance[]>();
  let batch = 0;
  let lastWasCall = false;
  let environmentBoundary = 0;
  for (const record of effectiveRecords) {
    if (record.kind === "source_environment") environmentBoundary++;
    // Known turns have separate namespaces. Unknown turns are local to one context segment;
    // never infer that an unidentified context continues the preceding turn.
    const scope = record.turnId === undefined ? ["unknown", environmentBoundary] : ["turn", record.turnId];
    const pendingKey = (callId: string) => JSON.stringify([...scope, callId]);
    if (["function_call", "custom_tool_call", "local_shell_call"].includes(record.kind)) {
      if (!lastWasCall) batch++;
      const raw = record.raw;
      const callId = typeof raw.call_id === "string" && raw.call_id ? raw.call_id : undefined;
      const argumentsRaw =
        typeof raw.arguments === "string"
          ? raw.arguments
          : typeof raw.input === "string"
            ? raw.input
            : undefined;
      let argumentsParsed: CodexObject | undefined;
      if (record.kind === "function_call" && typeof raw.arguments === "string") {
        try {
          checkDepth(raw.arguments, 64, 0);
          const parsed: unknown = JSON.parse(raw.arguments, safeJsonNumber);
          if (isCodexObject(parsed)) argumentsParsed = parsed;
        } catch {
          /* Raw bytes remain available; compiler uses T. */
        }
      }
      const instance: CodexCallInstance = {
        key: `${threadId}/${record.id}/${callId ?? "missing-call-id"}`,
        callId,
        call: record,
        argumentsRaw,
        argumentsParsed,
        argumentsValid: argumentsParsed !== undefined,
        batch,
        ambiguous: false
      };
      calls.push(instance);
      if (callId) {
        const queue = pending.get(pendingKey(callId)) ?? [];
        if (queue.length) {
          instance.ambiguous = true;
          if (queue.length === 1) queue[0].ambiguous = true;
          notices.push({
            code: "ambiguous-call-id",
            recordId: record.id,
            detail: "Overlapping reuse of call_id; whole batch must remain unassociated structured transcript"
          });
        }
        queue.push(instance);
        pending.set(pendingKey(callId), queue);
      }
      lastWasCall = true;
    } else if (
      ["function_call_output", "custom_tool_call_output", "local_shell_call_output"].includes(record.kind)
    ) {
      const callId = record.raw.call_id;
      const queue = typeof callId === "string" ? pending.get(pendingKey(callId)) : undefined;
      const expected = record.kind.replace("_output", "");
      if (queue?.length === 1 && !queue[0].ambiguous && queue[0].call.kind === expected) {
        queue[0].result = record;
        pending.delete(pendingKey(callId as string));
        if (record.turnId === undefined)
          notices.push({
            code: "unknown-turn-association",
            recordId: record.id,
            detail: "Unique preceding call in the same context segment; source turn identity is unknown"
          });
      } else {
        notices.push({
          code: "unmatched-result",
          recordId: record.id,
          detail:
            "Result has no unique preceding matching call instance; retained without guessed association"
        });
        if (queue?.length === 1) queue[0].ambiguous = true;
      }
      lastWasCall = false;
    } else {
      lastWasCall = false;
    }
  }
  for (const call of calls) {
    if (!call.result)
      notices.push({
        code: "missing-result",
        recordId: call.call.id,
        detail: "Source result not uniquely recorded; execution status unknown, never retry automatically"
      });
  }
  return {
    schemaVersion: 1,
    status: blockers.length ? "unsupported-required-format" : "supported",
    source,
    threadId,
    blockers,
    notices,
    records,
    effectiveRecords,
    transitions,
    calls
  };
}
