import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import { importHash, stableImportJson } from "../../storage/session-import-store.js";
import { readMainSessionSelection, validateMainSessionPath } from "../main-session-selection.js";
import type { CompactionSource } from "./explicit-compaction.js";
import {
  readCodexImportProvenance,
  validatedCodexCarrier,
  type ObjectValue
} from "./codex-import-provenance.js";
import { projectCodexToolOutput } from "./codex-tool-output.js";

const object = (value: unknown): value is ObjectValue =>
  !!value && typeof value === "object" && !Array.isArray(value);
/** Structural input keeps the runtime independent of the Dashboard that supplies it. */
export interface CompactionSourceLocation {
  workspaceRoot: string;
  projectId: string;
  task: { taskId: string };
}

/** Capture the selected native branch, including new user turns; never rewrite source files. */
export async function readCompactionSource(location: CompactionSourceLocation): Promise<CompactionSource> {
  const { workspaceRoot, projectId, task } = location;
  const selected = await readMainSessionSelection(workspaceRoot, task.taskId);
  if (!selected) throw new Error("导入会话缺少已选中的原生历史，无法构造压缩副本");
  await validateMainSessionPath(workspaceRoot, task.taskId, selected.sessionFile);
  const serialized = await readFile(selected.sessionFile, "utf8");
  if (!serialized.endsWith("\n")) throw new Error("原生会话记录不完整，拒绝压缩");
  for (const line of serialized.trimEnd().split("\n")) JSON.parse(line);
  const messages = SessionManager.open(selected.sessionFile).buildSessionContext().messages;
  if (serialized !== (await readFile(selected.sessionFile, "utf8")))
    throw new Error("读取时来源会话已变化，请重试");
  const provenance = await readCodexImportProvenance({ workspaceRoot, taskId: task.taskId, messages });
  const images: NonNullable<CompactionSource["images"]> = [];
  let content = "";
  const append = (text: string) => {
    content += text;
  };
  const attach = (image: ImageContent, label: string) => {
    const projection = projectCodexToolOutput([
      { type: "input_image", image_url: `data:${image.mimeType};base64,${image.data}` }
    ]);
    if (projection.images.length !== 1 || projection.unavailable.length)
      throw new Error("源会话图像无效，无法无损读取压缩来源");
    const index = images.length;
    images.push({ offset: content.length, image: projection.images[0] });
    append(
      `\n[image ${index}; ${label}; mime=${image.mimeType}; sha256=${importHash(Buffer.from(image.data, "base64"))}]\n`
    );
  };
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const group = provenance.mappings.get(index);
    const binding = index < provenance.count && group?.length === 1 ? group[0] : undefined;
    const recordId = binding ? String(binding.record.id) : `native-message:${index}`;
    append(`\n[message ${index}; role=${message.role}; source=${recordId}]\n`);
    append(
      JSON.stringify({
        native_metadata: Object.fromEntries(Object.entries(message).filter(([key]) => key !== "content"))
      }) + "\n"
    );
    if (
      binding?.strategy === "T" &&
      !(
        binding.record.kind === "message" &&
        ["user", "assistant"].includes(String((binding.record.raw as ObjectValue).role))
      )
    ) {
      const carrier = validatedCodexCarrier(
        { ...message },
        binding.record,
        provenance.compile.compilerVersion
      );
      if (!carrier || !object(carrier.source)) throw new Error("导入历史载体与来源档案不一致，拒绝压缩");
      if (String(binding.record.kind).endsWith("_output")) {
        const raw = binding.record.raw as ObjectValue;
        const projection = projectCodexToolOutput(raw.output);
        if (projection.unavailable.length)
          throw new Error("来源工具结果含缺失或无效图像，拒绝静默丢弃后压缩");
        append(JSON.stringify({ ...carrier, source: { ...carrier.source, output: projection.output } }));
        for (const image of projection.images) attach(image, `record=${recordId}`);
        continue;
      }
    }
    if (binding?.strategy === "N" && String(binding.record.kind).endsWith("_output")) {
      const raw = binding.record.raw as ObjectValue;
      const projection = projectCodexToolOutput(raw.output);
      if (projection.unavailable.length) throw new Error("来源工具结果含缺失或无效图像，拒绝静默丢弃后压缩");
      const expected =
        typeof projection.output === "string" ? projection.output : JSON.stringify(projection.output);
      const blocks = "content" in message && Array.isArray(message.content) ? message.content : [];
      const first = blocks[0];
      if (
        message.role !== "toolResult" ||
        first?.type !== "text" ||
        (first.text !== expected &&
          first.text !== `[Historical result; source execution status unknown]\n${expected}`) ||
        stableImportJson(blocks.slice(1)) !== stableImportJson(projection.images)
      )
        throw new Error("原生工具结果与来源图像引用不一致，拒绝压缩");
    }
    if (!("content" in message)) {
      append(JSON.stringify(message));
      continue;
    }
    if (typeof message.content === "string") append(message.content);
    else
      for (const block of message.content) {
        if (block.type === "image") attach(block, `record=${recordId}`);
        else append((block.type === "text" ? block.text : JSON.stringify(block)) + "\n");
      }
  }
  return {
    taskId: task.taskId,
    projectId,
    revision: importHash(stableImportJson(messages)),
    content,
    ...(images.length ? { images } : {})
  };
}
