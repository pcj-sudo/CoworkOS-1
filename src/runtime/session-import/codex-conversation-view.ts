import type { HistoricalConversationMetadata } from "../conversation-view.js";
import {
  readCodexImportProvenance,
  validatedCodexCarrier,
  type ObjectValue
} from "./codex-import-provenance.js";
const object = (value: unknown): value is ObjectValue =>
  !!value && typeof value === "object" && !Array.isArray(value);
function sourceRole(record: ObjectValue): string {
  const raw = record.raw as ObjectValue;
  const kind = String(record.kind);
  if (kind === "message") return String(raw.role);
  if (kind.endsWith("_output")) return "tool_result";
  if (kind.endsWith("_call") || kind === "reasoning" || kind === "agent_message") return "assistant";
  return "source_environment";
}
function carrierText(message: ObjectValue): string | undefined {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content) && message.content.length >= 1) {
    const block = message.content[0];
    if (object(block) && block.type === "text" && typeof block.text === "string") return block.text;
  }
  return undefined;
}
function parseObject(text: string | undefined): ObjectValue | undefined {
  if (text === undefined) return undefined;
  try {
    const result: unknown = JSON.parse(text);
    return object(result) ? result : undefined;
  } catch {
    return undefined;
  }
}
function pretty(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
}
function argumentsText(value: unknown): string {
  if (typeof value !== "string") return pretty(value);
  try {
    return pretty(JSON.parse(value));
  } catch {
    return value;
  }
}
function textBlocks(value: unknown): string {
  if (!Array.isArray(value)) return pretty(value);
  return value
    .map((block) => (object(block) && typeof block.text === "string" ? block.text : pretty(block)))
    .join("\n");
}
function describe(
  record: ObjectValue,
  source: ObjectValue
): { content: string; kind: HistoricalConversationMetadata["kind"]; label: string; toolName?: string } {
  const kind = String(record.kind);
  const toolName = typeof source.name === "string" ? source.name : undefined;
  if (kind.endsWith("_call"))
    return {
      kind: "tool-call",
      label: "历史工具调用",
      toolName,
      content: argumentsText(source.arguments ?? source.input ?? source.action ?? source)
    };
  if (kind.endsWith("_output"))
    return { kind: "tool-result", label: "历史工具结果", content: pretty(source.output) };
  if (kind === "reasoning")
    return {
      kind: "reasoning",
      label: "历史推理",
      content:
        [source.summary, source.content]
          .filter((value) => value !== undefined)
          .map(textBlocks)
          .filter(Boolean)
          .join("\n\n") || pretty(source)
    };
  if (kind === "message")
    return {
      kind: "context",
      label: source.role === "developer" ? "历史开发者上下文" : "历史系统上下文",
      content: textBlocks(source.content)
    };
  const { content, ...metadata } = source;
  return {
    kind: "context",
    label:
      kind === "additional_tools"
        ? "历史工具定义"
        : kind === "agent_message"
          ? "历史代理消息"
          : "历史环境上下文",
    content: Array.isArray(content)
      ? [textBlocks(content), pretty(metadata)].filter(Boolean).join("\n\n")
      : pretty(source)
  };
}
function display(
  message: ObjectValue,
  content: string,
  metadata: Omit<HistoricalConversationMetadata, "transportRole" | "raw">,
  raw?: string
): ObjectValue {
  return {
    ...message,
    role: "assistant",
    content,
    historical: {
      kind: metadata.kind,
      label: metadata.label,
      ...(metadata.sourceRole === undefined ? {} : { sourceRole: metadata.sourceRole }),
      ...(metadata.recordId === undefined ? {} : { recordId: metadata.recordId }),
      ...(metadata.toolName === undefined ? {} : { toolName: metadata.toolName }),
      transportRole: message.role === "user" ? "user" : "assistant",
      ...(raw === undefined ? {} : { raw })
    }
  };
}

/** Display-only projection. A verified cold-session prefix, never text patterns,
 * establishes provenance. Missing/damaged archives fail open without hiding input.
 * No session, message, manifest or archive is written or mutated here. */
export async function projectCodexConversation(input: {
  workspaceRoot: string;
  taskId: string;
  messages: unknown[];
}): Promise<unknown[]> {
  // Cold imports store messages; live Main snapshots store the complete branch.
  // Validate the same exact message prefix in either representation, never the
  // compaction-aware model projection (which intentionally omits old history).
  const branch = input.messages.some(
    (entry) => object(entry) && entry.type === "message" && object(entry.message)
  );
  const messages = branch
    ? input.messages.flatMap((entry) =>
        object(entry) && entry.type === "message" && object(entry.message) ? [entry.message] : []
      )
    : input.messages;
  try {
    const { compile, count, byId, mappings } = await readCodexImportProvenance({ ...input, messages });
    const callNames = new Map<string, string>();
    for (const record of byId.values()) {
      const source = record.raw as ObjectValue;
      if (String(record.kind).endsWith("_call") && typeof source.name === "string") {
        const callId =
          typeof source.call_id === "string" && source.call_id ? source.call_id : "missing-call-id";
        callNames.set(`${compile.sourceThreadId}/${record.id}/${callId}`, source.name);
      }
    }
    const missingCalls = new Map<number, { key: string; record: ObjectValue }>();
    const projectMessage = (entry: unknown, index: number): unknown[] => {
      if (index >= count || !object(entry)) return [entry];
      const rawText = carrierText(entry);
      const envelope = parseObject(rawText);
      const group = mappings.get(index);
      if (
        index === 0 &&
        !group &&
        entry.role === "user" &&
        envelope?.format === "codex-migration-boundary-v1" &&
        envelope.source_thread_id === compile.sourceThreadId &&
        envelope.source_snapshot_sha256 === compile.sourceSha256 &&
        typeof envelope.notice === "string" &&
        typeof envelope.restore_point === "string" &&
        typeof envelope.missing_context === "string"
      ) {
        return [
          display(
            entry,
            [envelope.notice, envelope.restore_point, envelope.missing_context].join("\n\n"),
            { kind: "notice", label: "历史导入说明" },
            rawText
          )
        ];
      }
      if (!group) {
        const call = missingCalls.get(index);
        if (
          call &&
          entry.role === "user" &&
          envelope?.format === "codex-missing-result-v1" &&
          envelope.call_instance_key === call.key &&
          envelope.execution_status === "unknown" &&
          envelope.source_call_id === ((call.record.raw as ObjectValue).call_id ?? null) &&
          typeof envelope.notice === "string"
        )
          return [
            display(
              entry,
              envelope.notice,
              {
                kind: "notice",
                label: "历史工具结果缺失",
                sourceRole: "tool_result",
                recordId: String(call.record.id)
              },
              rawText
            )
          ];
        return [entry];
      }
      // Genuine source user/assistant messages are never interpreted as carriers,
      // even when their entire body spoofs one of the historical JSON formats.
      if (
        group.some(
          ({ record, strategy }) =>
            strategy === "message" ||
            (record.kind === "message" &&
              ["user", "assistant"].includes(String((record.raw as ObjectValue).role)))
        )
      )
        return [entry];
      if (group.length === 1 && group[0].strategy === "T") {
        const record = group[0].record;
        const role = sourceRole(record);
        const envelope = validatedCodexCarrier(entry, record, compile.compilerVersion);
        if (!envelope || !object(envelope.source)) return [entry];
        if (
          String(record.kind).endsWith("_call") &&
          typeof envelope.call_instance_key === "string" &&
          envelope.association === "call-instance-only-result-unknown"
        )
          missingCalls.set(index + 1, { key: envelope.call_instance_key, record });
        const description = describe(record, envelope.source);
        if (description.kind === "tool-result" && typeof envelope.call_instance_key === "string") {
          description.toolName = callNames.get(envelope.call_instance_key);
        }
        return [
          display(
            entry,
            description.content,
            { ...description, sourceRole: role, recordId: String(record.id) },
            rawText
          )
        ];
      }
      // Native batches can map multiple source calls to one assistant message.
      // Split display artifacts in source order; keep native tool results visible.
      if (group.every(({ strategy }) => strategy === "N")) {
        const calls = Array.isArray(entry.content)
          ? entry.content.filter((block) => object(block) && block.type === "toolCall")
          : [];
        if (
          entry.role === "assistant" &&
          calls.length === group.length &&
          group.every(({ record }) => record.kind === "function_call")
        ) {
          return group.map(({ record }) => {
            const description = describe(record, record.raw as ObjectValue);
            return display(
              entry,
              description.content,
              { ...description, sourceRole: "assistant", recordId: String(record.id) },
              JSON.stringify(entry)
            );
          });
        }
        if (
          entry.role === "toolResult" &&
          group.length === 1 &&
          String(group[0].record.kind).endsWith("_output")
        ) {
          const record = group[0].record;
          const description = describe(record, record.raw as ObjectValue);
          const callMapping = Array.isArray(compile.callMappings)
            ? compile.callMappings.find(
                (mapping) => object(mapping) && mapping.targetCallId === entry.toolCallId
              )
            : undefined;
          const toolName =
            object(callMapping) && typeof callMapping.originalName === "string"
              ? callMapping.originalName
              : entry.toolName;
          return [
            display(
              entry,
              description.content,
              {
                ...description,
                sourceRole: "tool_result",
                recordId: String(record.id),
                ...(typeof toolName === "string" ? { toolName } : {})
              },
              JSON.stringify(entry)
            )
          ];
        }
      }
      return [entry];
    };
    if (!branch) return messages.flatMap(projectMessage);
    let messageIndex = 0;
    return input.messages.flatMap((entry) => {
      if (!object(entry) || entry.type !== "message" || !object(entry.message)) return [entry];
      // Keep entry identity/timestamps and every native checkpoint intact. Only
      // the nested display message changes; split native call batches in place.
      const projected = projectMessage(entry.message, messageIndex++);
      return projected.map((message, part) => ({
        ...entry,
        // One native batch expands to several display records. Distinct stable
        // UI identities prevent the history merge from dropping sibling calls.
        ...(projected.length > 1 && typeof entry.id === "string" ? { id: `${entry.id}:codex:${part}` } : {}),
        message
      }));
    });
  } catch {
    return input.messages;
  }
}
