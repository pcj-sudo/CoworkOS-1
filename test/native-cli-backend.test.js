import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CoordinatorRuntime } from "../dist/src/runtime/coordinator-runtime.js";
import { InboxStore } from "../dist/src/runtime/scheduler.js";
import {
  configuredSubagentBackends,
  subagentBackendStatuses
} from "../dist/src/runtime/subagent-backends/configured.js";
import { nativeCliFixture } from "./native-cli-fixture.mjs";

test(
  "native CLIs discover readiness and execute from the task project through Coordinator",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "cowork-native-cli-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const projectDirectory = join(root, "project");
    await mkdir(projectDirectory);
    await nativeCliFixture(root, "codex");
    const claude = await nativeCliFixture(root, "claude-code", false);
    const env = {
      PATH: root,
      COWORK_API_KEY: "fake-main-key",
      ATRIA_HOME: "private-home",
      CODEX_APP_TOOLS_PIPE_PATH: "/unrelated-codex-session.sock",
      CLAUDECODE: "1",
      ...claude.env
    };
    const runtime = new CoordinatorRuntime({ backends: configuredSubagentBackends(env) });
    assert.deepEqual(
      (await runtime.discoverBackends()).map(({ id }) => id),
      ["pi", "codex"]
    );
    assert.deepEqual(
      (await subagentBackendStatuses(false, env)).map(({ id, state }) => [id, state]),
      [
        ["pi", "not-configured"],
        ["hermes", "not-configured"],
        ["codex", "ready"],
        ["claude-code", "sign-in-required"]
      ]
    );
    assert.ok(!JSON.stringify(await subagentBackendStatuses(true, env)).includes("PRIVATE_NATIVE_PATH"));
    await claude.signIn();
    assert.deepEqual(
      (await runtime.discoverBackends()).map(({ id }) => id),
      ["pi", "codex", "claude-code"]
    );

    const base = { taskId: "task", runId: "run", workspaceRoot: join(root, "workspace"), projectDirectory };
    const task = "用原生工具核对文件。\nTreat --help as task text.";
    for (const [backendId, mode, sessionId] of [
      ["codex", "sync", "codex-native-session"],
      ["claude-code", "async", "claude-native-session"]
    ]) {
      const result = await runtime.dispatch({
        ...base,
        backendId,
        mode,
        task,
        agentId: backendId,
        callId: backendId
      });
      assert.equal(result.status, "succeeded", result.error);
      assert.equal(result.backendResult.nativeRef.sessionId, sessionId);
      assert.equal(await readFile(join(projectDirectory, `${backendId}.task.txt`), "utf8"), task);
    }
    const inbox = await new InboxStore(
      join(base.workspaceRoot, "task/runs/run/agents/main/inbox-store.json")
    ).list("main");
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].payload.backendResult.summary, "Claude Code fixture completed the task.");

    const unknown = await runtime.dispatch({
      ...base,
      backendId: "codex",
      mode: "sync",
      task: "No final report",
      agentId: "failed",
      callId: "failed"
    });
    assert.equal(unknown.backendResult.status, "unknown");
    assert.doesNotMatch(unknown.response, /PRIVATE_NATIVE_ERROR|Partial work/);
  }
);
