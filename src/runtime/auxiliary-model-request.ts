import { type ProviderStreams } from "@earendil-works/pi-ai";

type Model = Parameters<ProviderStreams["streamSimple"]>[0];
type Context = Parameters<ProviderStreams["streamSimple"]>[1];
type Options = Parameters<ProviderStreams["streamSimple"]>[2];
export interface AuxiliaryModelOutcome {
  status: "succeeded" | "failed" | "cancelled";
  attempts: number;
  elapsedMs: number;
  reason?: "provider_error" | "timeout" | "invalid_response" | "cancelled";
  httpStatus?: number;
  result?: "unchanged" | "suggested" | "predicted";
}
export interface AuxiliaryModelPolicy {
  maxRetries?: number;
  attemptTimeoutMs?: number;
  timeoutMs?: number;
}
class AuxiliaryFailure extends Error {
  constructor(readonly reason: NonNullable<AuxiliaryModelOutcome["reason"]>) {
    super(`Auxiliary model request: ${reason}`);
  }
}

/** Match DSH task-insights: two immediate retries, fresh 60s attempt deadlines,
 * and output validation inside the retry loop. Only final safe metadata leaves
 * this runner. The caller owns generation cancellation and immutable context.
 */
export async function runAuxiliaryModelRequest<T>(input: {
  streams: ProviderStreams;
  model: Model;
  context: Context;
  options: Options;
  signal: AbortSignal;
  parse(text: string): T;
  policy?: AuxiliaryModelPolicy;
  onOutcome?: (outcome: AuxiliaryModelOutcome) => void;
}): Promise<T> {
  const maxRetries = input.policy?.maxRetries ?? 2;
  const attemptTimeoutMs = input.policy?.attemptTimeoutMs ?? 60_000;
  const timeoutMs = input.policy?.timeoutMs ?? 180_000;
  if (
    !Number.isSafeInteger(maxRetries) ||
    maxRetries < 0 ||
    maxRetries > 10 ||
    !Number.isSafeInteger(attemptTimeoutMs) ||
    attemptTimeoutMs <= 0 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0
  )
    throw new Error("Invalid auxiliary request retry policy");
  const startedAt = Date.now();
  let attempts = 0;
  let outcome: AuxiliaryModelOutcome | undefined;
  let lastError: AuxiliaryFailure = new AuxiliaryFailure("provider_error");
  try {
    for (let index = 0; index <= maxRetries; index++) {
      input.signal.throwIfAborted();
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) throw new AuxiliaryFailure("timeout");
      attempts++;
      const controller = new AbortController();
      const abort = () => controller.abort(input.signal.reason);
      input.signal.addEventListener("abort", abort, { once: true });
      if (input.signal.aborted) abort();
      let timedOut = false;
      const timer = setTimeout(
        () => {
          timedOut = true;
          controller.abort(new AuxiliaryFailure("timeout"));
        },
        Math.min(attemptTimeoutMs, remaining)
      );
      // The explicit abort race also contains providers which ignore the signal.
      let rejectAbort: ((reason: unknown) => void) | undefined;
      const aborted = new Promise<never>((_resolve, reject) => {
        rejectAbort = reject;
      });
      const rejectOnAbort = () => rejectAbort?.(controller.signal.reason);
      controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
      try {
        if (controller.signal.aborted) rejectOnAbort();
        const operation = (async () => {
          const stream = input.streams.streamSimple(input.model, structuredClone(input.context), {
            ...input.options,
            signal: controller.signal,
            maxRetries: 0
          });
          let text: string | undefined;
          for await (const event of stream) {
            controller.signal.throwIfAborted();
            if (event.type === "error") throw new AuxiliaryFailure("provider_error");
            if (event.type === "done") {
              if (
                event.message.stopReason !== "stop" ||
                event.message.content.some((b) => b.type === "toolCall")
              )
                throw new AuxiliaryFailure("invalid_response");
              text = event.message.content
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join("");
            }
          }
          controller.signal.throwIfAborted();
          if (text === undefined || !text.trim()) throw new AuxiliaryFailure("invalid_response");
          try {
            return input.parse(text);
          } catch {
            throw new AuxiliaryFailure("invalid_response");
          }
        })();
        const result = await Promise.race([operation, aborted]);
        input.signal.throwIfAborted();
        outcome = { status: "succeeded", attempts, elapsedMs: Date.now() - startedAt };
        return result;
      } catch (error) {
        if (input.signal.aborted) throw input.signal.reason;
        lastError = timedOut
          ? new AuxiliaryFailure("timeout")
          : error instanceof AuxiliaryFailure
            ? error
            : new AuxiliaryFailure("provider_error");
        if (index === maxRetries || Date.now() - startedAt >= timeoutMs) throw lastError;
      } finally {
        clearTimeout(timer);
        input.signal.removeEventListener("abort", abort);
        controller.signal.removeEventListener("abort", rejectOnAbort);
        controller.abort();
      }
    }
    throw lastError;
  } catch (error) {
    outcome = {
      status: input.signal.aborted ? "cancelled" : "failed",
      attempts,
      elapsedMs: Date.now() - startedAt,
      reason: input.signal.aborted
        ? "cancelled"
        : error instanceof AuxiliaryFailure
          ? error.reason
          : "provider_error"
    };
    throw error;
  } finally {
    if (outcome) {
      try {
        input.onOutcome?.(outcome);
      } catch {
        /* A diagnostic consumer must not change model request settlement. */
      }
    }
  }
}
