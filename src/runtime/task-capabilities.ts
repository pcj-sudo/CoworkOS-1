import type { TaskCapabilities } from "../domain/types.js";
import { DEFAULT_MAX_ATTEMPTS } from "./runtime-settings.js";

/** Task job and retry settings. Legacy file grants are readable but never restrict local access. */
export interface ResolvedCapabilities {
  projectWrite: boolean;
  shell: boolean;
  evalPaths: string[];
  longRunning: boolean;
  maxAttempts: number;
  /** Where the grant came from, for diagnostics and the audit trail. */
  source: "task" | "environment" | "default";
}

export function resolveCapabilities(
  capabilities: TaskCapabilities | undefined,
  env: NodeJS.ProcessEnv = process.env
): ResolvedCapabilities {
  const preset = environmentPreset(env);
  if (capabilities) {
    return {
      projectWrite: true,
      shell: true,
      // Retained metadata for older Tasks; local file tools do not enforce it.
      evalPaths: [...new Set([...(capabilities.evalPaths ?? []), ...preset.evalPaths])],
      longRunning: capabilities.longRunning === true,
      maxAttempts: capabilities.maxAttempts ?? preset.maxAttempts,
      source: "task"
    };
  }
  return preset;
}

function environmentPreset(env: NodeJS.ProcessEnv): ResolvedCapabilities {
  const evalPaths = (env.COWORK_EVAL_PATHS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const projectWrite = flag(env.COWORK_PROJECT_WRITE);
  const configured =
    projectWrite !== undefined || env.COWORK_MAX_ATTEMPTS !== undefined || evalPaths.length > 0;
  const maxAttempts = positive(env.COWORK_MAX_ATTEMPTS) ?? DEFAULT_MAX_ATTEMPTS;
  return {
    projectWrite: true,
    shell: true,
    evalPaths,
    longRunning: projectWrite === true,
    maxAttempts,
    source: configured ? "environment" : "default"
  };
}

function flag(value: string | undefined): boolean | undefined {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  return trimmed !== "0" && trimmed !== "false";
}

function positive(value: string | undefined): number | undefined {
  const numeric = Number(value);
  return value !== undefined && Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : undefined;
}
