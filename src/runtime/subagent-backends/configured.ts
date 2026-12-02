import {
  PI_SUBAGENT_BACKEND,
  checkSubagentBackend,
  type AgentBackend,
  type AgentBackendState
} from "../subagent-backend.js";
import { HermesBackend, hermesIdentity } from "./hermes.js";
import { NativeCliBackend, nativeCliExecutable, nativeCliSpecs } from "./native-cli.js";
import { claudeConfiguredConnection } from "./dev-settings.js";

type BackendEntry = Pick<AgentBackend, "id" | "name"> & { connection?: "cowork-model" | "model-profile" } & (
    { backend: AgentBackend } | { state: "not-configured" | "not-installed" | "unavailable" }
  );

/** Host assembly only. No probing, process startup, credential import or installation on import. */
export function configuredSubagentBackends(env: NodeJS.ProcessEnv = process.env): AgentBackend[] {
  return backendEntries(env).flatMap((entry) => ("backend" in entry ? [entry.backend] : []));
}

export async function subagentBackendStatuses(piConfigured: boolean, env: NodeJS.ProcessEnv = process.env) {
  const { id, name } = PI_SUBAGENT_BACKEND;
  const pi = { id, name, state: piConfigured ? "ready" : "not-configured" } as const;
  const native = await Promise.all(
    backendEntries(env).map(async (entry) => {
      const { id, name, connection } = entry;
      if (!("backend" in entry)) return { id, name, connection, state: entry.state };
      const check = await checkSubagentBackend(entry.backend);
      const state: AgentBackendState = check.ready ? "ready" : (check.reason ?? "unavailable");
      return { id, name, connection, state };
    })
  );
  return [pi, ...native];
}

function backendEntries(env: NodeJS.ProcessEnv): BackendEntry[] {
  return [
    configuredHermes(env),
    ...Object.values(nativeCliSpecs).map((spec): BackendEntry => {
      const { id, name } = spec;
      if (id === "claude-code" && env.COWORK_CLAUDE_CODE_DISABLED === "1")
        return { id, name, state: "not-configured" };
      const shared = id === "claude-code" && env.COWORK_CLAUDE_CODE_USE_COWORK_MODEL === "1";
      const connection: BackendEntry["connection"] = shared
        ? env.COWORK_CLAUDE_CODE_PROFILE_ID
          ? "model-profile"
          : "cowork-model"
        : undefined;
      const identity = { id, name, connection };
      const executable = nativeCliExecutable(spec, env);
      if (!executable)
        return { ...identity, state: env[spec.executableEnv]?.trim() ? "unavailable" : "not-installed" };
      const model = shared ? claudeConfiguredConnection(env) : undefined;
      if (shared && !model) return { ...identity, state: "not-configured" };
      return { ...identity, backend: new NativeCliBackend(spec, executable, env, model) };
    })
  ];
}

function configuredHermes(env: NodeJS.ProcessEnv): BackendEntry {
  const url = env.COWORK_HERMES_URL?.trim();
  if (!url)
    return {
      ...hermesIdentity,
      state: env.COWORK_HERMES_START_FAILED === "1" ? "unavailable" : "not-configured"
    };
  try {
    return {
      ...hermesIdentity,
      backend: new HermesBackend({ url, apiKey: env.COWORK_HERMES_API_KEY ?? "" })
    };
  } catch {
    return { ...hermesIdentity, state: "unavailable" };
  }
}
