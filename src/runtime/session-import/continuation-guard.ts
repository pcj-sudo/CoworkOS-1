import { lazyStream, type ProviderStreams } from "@earendil-works/pi-ai";

import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** Match Pi's context estimate, including current system sections and tool schemas.
 * A recognized overflow enters the SDK's single native compact-and-continue path.
 * This is an estimate, not a claim about provider tokenizer usage. */
export function assertImportedContextBudget(context: unknown, contextWindow: number, reserve: number): void {
  const input = context as { messages?: AgentMessage[]; systemPrompt?: string; tools?: unknown[] };
  const tokens =
    (input.messages ?? []).reduce((sum, message) => sum + estimateTokens(message), 0) +
    Math.ceil(
      ((input.systemPrompt?.length ?? 0) + (input.tools ? JSON.stringify(input.tools).length : 0)) / 4
    );
  const limit = contextWindow - Math.max(16_384, reserve);
  if (!Number.isFinite(limit) || limit <= 0 || tokens > limit) {
    throw new Error(
      `Imported context estimate exceeds the context window (${tokens} estimated input tokens; ${Math.max(0, limit)} available). Native compaction is required; no source history was truncated.`
    );
  }
}

export function assertImportedModelVisibility(context: unknown, input: readonly string[]): void {
  const messages = context && typeof context === "object" && "messages" in context ? context.messages : [];
  const image =
    Array.isArray(messages) &&
    messages.some(
      (message) =>
        Array.isArray(message?.content) &&
        message.content.some((block: { type?: string }) => block?.type === "image")
    );
  if (image && !input.includes("image"))
    throw new Error(
      "Imported history contains image bytes, but the current model does not support images. Continuation was blocked before serialization; choose an image-capable model. No image was silently omitted."
    );
}

/** First and later imported requests must account for the actual current system and tools. */
export function guardImportedContext(streams: ProviderStreams, imported: boolean): ProviderStreams {
  if (!imported) return streams;
  const wrap =
    (method: "stream" | "streamSimple"): ProviderStreams["streamSimple"] =>
    (model, context, options) =>
      lazyStream(model, async () => {
        assertImportedModelVisibility(context, model.input);
        assertImportedContextBudget(context, model.contextWindow, options?.maxTokens ?? model.maxTokens);
        return streams[method](model, context, options);
      });
  return { ...streams, stream: wrap("stream"), streamSimple: wrap("streamSimple") };
}
