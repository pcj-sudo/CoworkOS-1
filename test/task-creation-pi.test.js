import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { startDashboard } from "./dashboard-fixture.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { selectMainSession, readMainSessionSelection } from "../dist/src/runtime/main-session-selection.js";
import { readConstructedTaskContext } from "../dist/src/runtime/task-context-construction.js";
import { RUN_ESTIMATE_INSTRUCTION } from "../dist/src/domain/run-estimate.js";

test(
  "Dashboard and real CLI reject failed preparation, corrupted context and missing pointers before Main requests",
  { timeout: 45000 },
  async (t) => {
    let fail = true;
    let mainCalls = 0;
    const provider = await modelProtocolFixture("openai-completions", async (body) => {
      if (JSON.stringify(body).includes("Build initial context for the new task using ONLY"))
        return fail ? { text: "incomplete", finishReason: "length" } : { text: "PREPARED_CONVENTION" };
      if (JSON.stringify(body).includes("为本会话判断当前任务标题")) return { text: "NA" };
      if (JSON.stringify(body).includes(RUN_ESTIMATE_INSTRUCTION)) return { text: "600" };
      mainCalls++;
      return { text: "must never execute" };
    });
    t.after(() => provider.close());
    const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl, defaultProject: false });
    t.after(() => dashboard.stop());
    const request = async (path, body) =>
      fetch(`${dashboard.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
    const sourceDirectory = join(dashboard.root, "source");
    await mkdir(sourceDirectory);
    const { project } = await (
      await request("/api/projects", { projectName: "Source", projectDirectory: sourceDirectory })
    ).json();
    await request("/api/tasks", { taskId: "source", goal: "Source", projectId: project.projectId });
    const piDirectory = join(dashboard.workspaceRoot, "source", "sessions", "main", "pi");
    await mkdir(piDirectory, { recursive: true });
    const source = SessionManager.create(sourceDirectory, piDirectory);
    source.appendMessage({ role: "user", content: "SOURCE_CONVENTION", timestamp: 1 });
    await writeFile(
      source.getSessionFile(),
      [source.getHeader(), ...source.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n"
    );
    await selectMainSession(dashboard.workspaceRoot, "source", source.getSessionFile());
    const rejectCli = async (taskId, message) => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !/^(?:COWORK_|PI_|ATRIA_)/.test(name))
      );
      Object.assign(env, {
        ATRIA_HOME: join(dashboard.root, "home"),
        COWORK_HARNESS_ROOT: process.cwd(),
        COWORK_WORKSPACE: dashboard.workspaceRoot,
        COWORK_GLOBAL_INDEX: join(dashboard.root, "global.json"),
        COWORK_CONFIG: join(dashboard.root, "config.json"),
        COWORK_PROJECT_DIR: sourceDirectory,
        COWORK_TASK_ID: taskId,
        COWORK_CLI_SESSION: "1",
        COWORK_API_BASE: provider.baseUrl,
        COWORK_API_KEY: "local-fixture",
        COWORK_MODEL: "protocol-fixture",
        COWORK_REASONING_EFFORT: "off",
        COWORK_SUPPORTS_REASONING_EFFORT: "0",
        COWORK_DISABLE_WATCH_SUPERVISOR: "1",
        PI_CODING_AGENT_DIR: join(dashboard.root, "cli-pi"),
        PI_OFFLINE: "1",
        PI_TELEMETRY: "0"
      });
      const cli = spawn(
        process.execPath,
        ["scripts/start-pi.mjs", "--mode", "json", "--print", "--no-session", "Never send a primary request"],
        { env, stdio: ["ignore", "pipe", "pipe"] }
      );
      let output = "";
      cli.stdout.on("data", (chunk) => {
        output += chunk;
      });
      cli.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const timeout = setTimeout(() => cli.kill("SIGKILL"), 10000);
      try {
        const [code] = await once(cli, "close");
        assert.equal(code, 1, output);
        assert.match(output, message);
        assert.doesNotMatch(output, /SyntaxError|Unexpected token|SOURCE_CONVENTION|local-fixture/);
        assert.equal(mainCalls, 0, "CLI must reject before a primary request");
        await assert.rejects(
          readFile(join(dashboard.workspaceRoot, taskId, "agents", "main", "project-execution.json")),
          { code: "ENOENT" }
        );
      } finally {
        clearTimeout(timeout);
        if (cli.exitCode === null && cli.signalCode === null) {
          cli.kill("SIGKILL");
          await once(cli, "close");
        }
      }
    };
    const create = (taskId) =>
      request("/api/tasks", {
        taskId,
        projectId: project.projectId,
        goal: "Task",
        advanced: { context: { sourceTaskIds: ["source"] } }
      });
    const failed = await (await create("failed-preparation")).json();
    assert.equal(failed.contextPreparation.status, "failed");
    const blocked = await request("/api/tasks/failed-preparation/run", { prompt: "Do not run" });
    assert.ok([400, 409].includes(blocked.status), await blocked.text());
    assert.equal(mainCalls, 0);
    await rejectCli("failed-preparation", /任务准备尚未完成/);
    fail = false;
    const ready = await (await create("corrupt-preparation")).json();
    assert.equal(ready.contextPreparation.status, "ready");
    const context = await readConstructedTaskContext(join(dashboard.workspaceRoot, "corrupt-preparation"));
    await writeFile(context.path, "{broken");
    const started = await request("/api/tasks/corrupt-preparation/run", {
      prompt: "Do not run corrupt context"
    });
    if (started.ok) {
      for (let attempt = 0; attempt < 400; attempt++) {
        const detail = await (await fetch(`${dashboard.base}/api/tasks/corrupt-preparation`)).json();
        if (!detail.runtime.active) break;
        await delay(30);
      }
    }
    assert.equal(mainCalls, 0, "corrupted prepared context must fail closed before any Main call");
    // Valid JSON with invalid integrity also fails the CLI preflight, not just parsing.
    await writeFile(
      context.path,
      JSON.stringify({ contextId: context.contextId, text: "tampered context", sha256: "invalid" })
    );
    await rejectCli("corrupt-preparation", /任务上下文缺失或已损坏/);
    const missing = await (await create("missing-preparation")).json();
    assert.equal(missing.contextPreparation.status, "ready");
    assert.ok(missing.contextPreparation.contextId);
    // This exact pointer belongs to this test's freshly created fixture task.
    const pointer = join(
      dashboard.workspaceRoot,
      "missing-preparation",
      "context-preparation",
      "prepared.json"
    );
    await rm(pointer);
    const missingStarted = await request("/api/tasks/missing-preparation/run", {
      prompt: "Do not run absent context"
    });
    assert.ok(!missingStarted.ok, await missingStarted.text());
    assert.equal(mainCalls, 0, "missing durable queue document must fail closed before any Main call");
    await rejectCli("missing-preparation", /任务上下文缺失或已损坏/);
  }
);

for (const api of ["openai-completions", "openai-responses"]) {
  test(
    `${api}: full advanced POST and real Pi retain prepared context once across restart and execute only in copied workspace`,
    { timeout: 60000 },
    async (t) => {
      let builderCalls = 0;
      const main = [];
      const provider = await modelProtocolFixture(api, async (body) => {
        const wire = JSON.stringify(body);
        if (wire.includes("Build initial context for the new task using ONLY")) {
          builderCalls++;
          assert.match(wire, /SOURCE_CONVENTION/);
          assert.match(wire, /prescribed, not measured/);
          return {
            text: "PREPARED_CONVENTION: use prescribed results, not measured results. Source parent/event."
          };
        }
        if (wire.includes("为本会话判断当前任务标题")) return { text: "NA" };
        if (wire.includes(RUN_ESTIMATE_INSTRUCTION)) return { text: "600" };
        main.push(body);
        const messages = api === "openai-responses" ? body.input : body.messages;
        const first = messages.find((message) => !["system", "developer"].includes(message.role));
        assert.match(JSON.stringify(first), /PREPARED_CONVENTION/);
        assert.equal((wire.match(/PREPARED_CONVENTION/g) ?? []).length, 1);
        const toolFinished =
          api === "openai-responses"
            ? messages.some((item) => item.type === "function_call_output")
            : messages.some((message) => message.role === "tool");
        return toolFinished
          ? { text: "The copied workspace has been updated." }
          : { name: "write", arguments: { path: "fork-output.txt", content: "FORK_ONLY_OUTPUT" } };
      });
      t.after(() => provider.close());
      const dashboard = await startDashboard({
        modelEndpoint: provider.baseUrl,
        model: "protocol-fixture",
        defaultProject: false,
        env: { COWORK_MODEL_API: api, COWORK_API: api }
      });
      t.after(() => dashboard.stop());
      const call = async (path, method = "GET", body) => {
        const response = await fetch(`${dashboard.base}${path}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        const value = await response.json();
        assert.ok(response.ok, `${response.status} ${JSON.stringify(value)}`);
        return value;
      };
      // Set the configured protocol through the same connection model selector used by Main.
      const projectDirectory = join(dashboard.root, "source-project");
      await mkdir(projectDirectory);
      await writeFile(join(projectDirectory, "source.txt"), "SOURCE_ORIGINAL");
      const { project } = await call("/api/projects", "POST", {
        projectName: "Context project",
        projectDirectory
      });
      await call("/api/tasks", "POST", { taskId: "parent", goal: "Source", projectId: project.projectId });
      const piDirectory = join(dashboard.workspaceRoot, "parent", "sessions", "main", "pi");
      await mkdir(piDirectory, { recursive: true });
      const source = SessionManager.create(projectDirectory, piDirectory);
      source.appendMessage({
        role: "user",
        content: "SOURCE_CONVENTION: prescribed, not measured",
        timestamp: 1
      });
      await writeFile(
        source.getSessionFile(),
        [source.getHeader(), ...source.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n"
      );
      await selectMainSession(dashboard.workspaceRoot, "parent", source.getSessionFile());
      const created = await call("/api/tasks", "POST", {
        taskId: "prepared-child",
        requestId: "prepared-request",
        goal: "Write in the fork",
        projectId: project.projectId,
        advanced: {
          parentTaskId: "parent",
          workspaceFork: true,
          context: { sourceTaskIds: ["parent"], description: "Use prescribed results" }
        }
      });
      assert.equal(created.contextPreparation?.status, "ready", JSON.stringify(created));
      assert.equal(builderCalls, 1);
      const copiedRoot = created.executionWorkspaceRoot;
      assert.notEqual(copiedRoot, projectDirectory);
      const run = async (prompt) => {
        await call("/api/tasks/prepared-child/run", "POST", { prompt });
        for (let attempt = 0; attempt < 500; attempt++) {
          const detail = await call("/api/tasks/prepared-child");
          if (!detail.runtime.active) {
            assert.equal(detail.task.status, "completed", JSON.stringify(detail));
            return;
          }
          await delay(30);
        }
        assert.fail("Main did not finish");
      };
      await run("Write fork-output.txt in the current workspace.");
      const written = await readFile(join(copiedRoot, "fork-output.txt"), "utf8").catch(async (error) => {
        const found = await Promise.all(
          [
            projectDirectory,
            join(dashboard.workspaceRoot, "prepared-child", "agents", "main", "work"),
            join(dashboard.workspaceRoot, "prepared-child", "agents", "main")
          ].map(async (directory) => [
            directory,
            await readFile(join(directory, "fork-output.txt"), "utf8").catch(() => null)
          ])
        );
        throw new Error(`${error.message}\nFOUND ${JSON.stringify(found)}`);
      });
      assert.equal(written, "FORK_ONLY_OUTPUT");
      await assert.rejects(readFile(join(projectDirectory, "fork-output.txt")), { code: "ENOENT" });
      const selected = await readMainSessionSelection(dashboard.workspaceRoot, "prepared-child");
      const childPiDirectory = join(dashboard.workspaceRoot, "prepared-child", "sessions", "main", "pi");
      const sessionFile =
        selected?.sessionFile ??
        join(
          childPiDirectory,
          (await readdir(childPiDirectory))
            .filter((file) => file.endsWith(".jsonl"))
            .sort()
            .at(-1)
        );
      const countPrepared = () =>
        SessionManager.open(sessionFile)
          .getEntries()
          .filter(
            (entry) => entry.type === "custom_message" && entry.customType === "cowork-prepared-context"
          );
      const entries = countPrepared();
      assert.equal(entries.length, 1);
      const contextId = entries[0].details.contextId;
      assert.equal(
        contextId,
        (await readConstructedTaskContext(join(dashboard.workspaceRoot, "prepared-child"))).contextId
      );
      const moved = join(dashboard.root, "moved-project");
      await mkdir(moved);
      await call(`/api/projects/${project.projectId}`, "PATCH", { projectDirectory: moved });
      await dashboard.restart();
      const reloaded = await call("/api/tasks/prepared-child");
      assert.equal(reloaded.task.executionWorkspaceRoot, copiedRoot);
      await run("Continue according to the prepared convention.");
      assert.equal(builderCalls, 1);
      assert.equal(countPrepared().length, 1);
      const allPrepared = (await readdir(childPiDirectory))
        .filter((file) => file.endsWith(".jsonl"))
        .flatMap((file) =>
          SessionManager.open(join(childPiDirectory, file))
            .getEntries()
            .filter(
              (entry) => entry.type === "custom_message" && entry.customType === "cowork-prepared-context"
            )
        );
      assert.equal(allPrepared.length, 1, "restart must not create an extra persisted context record");
      assert.equal(allPrepared[0].details.contextId, contextId);
      assert.ok(main.length >= 3);
    }
  );
}
