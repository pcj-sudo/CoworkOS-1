import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { executeForegroundCommand } from "../../tools/foreground-command.js";
import { proxyEnvironment } from "../http-transport.js";
import { managedClaudeDirectory, subagentSetupEnabled } from "./dev-settings.js";
import type {
  AgentBackend,
  AgentBackendCheck,
  AgentResult,
  AgentRunContext,
  AgentTask
} from "../subagent-backend.js";
import {
  checkClaudeModelConnection,
  startClaudeModelRelay,
  type ClaudeModelConnection
} from "./claude-model-relay.js";

export const nativeCliSpecs = {
  codex: {
    id: "codex",
    name: "Codex",
    command: "codex",
    executableEnv: "COWORK_CODEX_EXECUTABLE",
    authArgs: ["login", "status"],
    runArgs: [
      "--ask-for-approval",
      "never",
      "exec",
      "--sandbox",
      "workspace-write",
      "--skip-git-repo-check",
      "--json",
      "-"
    ],
    parse: codexResult,
    signedOut: (output: string) => /\bnot logged in\b/i.test(output)
  },
  claudeCode: {
    id: "claude-code",
    name: "Claude Code",
    command: "claude",
    executableEnv: "COWORK_CLAUDE_CODE_EXECUTABLE",
    authArgs: ["auth", "status"],
    runArgs: ["--print", "--output-format", "json", "--permission-mode", "acceptEdits"],
    parse: claudeResult,
    signedOut: (output: string) => objectFromJson(output)?.loggedIn === false
  }
};

type NativeCliSpec = (typeof nativeCliSpecs)[keyof typeof nativeCliSpecs];
type CliReport = { sessionId?: string; summary?: string; failed?: boolean; permissionDenied?: boolean };

export function nativeCliExecutable(spec: NativeCliSpec, env: NodeJS.ProcessEnv): string | undefined {
  const override = env[spec.executableEnv]?.trim();
  const command = process.platform === "win32" ? `${spec.command}.exe` : spec.command;
  const managedClaude = spec.id === "claude-code" && subagentSetupEnabled(env);
  const candidates = override
    ? [override]
    : (env.PATH ?? "")
        .split(delimiter)
        .filter(isAbsolute)
        .map((dir) => join(dir, command));
  if (!override && managedClaude) candidates.push(join(managedClaudeDirectory(env), command));
  return executablePath(candidates);
}

export function executablePath(candidates: string[]): string | undefined {
  return candidates.find((candidate) => {
    if (!isAbsolute(candidate)) return false;
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

export class NativeCliBackend implements AgentBackend {
  readonly usesTaskDirectory = true;
  readonly tags = ["native-tools", "code"];
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly spec: NativeCliSpec,
    private readonly executable: string,
    env: NodeJS.ProcessEnv,
    private readonly coworkModel?: ClaudeModelConnection
  ) {
    this.env = Object.fromEntries(
      Object.entries(env).filter(
        ([name]) =>
          !/^(?:COWORK_|ATRIA_|PI_|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$)/i.test(name) &&
          (!/^CODEX_/i.test(name) || /^CODEX_(?:HOME|API_KEY)$/i.test(name))
      )
    );
  }

  get id(): string {
    return this.spec.id;
  }
  get name(): string {
    return this.spec.name;
  }
  get description(): string {
    return this.coworkModel
      ? "Local Claude Code using the Dev model connection and its native tools in the Task execution directory."
      : "Local native coding agent using its own sign-in, tools and permissions in the Task execution directory.";
  }

  check(): Promise<AgentBackendCheck> {
    if (this.coworkModel)
      return checkClaudeModelConnection(this.coworkModel, this.env).then((ready) => ({ ready }));
    return new Promise((done) => {
      execFile(
        this.executable,
        this.spec.authArgs,
        {
          cwd: tmpdir(),
          env: this.env,
          timeout: 5_000,
          killSignal: "SIGKILL",
          maxBuffer: 32 * 1024,
          windowsHide: true
        },
        (error, stdout, stderr) => {
          if (!error) done({ ready: true });
          else if (error.code === 1 && (this.spec.signedOut(stdout) || this.spec.signedOut(stderr)))
            done({ ready: false, reason: "sign-in-required" });
          else done({ ready: false });
        }
      );
    });
  }

  async run(task: AgentTask, context?: AgentRunContext): Promise<AgentResult> {
    if (
      !task.task.trim() ||
      !task.callId.trim() ||
      !task.workingDirectory ||
      !isAbsolute(task.workingDirectory) ||
      task.inputs?.length
    )
      return {
        status: "failed",
        summary: `${this.name} requires a text task and an authorized local working directory.`
      };
    const readiness = await this.check();
    if (!readiness.ready)
      return {
        status: "failed",
        summary:
          readiness.reason === "sign-in-required"
            ? `Sign in using the ${this.name} CLI before delegating.`
            : this.coworkModel
              ? "Could not verify the Dev API connection for Claude Code."
              : `Could not verify the ${this.name} CLI or its authentication.`
      };

    await context?.onProgress?.(`${this.name} is running in the Task execution directory.`);
    const relay = this.coworkModel ? await startClaudeModelRelay(this.coworkModel, this.env) : undefined;
    const model = this.coworkModel?.model;
    const output = await executeForegroundCommand(
      this.executable,
      model ? [...this.spec.runArgs, "--model", model] : this.spec.runArgs,
      {
        cwd: task.workingDirectory,
        env: relay ? claudeRelayEnv(this.env, relay) : this.env,
        shell: false,
        stdinText: task.context?.trim() ? `${task.task}\n\nContext:\n${task.context}` : task.task,
        timeoutMs: 30 * 60_000,
        maxOutputBytes: 8 * 1024 * 1024
      }
    )
      .then(
        ({ stdout }) => ({ stdout, failed: false, timedOut: false }),
        (error: unknown) => {
          const receipt = error as { stdout?: string; timedOut?: boolean } | undefined;
          return { stdout: receipt?.stdout ?? "", failed: true, timedOut: receipt?.timedOut === true };
        }
      )
      .finally(() => relay?.close());
    const report = this.spec.parse(output.stdout);
    const nativeRef = report.sessionId ? { sessionId: report.sessionId } : undefined;
    if (nativeRef) await context?.onReference?.(nativeRef);
    if (report.failed && !output.timedOut)
      return {
        status: "failed",
        summary: `${this.name} reported a failed run. See the native session for details.`,
        nativeRef
      };
    const summary = report.summary?.trim();
    if (output.failed || !summary)
      return {
        status: "unknown",
        summary: output.timedOut
          ? `${this.name} exceeded the execution time limit.`
          : `${this.name} exited without a verified final report.`,
        nativeRef
      };

    const limitations: string[] = [];
    if (report.permissionDenied) limitations.push("Claude Code reported denied tool permissions.");
    if (summary.length > 24_000) limitations.push("The native report was truncated to 24,000 characters.");
    return { status: "completed", summary: summary.slice(0, 24_000), nativeRef, limitations };
  }
}

function claudeRelayEnv(env: NodeJS.ProcessEnv, relay: { url: string; token: string }): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !/^(?:ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN$)/i.test(name)
    )
  );
  return {
    ...proxyEnvironment({}, inherited),
    ANTHROPIC_BASE_URL: relay.url,
    ANTHROPIC_AUTH_TOKEN: relay.token,
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"
  };
}

function objectFromJson(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // A partial or malformed CLI response cannot establish success.
  }
}

function nativeSessionId(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w-]{1,128}$/.test(value) ? value : undefined;
}

function codexResult(stdout: string): CliReport {
  let sessionId: string | undefined;
  let summary: string | undefined;
  let terminal: string | undefined;
  for (const line of stdout.split("\n")) {
    const event = objectFromJson(line);
    if (event?.type === "thread.started") sessionId = nativeSessionId(event.thread_id);
    if (event?.type === "item.completed") {
      const item = event.item as { type?: unknown; text?: unknown } | undefined;
      if (item?.type === "agent_message" && typeof item.text === "string" && item.text.trim())
        summary = item.text;
    }
    if (event?.type === "turn.completed" || event?.type === "turn.failed") terminal = event.type;
  }
  return {
    sessionId,
    summary: terminal === "turn.completed" ? summary : undefined,
    failed: terminal === "turn.failed"
  };
}

function claudeResult(stdout: string): CliReport {
  const result = objectFromJson(stdout);
  if (result?.type !== "result") return {};
  return {
    sessionId: nativeSessionId(result.session_id),
    summary:
      result.subtype === "success" && result.is_error === false && typeof result.result === "string"
        ? result.result
        : undefined,
    failed:
      result.is_error === true || (typeof result.subtype === "string" && result.subtype.startsWith("error")),
    permissionDenied: Array.isArray(result.permission_denials) && result.permission_denials.length > 0
  };
}
