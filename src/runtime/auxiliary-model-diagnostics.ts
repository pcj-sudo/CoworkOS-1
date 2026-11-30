import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AuxiliaryModelOutcome } from "./auxiliary-model-request.js";

/** Task-local safe outcomes, deliberately excluding model text, errors, keys and URLs. */
export function createAuxiliaryModelDiagnostics(workspaceRoot: string, taskId: string, runId: string) {
  for (const id of [taskId, runId]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id))
      throw new Error("Invalid auxiliary diagnostic identity");
  }
  const directory = join(workspaceRoot, taskId, "sessions", "main");
  const file = join(directory, `${runId}-auxiliary-outcomes.jsonl`);
  let writes = Promise.resolve();
  let failed = false;
  return {
    record(purpose: "title" | "estimate", outcome: AuxiliaryModelOutcome) {
      // Pick fields explicitly: even an accidental wider caller cannot log model data.
      const row = {
        version: 1,
        taskId,
        runId,
        purpose,
        occurredAt: new Date().toISOString(),
        status: outcome.status,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
        reason: outcome.reason,
        result: outcome.result
      };
      writes = writes
        .then(async () => {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await appendFile(file, JSON.stringify(row) + "\n", { mode: 0o600 });
        })
        .catch(() => {
          failed = true;
        });
    },
    async close() {
      await writes;
      return { persisted: !failed };
    }
  };
}
