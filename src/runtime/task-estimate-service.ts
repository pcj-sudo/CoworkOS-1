import { type ProviderStreams } from "@earendil-works/pi-ai";
import {
  RUN_ESTIMATE_INSTRUCTION,
  parseRunSeconds,
  type RunEstimateOutcome
} from "../domain/run-estimate.js";
import { isNativeSummaryContext } from "./compaction-summary-policy.js";
import { createHttpTransport } from "./http-transport.js";
import { runAuxiliaryModelRequest, type AuxiliaryModelOutcome } from "./auxiliary-model-request.js";
import { TaskEstimateStore } from "./task-estimate-store.js";

export interface TaskEstimateServiceOptions {
  timeoutMs?: number;
  maxTokens?: number;
  attemptTimeoutMs?: number;
  maxRetries?: number;
  onOutcome?: (outcome: AuxiliaryModelOutcome) => void;
  onError?: (error: unknown) => void;
}

/** Separate bounded model call; wrapping does not await it or alter the foreground stream. */
export function createTaskEstimateService(
  store: TaskEstimateStore,
  taskId: string,
  runId: string,
  settings: TaskEstimateServiceOptions = {}
) {
  const timeoutMs = settings.timeoutMs ?? 180_000;
  const maxTokens = settings.maxTokens ?? 128;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens <= 0
  )
    throw new Error("Invalid run estimate limits");
  const transport = createHttpTransport();
  const seen = new Set<string>();
  const calls = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  let pending: { queryId: string; startedAt: number } | undefined;
  let currentQueryId: string | undefined;
  let generation = 0;
  let closed = false;
  let writes = Promise.resolve();
  const report = (error: unknown) => {
    // Diagnostics cannot become an unhandled rejection or fail the foreground run.
    try {
      settings.onError?.(error);
    } catch {
      /* diagnostic consumer owns its failure */
    }
  };

  function arm(queryId: string, startedAt = Date.now()): void {
    if (closed || seen.has(queryId)) return;
    if (!queryId || !Number.isFinite(startedAt) || startedAt < 0) throw new Error("Invalid estimate query");
    seen.add(queryId);
    currentQueryId = queryId;
    generation++;
    for (const controller of controllers) controller.abort();
    pending = { queryId, startedAt };
  }

  function wrap(streams: ProviderStreams): ProviderStreams {
    const wrapMethod =
      (method: "stream" | "streamSimple"): ProviderStreams["streamSimple"] =>
      (model, context, options) => {
        if (pending && !closed && !isNativeSummaryContext(context)) {
          const input = pending;
          pending = undefined;
          const ownGeneration = generation;
          const prefix = structuredClone(context);
          const controller = new AbortController();
          controllers.add(controller);
          const parentSignal = options?.signal;
          const abortFromParent = () => controller.abort();
          if (parentSignal?.aborted) controller.abort();
          else parentSignal?.addEventListener("abort", abortFromParent, { once: true });
          const begin = writes.then(() =>
            store.begin(taskId, {
              ...input,
              runId,
              route: JSON.stringify([model.provider, model.id])
            })
          );
          writes = begin.then(() => {}, report);
          const call = (async () => {
            if (!(await begin) || closed || ownGeneration !== generation) return;
            if (controller.signal.aborted) {
              await store.unavailable(taskId, runId, input.queryId);
              return;
            }
            const seconds = await runAuxiliaryModelRequest({
              streams,
              model,
              context: {
                ...prefix,
                messages: [
                  ...prefix.messages,
                  {
                    role: "user",
                    content: [{ type: "text", text: RUN_ESTIMATE_INSTRUCTION }],
                    timestamp: Date.now()
                  }
                ]
              },
              options: {
                apiKey: options?.apiKey,
                sessionId: options?.sessionId,
                headers: options?.headers,
                reasoning: model.reasoning ? "minimal" : undefined,
                maxTokens,
                fetch: transport.fetch
              },
              signal: controller.signal,
              parse: parseRunSeconds,
              policy: {
                timeoutMs,
                attemptTimeoutMs: settings.attemptTimeoutMs ?? 60_000,
                maxRetries: settings.maxRetries
              },
              onOutcome: (outcome) =>
                settings.onOutcome?.({
                  ...outcome,
                  ...(outcome.status === "succeeded" ? { result: "predicted" } : {})
                })
            });
            if (closed || ownGeneration !== generation) return;
            if (controller.signal.aborted) {
              await store.unavailable(taskId, runId, input.queryId);
              return;
            }
            await store.predicted(taskId, runId, input.queryId, seconds);
          })()
            .catch(async (error) => {
              report(error);
              await store.unavailable(taskId, runId, input.queryId).catch(report);
            })
            .finally(() => {
              parentSignal?.removeEventListener("abort", abortFromParent);
              controllers.delete(controller);
              calls.delete(call);
            });
          calls.add(call);
        }
        return streams[method](model, context, options);
      };
    return { ...streams, stream: wrapMethod("stream"), streamSimple: wrapMethod("streamSimple") };
  }

  return {
    arm,
    wrap,
    /** Record complete foreground lifecycle settlement before bounded auxiliary shutdown drains. */
    async settled(settledAt = Date.now()): Promise<void> {
      const queryId = currentQueryId;
      if (!queryId) return;
      await writes;
      await store.settled(taskId, runId, queryId, settledAt);
    },
    /** Hosts may settle explicitly; Dashboard can also use store.finishRun after subprocess exit. */
    async finish(outcome: RunEstimateOutcome, endedAt = Date.now()): Promise<void> {
      await writes;
      await store.finishRun(taskId, runId, outcome, endedAt);
      if (outcome !== "completed") for (const controller of controllers) controller.abort();
    },
    /** Closing never fabricates successful completion or a calibration observation. */
    async close({ drain = false }: { drain?: boolean } = {}): Promise<void> {
      if (drain) await Promise.allSettled([...calls]);
      closed = true;
      generation++;
      pending = undefined;
      for (const controller of controllers) controller.abort();
      await Promise.allSettled([...calls]);
      await transport.close();
    }
  };
}
