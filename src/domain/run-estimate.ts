/** Whole-run timing belongs to one human query, never to an individual model request. */
export type RunEstimateOutcome = "completed" | "failed" | "cancelled" | "interrupted";
export interface TaskRunEstimate {
  queryId: string;
  runId: string;
  startedAt: number;
  route: string;
  state: "estimating" | "ready" | "unavailable" | "superseded";
  rawSeconds?: number;
  correctedSeconds?: number;
  calibrationSamples?: number;
  /** Final Pi lifecycle settlement, excluding auxiliary shutdown-drain latency. */
  settledAt?: number;
  endedAt?: number;
  outcome?: RunEstimateOutcome;
}
export interface TaskEstimateHistory {
  version: 1;
  queries: TaskRunEstimate[];
}

export const RUN_ESTIMATE_INSTRUCTION =
  "Predict the total wall-clock seconds from the latest user request until the entire current agent run finishes, including all likely model calls, reasoning, tool calls, background jobs, retries, and verification. Consider existing context length and expected API response speed. Do not execute the task or call tools. Output only one positive number of seconds, without units or explanation.";

/** Reject prose, truncation substitutes, units and non-positive/non-finite numbers. */
export function parseRunSeconds(text: string): number {
  const value = text.trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value)) throw new Error("Invalid run duration response");
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("Invalid run duration response");
  return seconds;
}

/** Initial raw predictions, not previously corrected values, calibrate subsequent runs. */
export function calibrateRunSeconds(
  raw: number,
  observations: readonly TaskRunEstimate[]
): {
  correctedSeconds: number;
  calibrationSamples: number;
} {
  const logs = observations.flatMap((sample) =>
    sample.state !== "superseded" &&
    sample.outcome === "completed" &&
    sample.rawSeconds !== undefined &&
    sample.endedAt !== undefined &&
    sample.endedAt > sample.startedAt
      ? [Math.log(sample.rawSeconds) - Math.log((sample.endedAt - sample.startedAt) / 1000)]
      : []
  );
  const correctedSeconds = logs.length
    ? Math.exp(Math.log(raw) - logs.reduce((a, b) => a + b, 0) / logs.length)
    : raw;
  if (!Number.isFinite(correctedSeconds) || correctedSeconds <= 0)
    throw new Error("Invalid calibrated duration");
  return { correctedSeconds, calibrationSamples: logs.length };
}

/** UI clocks derive remaining time without rewriting durable observations every second. */
export function runEstimateRemaining(
  estimate: TaskRunEstimate | undefined,
  now = Date.now()
): number | undefined {
  if (estimate?.state !== "ready" || estimate.outcome || estimate.correctedSeconds === undefined)
    return undefined;
  return Math.max(0, Math.ceil(estimate.correctedSeconds - Math.max(0, now - estimate.startedAt) / 1000));
}
