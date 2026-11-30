import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readConstructedTaskContext } from "../../dist/src/runtime/task-context-construction.js";

const CUSTOM_TYPE = "cowork-prepared-context";

/** Persists the selected-source context once, and retains it after compaction. */
export function createPreparedTaskContext(taskRoot: string) {
  let prepared: Awaited<ReturnType<typeof readConstructedTaskContext>>;
  const content = () =>
    prepared ? `用户选择的任务背景（保留其中的假设、证据及排除范围）：\n\n${prepared.text}` : "";
  return {
    async initialize(pi: ExtensionAPI, ctx: ExtensionContext) {
      prepared = await readConstructedTaskContext(taskRoot);
      if (!prepared) return;
      const exists = ctx.sessionManager
        .getBranch()
        .some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === CUSTOM_TYPE &&
            (entry.details as { contextId?: string } | undefined)?.contextId === prepared!.contextId
        );
      if (!exists)
        pi.sendMessage(
          {
            customType: CUSTOM_TYPE,
            content: content(),
            display: false,
            details: { contextId: prepared.contextId }
          },
          { triggerTurn: false }
        );
    },
    project(messages: AgentMessage[]): AgentMessage[] {
      if (!prepared) return messages;
      const kept = messages.filter(
        (message) => !(message.role === "custom" && message.customType === CUSTOM_TYPE)
      );
      const first = kept.findIndex((message) => message.role !== "system");
      const at = first < 0 ? kept.length : first;
      return [
        ...kept.slice(0, at),
        {
          role: "custom",
          customType: CUSTOM_TYPE,
          content: content(),
          display: false,
          details: { contextId: prepared.contextId },
          timestamp: 0
        },
        ...kept.slice(at)
      ];
    }
  };
}
