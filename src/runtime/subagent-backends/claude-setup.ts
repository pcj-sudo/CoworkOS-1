import type { CoworkConfig } from "../config.js";
import { claudeModelConnection, testClaudeModelConnection } from "./claude-model-relay.js";
import {
  claudeConfiguredConnection,
  claudeProfileEnvironment,
  saveClaudePreference
} from "./dev-settings.js";
import { nativeCliExecutable, nativeCliSpecs } from "./native-cli.js";

export type ClaudeConnectionAction = "reuse" | "native" | "disable";

export class ClaudeSetupError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export async function configureClaudeConnection({
  env,
  config,
  action,
  profileId,
  signal,
  beforeSave
}: {
  env: NodeJS.ProcessEnv;
  config: CoworkConfig;
  action: ClaudeConnectionAction;
  profileId?: string;
  signal: AbortSignal;
  beforeSave?: () => Promise<void>;
}) {
  if (action === "reuse") {
    if (!nativeCliExecutable(nativeCliSpecs.claudeCode, env))
      throw new ClaudeSetupError(409, "请先安装 Claude Code。");
    const connection = profileId
      ? claudeConfiguredConnection(claudeProfileEnvironment(config, profileId))
      : claudeModelConnection(env);
    if (!connection) throw new ClaudeSetupError(409, "所选模型连接缺少配置或密钥，请检查模型设置。");
    const test = await testClaudeModelConnection(connection, env, signal).catch(() => undefined);
    if (!test?.ok) {
      if (test?.status === 401 || test?.status === 403)
        throw new ClaudeSetupError(422, "网关拒绝了当前 API Key 或模型权限，请检查模型连接。");
      throw new ClaudeSetupError(
        422,
        "当前连接未通过 Anthropic Messages 测试。请确认网关对所选模型支持 /v1/messages。"
      );
    }
  }
  await beforeSave?.();
  signal.throwIfAborted();
  await saveClaudePreference(
    env,
    action === "disable"
      ? { useCoworkModel: false, disabled: true }
      : { useCoworkModel: action === "reuse", profileId },
    signal
  );
}
