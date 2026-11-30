import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { withFileLock } from "../storage/file-lock.js";
import {
  calibrateRunSeconds,
  type RunEstimateOutcome,
  type TaskEstimateHistory,
  type TaskRunEstimate
} from "../domain/run-estimate.js";

function validateHistory(value: unknown): asserts value is TaskEstimateHistory {
  if (
    !value ||
    typeof value !== "object" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("queries" in value) ||
    !Array.isArray(value.queries)
  )
    throw new Error("Invalid run estimate history");
  const identities = new Set<string>();
  for (const item of value.queries) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.queryId !== "string" ||
      !item.queryId ||
      typeof item.runId !== "string" ||
      !item.runId ||
      typeof item.route !== "string" ||
      !Number.isFinite(item.startedAt) ||
      item.startedAt < 0 ||
      !["estimating", "ready", "unavailable", "superseded"].includes(item.state) ||
      (item.outcome !== undefined &&
        !["completed", "failed", "cancelled", "interrupted"].includes(item.outcome)) ||
      (item.settledAt !== undefined &&
        (!Number.isFinite(item.settledAt) || item.settledAt < item.startedAt)) ||
      (item.endedAt !== undefined && (!Number.isFinite(item.endedAt) || item.endedAt < item.startedAt)) ||
      (item.outcome === undefined) !== (item.endedAt === undefined) ||
      [item.rawSeconds, item.correctedSeconds].some(
        (n) => n !== undefined && (!Number.isFinite(n) || n <= 0)
      ) ||
      (item.calibrationSamples !== undefined &&
        (!Number.isSafeInteger(item.calibrationSamples) || item.calibrationSamples < 0)) ||
      (item.state === "ready" &&
        (item.rawSeconds === undefined ||
          item.correctedSeconds === undefined ||
          item.calibrationSamples === undefined))
    )
      throw new Error("Invalid run estimate observation");
    const key = JSON.stringify([item.runId, item.queryId]);
    if (identities.has(key)) throw new Error("Duplicate run estimate observation");
    identities.add(key);
  }
}

/** Task-local timing history uses the same atomic-file/owner-lock protocol as Task metadata. */
export class TaskEstimateStore {
  constructor(private readonly workspaceRoot: string) {}

  private file(taskId: string): string {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(taskId)) throw new Error("Invalid task identity");
    return join(this.workspaceRoot, taskId, "run-estimates.json");
  }

  async read(taskId: string): Promise<TaskEstimateHistory> {
    let text: string;
    try {
      text = await readFile(this.file(taskId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, queries: [] };
      throw error;
    }
    const value: unknown = JSON.parse(text);
    validateHistory(value);
    return value;
  }

  async current(taskId: string, runId?: string): Promise<TaskRunEstimate | undefined> {
    return (await this.read(taskId)).queries
      .reverse()
      .find((item) => runId === undefined || item.runId === runId);
  }

  private async mutate(taskId: string, update: (history: TaskEstimateHistory) => void): Promise<void> {
    const file = this.file(taskId);
    await mkdir(join(this.workspaceRoot, taskId), { recursive: true });
    await withFileLock(
      file,
      async () => {
        const history = await this.read(taskId);
        update(history);
        validateHistory(history);
        const temporary = `${file}.tmp-${randomUUID()}`;
        await writeFile(temporary, `${JSON.stringify(history)}\n`, "utf8");
        await rename(temporary, file);
      },
      { recoverDeadOwner: true }
    );
  }

  async begin(
    taskId: string,
    input: Pick<TaskRunEstimate, "queryId" | "runId" | "route" | "startedAt">
  ): Promise<boolean> {
    let admitted = false;
    await this.mutate(taskId, (history) => {
      if (history.queries.some((item) => item.queryId === input.queryId && item.runId === input.runId))
        return;
      for (const previous of history.queries) {
        if (!previous.outcome && previous.state !== "superseded") previous.state = "superseded";
      }
      history.queries.push({ ...input, state: "estimating" });
      admitted = true;
    });
    return admitted;
  }

  async predicted(taskId: string, runId: string, queryId: string, rawSeconds: number): Promise<void> {
    await this.mutate(taskId, (history) => {
      const item = history.queries.find((item) => item.runId === runId && item.queryId === queryId);
      if (!item || item.state !== "estimating" || (item.outcome && item.outcome !== "completed")) return;
      const calibration = calibrateRunSeconds(
        rawSeconds,
        history.queries.filter((other) => other !== item && other.route === item.route)
      );
      Object.assign(item, { state: "ready", rawSeconds, ...calibration });
    });
  }

  async unavailable(taskId: string, runId: string, queryId: string): Promise<void> {
    await this.mutate(taskId, (history) => {
      const item = history.queries.find((item) => item.runId === runId && item.queryId === queryId);
      if (item?.state === "estimating") item.state = "unavailable";
    });
  }

  /** Pi lifecycle timestamps are evidence only; Dashboard still owns success admission. */
  async settled(taskId: string, runId: string, queryId: string, settledAt: number): Promise<void> {
    await this.mutate(taskId, (history) => {
      const item = history.queries.find((item) => item.runId === runId && item.queryId === queryId);
      if (item && !item.outcome && item.state !== "superseded")
        item.settledAt = Math.max(item.startedAt, settledAt);
    });
  }

  /** Call only after the authoritative run completion gate, not on a model stream's stop. */
  async finishRun(
    taskId: string,
    runId: string,
    outcome: RunEstimateOutcome,
    endedAt = Date.now()
  ): Promise<void> {
    await this.mutate(taskId, (history) => {
      const item = [...history.queries]
        .reverse()
        .find((item) => item.runId === runId && item.state !== "superseded");
      if (!item || item.outcome) return;
      item.outcome = outcome;
      item.endedAt = Math.max(
        item.startedAt,
        outcome === "completed" ? Math.min(endedAt, item.settledAt ?? endedAt) : endedAt
      );
    });
  }
}
