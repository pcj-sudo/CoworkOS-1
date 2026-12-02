import { constants } from "node:fs";
import { readUpgradedImportManifest } from "./upgrade-imported-session.js";
import { projectCodexToolOutput } from "./codex-tool-output.js";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import {
  importHash,
  readPrivateJsonArray,
  stableImportArrayHash,
  stableImportJson
} from "../../storage/session-import-store.js";
import { MAX_CODEX_DERIVED_BYTES } from "./codex-import-limits.js";

export type ObjectValue = Record<string, unknown>;
const object = (value: unknown): value is ObjectValue =>
  !!value && typeof value === "object" && !Array.isArray(value);
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_MESSAGES = 200_000;

/** Only server-owned regular files are accepted; never follow archive symlinks. */
async function readArchiveJson(path: string, limit: number): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error("Invalid import archive");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("Import archive changed");
    return JSON.parse(bytes.subarray(0, offset).toString("utf8"));
  } finally {
    await file.close();
  }
}

export async function readCodexImportProvenance(input: {
  workspaceRoot: string;
  taskId: string;
  messages: unknown[];
}) {
  const { workspaceRoot, taskId, messages } = input;
  if (!taskId || taskId === "." || taskId === ".." || /[/\\\0]/.test(taskId))
    throw new Error("Invalid imported context provenance");
  let directory = join(workspaceRoot, taskId);
  for (const component of ["", "imports", "codex"]) {
    if (component) directory = join(directory, component);
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid imported context provenance");
  }
  const manifest =
    (await readUpgradedImportManifest(input)) ??
    (await readArchiveJson(join(directory, "manifest.json"), 32 * 1024 * 1024));
  if (
    !object(manifest) ||
    manifest.version !== 1 ||
    !object(manifest.coldSession) ||
    !object(manifest.compile)
  )
    throw new Error("Invalid imported context provenance");
  const cold = manifest.coldSession;
  const compile = manifest.compile;
  const count = cold.messageCount;
  if (
    !["codex-pi-nt-v1", "codex-pi-nt-v2"].includes(String(compile.compilerVersion)) ||
    !Number.isSafeInteger(count) ||
    typeof count !== "number" ||
    count <= 0 ||
    count > MAX_MESSAGES ||
    count > messages.length ||
    typeof cold.messagesSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(cold.messagesSha256)
  )
    throw new Error("Invalid imported context provenance");
  const recordsPath = join(directory, "records.json");
  const streamed = manifest.recordsFormat === "json-array-lines-v1";
  if (streamed) {
    if (stableImportArrayHash(messages.slice(0, count)) !== cold.messagesSha256)
      throw new Error("Invalid imported context provenance");
  } else {
    const prefix = stableImportJson(messages.slice(0, count));
    if (Buffer.byteLength(prefix) > MAX_ARCHIVE_BYTES || importHash(prefix) !== cold.messagesSha256)
      throw new Error("Invalid imported context provenance");
  }
  const records = streamed
    ? readPrivateJsonArray(recordsPath, MAX_CODEX_DERIVED_BYTES)
    : await readArchiveJson(recordsPath, MAX_ARCHIVE_BYTES);
  if ((!streamed && !Array.isArray(records)) || !Array.isArray(compile.recordMappings))
    throw new Error("Invalid imported context provenance");
  const byId = new Map<string, ObjectValue>();
  for await (const record of records as AsyncIterable<unknown> | unknown[]) {
    if (
      !object(record) ||
      typeof record.id !== "string" ||
      typeof record.kind !== "string" ||
      !object(record.raw) ||
      byId.size >= MAX_MESSAGES ||
      byId.has(record.id)
    )
      throw new Error("Invalid imported context provenance");
    byId.set(record.id, record);
  }
  const mappings = new Map<number, Array<{ record: ObjectValue; strategy: string }>>();
  const mappedIds = new Set<string>();
  for (const mapping of compile.recordMappings) {
    if (
      !object(mapping) ||
      typeof mapping.recordId !== "string" ||
      typeof mapping.messageIndex !== "number" ||
      !Number.isSafeInteger(mapping.messageIndex) ||
      mapping.messageIndex < 1 ||
      mapping.messageIndex >= count ||
      !["T", "N", "message"].includes(String(mapping.strategy)) ||
      mappedIds.has(mapping.recordId)
    )
      throw new Error("Invalid imported context provenance");
    const record = byId.get(mapping.recordId);
    if (!record) throw new Error("Invalid imported context provenance");
    mappedIds.add(mapping.recordId);
    const group = mappings.get(mapping.messageIndex) ?? [];
    group.push({ record, strategy: String(mapping.strategy) });
    mappings.set(mapping.messageIndex, group);
  }
  return { cold, compile, count, byId, mappings };
}

/** Canonical archive binding, not a JSON-looking user message, authorizes carrier interpretation. */
export function validatedCodexCarrier(
  message: ObjectValue,
  record: ObjectValue,
  version: unknown
): ObjectValue | undefined {
  const blocks = Array.isArray(message.content) ? message.content : undefined;
  const first = blocks?.[0];
  const text =
    typeof message.content === "string"
      ? message.content
      : object(first) && first.type === "text" && typeof first.text === "string"
        ? first.text
        : undefined;
  if (text === undefined) return;
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return;
  }
  if (!object(envelope) || !object(record.raw)) return;
  const kind = String(record.kind);
  const role =
    kind === "message"
      ? String(record.raw.role)
      : kind.endsWith("_output")
        ? "tool_result"
        : kind.endsWith("_call") || kind === "reasoning" || kind === "agent_message"
          ? "assistant"
          : "source_environment";
  const source = { ...record.raw };
  if (kind === "reasoning")
    for (const key of ["encrypted_content", "signature", "thinkingSignature"]) delete source[key];
  const expectedTail: unknown[] = [];
  if (version === "codex-pi-nt-v2" && kind.endsWith("_output")) {
    const projection = projectCodexToolOutput(source.output);
    source.output = projection.output;
    if (projection.unavailable.length)
      expectedTail.push({
        type: "text",
        text: JSON.stringify({
          format: "codex-unavailable-tool-images-v1",
          record_id: record.id,
          output_block_indexes: projection.unavailable,
          model_visibility: "image bytes unavailable or invalid; complete source blocks retained"
        })
      });
    expectedTail.push(...projection.images);
  }
  if (
    envelope.format !== "codex-historical-record-v1" ||
    envelope.record_id !== record.id ||
    envelope.source_kind !== record.kind ||
    envelope.source_role !== role ||
    message.role !== (role === "assistant" ? "assistant" : "user") ||
    stableImportJson(envelope.source) !== stableImportJson(source) ||
    stableImportJson(blocks?.slice(1) ?? []) !== stableImportJson(expectedTail)
  )
    return;
  return envelope;
}
