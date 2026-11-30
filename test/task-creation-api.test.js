import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createWorkspaceDirectory } from "../dist/src/dashboard/workspace-directory.js";
import { createTaskCreationService } from "../dist/src/dashboard/task-creation-service.js";
import { handleTaskCreationRoutes } from "../dist/src/dashboard/task-creation-routes.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { selectMainSession } from "../dist/src/runtime/main-session-selection.js";
import { readConstructedTaskContext } from "../dist/src/runtime/task-context-construction.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cowork-creation-api-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = join(root, "project");
  await mkdir(projectRoot);
  await writeFile(join(projectRoot, "draft.txt"), "current dirty state");
  const directory = createWorkspaceDirectory(
    join(root, "storage"),
    join(root, "data", "workspaces.json"),
    () => undefined
  );
  const project = await directory.createProject({ projectName: "Research", projectDirectory: projectRoot });
  await directory.createProjectTask("parent", project.projectId, { goal: "Parent" });
  const location = await directory.locateTask("parent");
  const piDirectory = join(location.workspaceRoot, "parent", "sessions", "main", "pi");
  await mkdir(piDirectory, { recursive: true });
  const session = SessionManager.create(projectRoot, piDirectory);
  session.appendMessage({
    role: "user",
    content: "Use prescribed results, not measured results",
    timestamp: 1
  });
  session.appendCustomMessageEntry("cowork-user-message", "Human exact convention", true);
  session.appendMessage({
    role: "toolResult",
    toolCallId: "eval-1",
    toolName: "evaluation",
    content: [{ type: "text", text: "observed accuracy 70%" }],
    isError: false,
    timestamp: 2
  });
  await writeFile(
    session.getSessionFile(),
    [session.getHeader(), ...session.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n"
  );
  await selectMainSession(location.workspaceRoot, "parent", session.getSessionFile());
  let calls = 0;
  let fail = false;
  const ports = {
    directory,
    forkDirectory: join(root, "forks"),
    model: async () => ({
      model: { id: "fake", api: "openai-completions", provider: "fixture", reasoning: false },
      streams: {
        streamSimple: (_model, context) =>
          (async function* () {
            calls++;
            assert.match(JSON.stringify(context), /prescribed results/);
            assert.match(JSON.stringify(context), /Human exact convention/);
            assert.match(JSON.stringify(context), /observed accuracy 70%/);
            assert.match(JSON.stringify(context), /evaluation/);
            if (fail) throw new Error("private-model-detail");
            yield {
              type: "done",
              message: {
                stopReason: "stop",
                content: [{ type: "text", text: "Prescribed results, not measured. Source: parent." }]
              }
            };
          })()
      }
    })
  };
  const service = createTaskCreationService(ports);
  const server = createServer((req, res) => {
    handleTaskCreationRoutes(req, res, new URL(req.url, "http://localhost"), service)
      .then((handled) => {
        if (!handled) res.end();
      })
      .catch((error) => {
        res.statusCode = 500;
        res.end(String(error));
      });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = async (body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/tasks/advanced`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
  return {
    root,
    ports,
    project,
    post,
    calls: () => calls,
    fail: (value) => {
      fail = value;
    }
  };
}

test("HTTP advanced creation retains project, copies effective parent workspace and persists selected context with retry identity", async (t) => {
  const f = await fixture(t);
  const request = {
    taskId: "child",
    requestId: "create-child",
    goal: "Next task",
    projectId: f.project.projectId,
    advanced: {
      parentTaskId: "parent",
      workspaceFork: true,
      context: { sourceTaskIds: ["parent"], description: "Use prescribed results" }
    }
  };
  const result = await f.post(request);
  assert.equal(result.status, 201);
  assert.equal(result.body.task.contextPreparation.status, "ready");
  const child = await f.ports.directory.locateTask("child");
  assert.equal(child.task.projectId, f.project.projectId);
  assert.equal(child.projectDirectory, child.task.executionWorkspaceRoot);
  assert.equal(child.task.titleFork.parentTaskId, "parent");
  assert.equal(child.task.titleFork.atEntryId, "initial");
  await writeFile(join(child.projectDirectory, "draft.txt"), "child edit");
  assert.equal(await readFile(join(f.project.projectDirectory, "draft.txt"), "utf8"), "current dirty state");
  assert.match((await readConstructedTaskContext(join(child.workspaceRoot, "child"))).text, /Prescribed/);
  const retry = await f.post(request);
  assert.equal(retry.body.task.taskId, "child");
  assert.equal(f.calls(), 1);
  const second = await f.post({
    taskId: "grandchild",
    goal: "Independent",
    projectId: f.project.projectId,
    advanced: { workspaceFork: true, parentTaskId: "child" }
  });
  assert.equal(second.body.task.contextPreparation.status, "ready");
  assert.equal(
    await readFile(join(second.body.task.executionWorkspaceRoot, "draft.txt"), "utf8"),
    "child edit"
  );
  const restarted = new LocalWorkspaceStore(child.workspaceRoot);
  assert.equal((await restarted.readTask("child")).projectDirectory, child.projectDirectory);
  assert.equal(
    (await f.ports.directory.globalTaskPayload()).tasks.find((task) => task.taskId === "child").workspaceRoot,
    child.projectDirectory
  );
});

test("HTTP preparation failure retains task and workspace, explicit same-request retry resumes without copying twice", async (t) => {
  const f = await fixture(t);
  const request = {
    taskId: "failure",
    requestId: "failure-request",
    goal: "Retry",
    projectId: f.project.projectId,
    advanced: { parentTaskId: "parent", workspaceFork: true, context: { sourceTaskIds: ["parent"] } }
  };
  f.fail(true);
  const failed = await f.post(request);
  assert.equal(failed.body.task.contextPreparation.status, "failed");
  assert.doesNotMatch(JSON.stringify(failed.body), /private-model-detail/);
  const workspace = failed.body.task.executionWorkspaceRoot;
  f.fail(false);
  const ready = await f.post(request);
  assert.equal(ready.body.task.contextPreparation.status, "ready");
  assert.equal(ready.body.task.executionWorkspaceRoot, workspace);
  assert.equal((await readdir(f.ports.forkDirectory)).length, 1);
  const conflict = await f.post({ ...request, goal: "changed" });
  assert.equal(conflict.status, 409);
  const invalid = await f.post({ ...request, taskId: "bad", advanced: { context: { sourceTaskIds: [] } } });
  assert.equal(invalid.status, 400);
});
