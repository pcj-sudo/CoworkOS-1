import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atriaHome } from "../../../scripts/data-home.cjs";
import { withFileLock } from "../../storage/file-lock.js";
import type { CoworkConfig } from "../config.js";
import { modelConnections } from "../model-connections.js";
import { claudeModelConnection } from "./claude-model-relay.js";

type ClaudePreference = { useCoworkModel: boolean; profileId?: string; disabled?: boolean };

export function subagentSetupEnabled(env: NodeJS.ProcessEnv) {
  return (env.COWORK_SUBAGENT_SETUP ?? env.COWORK_DESKTOP_DEV) === "1";
}

export function validSubagentProfileId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 160 && !/[\s\0]/.test(id);
}

export function claudeSettingsPath(env: NodeJS.ProcessEnv) {
  return join(atriaHome(env), "claude-code-runtime.json");
}

export function managedClaudeDirectory(env: NodeJS.ProcessEnv) {
  return join(atriaHome(env), "harnesses", "claude-code");
}

export function managedHermesDirectory(env: NodeJS.ProcessEnv) {
  return join(atriaHome(env), "harnesses", "hermes");
}

export async function readClaudePreference(env: NodeJS.ProcessEnv): Promise<ClaudePreference | undefined> {
  try {
    const value = JSON.parse(await readFile(claudeSettingsPath(env), "utf8"));
    if (
      typeof value?.useCoworkModel === "boolean" &&
      (value.profileId === undefined || validSubagentProfileId(value.profileId))
    )
      return {
        useCoworkModel: value.useCoworkModel,
        profileId: value.profileId,
        disabled: value.disabled === true
      };
  } catch {
    // Missing or invalid preferences leave native authentication available.
  }
}

export async function saveClaudePreference(
  env: NodeJS.ProcessEnv,
  value: ClaudePreference,
  signal?: AbortSignal
) {
  const path = claudeSettingsPath(env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await withFileLock(
    path,
    async () => {
      const temporary = `${path}.tmp-${randomUUID()}`;
      try {
        await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
        signal?.throwIfAborted();
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    },
    { recoverDeadOwner: true }
  );
}

/** Only the explicitly selected profile's credentials cross the host boundary. */
export function claudeProfileEnvironment(config: CoworkConfig, profileId: string): NodeJS.ProcessEnv {
  const selected = modelConnections(config).profiles.find(({ id }) => id === profileId);
  return {
    COWORK_CLAUDE_CODE_PROFILE_ID: profileId,
    COWORK_CLAUDE_CODE_API_BASE: selected?.baseUrl,
    COWORK_CLAUDE_CODE_MODEL: selected?.model,
    COWORK_CLAUDE_CODE_API_KEY: selected?.apiKey
  };
}

export function claudeConfiguredConnection(env: NodeJS.ProcessEnv) {
  if (!env.COWORK_CLAUDE_CODE_PROFILE_ID) return claudeModelConnection(env);
  return claudeModelConnection({
    COWORK_API_BASE: env.COWORK_CLAUDE_CODE_API_BASE,
    COWORK_API_KEY: env.COWORK_CLAUDE_CODE_API_KEY,
    COWORK_MODEL: env.COWORK_CLAUDE_CODE_MODEL
  });
}

/** Read the local preference for each new Main process and status request. */
export async function devSubagentEnvironment(
  env: NodeJS.ProcessEnv,
  config: CoworkConfig,
  preference?: ClaudePreference | null
) {
  if (!subagentSetupEnabled(env)) return env;
  const value = preference === undefined ? await readClaudePreference(env) : preference;
  if (!value) return env;
  const profileId = value.useCoworkModel ? value.profileId : undefined;
  const profile = !profileId
    ? { COWORK_CLAUDE_CODE_PROFILE_ID: undefined }
    : env.COWORK_CLAUDE_CODE_PROFILE_ID === profileId
      ? {}
      : claudeProfileEnvironment(config, profileId);
  return {
    ...env,
    ...profile,
    COWORK_CLAUDE_CODE_USE_COWORK_MODEL: value.useCoworkModel ? "1" : "0",
    COWORK_CLAUDE_CODE_DISABLED: value.disabled ? "1" : "0"
  };
}

export async function readHermesPreference(env: NodeJS.ProcessEnv) {
  try {
    const value = JSON.parse(await readFile(join(atriaHome(env), "hermes-runtime.json"), "utf8"));
    if (typeof value?.enabled === "boolean")
      return {
        enabled: value.enabled,
        usesModel: value.provider === "dev",
        profileId: validSubagentProfileId(value.profileId) ? value.profileId : undefined
      };
  } catch {
    // Launch failures are represented separately by the desktop status.
  }
}
