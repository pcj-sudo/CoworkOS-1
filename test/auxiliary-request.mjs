import { RUN_ESTIMATE_INSTRUCTION } from "../dist/src/domain/run-estimate.js";

/** Classify only the appended instruction, never task text within the shared history. */
export function auxiliaryRequestPurpose(body) {
  const last = (body.messages ?? body.input)?.at(-1);
  if (last?.role !== "user") return undefined;
  const instruction =
    typeof last.content === "string"
      ? last.content
      : Array.isArray(last.content)
        ? last.content
            .filter((part) => part.type === "text" || part.type === "input_text")
            .map((part) => part.text)
            .join("")
        : "";
  if (instruction.startsWith("为本会话判断当前任务标题。")) return "title";
  if (instruction === RUN_ESTIMATE_INSTRUCTION) return "estimate";
  return undefined;
}

/** Deterministic short responses keep sidecars out of the scripted main tool sequence. */
export function auxiliaryRequestReply(body) {
  const purpose = auxiliaryRequestPurpose(body);
  return purpose ? { text: purpose === "title" ? "NA" : "60" } : undefined;
}
