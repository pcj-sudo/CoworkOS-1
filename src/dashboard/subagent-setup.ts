import type { CoworkConfig } from "../runtime/config.js";
import { modelConnections } from "../runtime/model-connections.js";
import { canInstallClaude, installClaude } from "../runtime/subagent-backends/claude-install.js";
import {
  ClaudeSetupError,
  configureClaudeConnection,
  type ClaudeConnectionAction
} from "../runtime/subagent-backends/claude-setup.js";
import {
  hermesInstaller,
  installHermes,
  managedHermesExecutable
} from "../runtime/subagent-backends/hermes-install.js";
import { subagentBackendStatuses } from "../runtime/subagent-backends/configured.js";
import {
  devSubagentEnvironment,
  readClaudePreference,
  readHermesPreference,
  subagentSetupEnabled,
  validSubagentProfileId
} from "../runtime/subagent-backends/dev-settings.js";
import { nativeCliExecutable, nativeCliSpecs } from "../runtime/subagent-backends/native-cli.js";
import { HttpError } from "./http.js";

export type ClaudeSetupAction = "install" | ClaudeConnectionAction;
type SetupOperation = ClaudeSetupAction | "install-hermes";

export function createSubagentSetup(environment: () => NodeJS.ProcessEnv, config: CoworkConfig) {
  const controller = new AbortController();
  let pending: Promise<void> | undefined;
  let operation: SetupOperation | undefined;
  async function status() {
    const source = environment();
    const enabled = subagentSetupEnabled(source);
    const [claude, hermes] = enabled
      ? await Promise.all([readClaudePreference(source), readHermesPreference(source)])
      : [];
    const env = await devSubagentEnvironment(source, config, claude ?? null);
    const modelConfigured = Boolean(env.COWORK_API_BASE && env.COWORK_API_KEY);
    const backends = await subagentBackendStatuses(modelConfigured, env);
    const claudeReady = backends.some(({ id, state }) => id === "claude-code" && state === "ready");
    const hermesExternal = Boolean(env.COWORK_HERMES_URL && env.COWORK_HERMES_MANAGED !== "1");
    const reuse = env.COWORK_CLAUDE_CODE_USE_COWORK_MODEL === "1";
    return {
      backends,
      ...(enabled
        ? {
            modelProfiles: modelConnections(config)
              .profiles.filter(({ id }) => validSubagentProfileId(id))
              .map(({ id, name, model }) => ({ id, name, model })),
            claudeSetup: {
              canInstall: canInstallClaude,
              installed: Boolean(nativeCliExecutable(nativeCliSpecs.claudeCode, env)),
              modelConfigured,
              model: modelConfigured ? env.COWORK_MODEL : undefined,
              reuse,
              mode: claude?.disabled
                ? "disabled"
                : reuse
                  ? "model"
                  : claude || claudeReady
                    ? "native"
                    : undefined,
              profileId: env.COWORK_CLAUDE_CODE_PROFILE_ID,
              operation: operation === "install-hermes" ? undefined : operation
            },
            hermesSetup: {
              installed: Boolean(managedHermesExecutable(env)),
              canInstall: Boolean(hermesInstaller(env)),
              modelConfigured,
              model: modelConfigured ? env.COWORK_MODEL : undefined,
              mode: hermesExternal
                ? "external"
                : hermes?.enabled
                  ? hermes.usesModel
                    ? "model"
                    : "native"
                  : hermes
                    ? "disabled"
                    : undefined,
              profileId: hermes?.profileId,
              operation: operation === "install-hermes" ? ("install" as const) : undefined
            }
          }
        : {})
    };
  }

  async function change(action: SetupOperation, profileId?: string) {
    const env = environment();
    if (!subagentSetupEnabled(env)) throw new HttpError(404, "当前版本未开启子智能体配置引导。");
    if (pending || controller.signal.aborted) throw new HttpError(409, "已有子智能体配置操作进行中。");
    operation = action;
    pending = (async () => {
      if (action === "install" || action === "install-hermes") {
        try {
          await (action === "install"
            ? installClaude(env, controller.signal)
            : installHermes(env, controller.signal));
        } catch {
          throw new HttpError(
            502,
            action === "install"
              ? "Claude Code 下载或安装失败，请检查网络后重试。"
              : "Hermes 下载或安装失败，请检查 uv 和网络后重试。"
          );
        }
        return;
      }
      try {
        await configureClaudeConnection({ env, config, action, profileId, signal: controller.signal });
      } catch (error) {
        if (error instanceof ClaudeSetupError) throw new HttpError(error.status, error.message);
        throw error;
      }
    })().finally(() => {
      pending = undefined;
      operation = undefined;
    });
    await pending;
    return status();
  }

  return {
    status,
    change,
    async stop() {
      controller.abort();
      await pending?.catch(() => {});
    }
  };
}
