import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, rm, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { selectMainSession } from "../dist/src/runtime/main-session-selection.js";
import { createWorkspaceDirectory } from "../dist/src/dashboard/workspace-directory.js";
import { createTaskCreationService } from "../dist/src/dashboard/task-creation-service.js";
import { beginProjectExecution } from "../dist/src/workspace/project-execution.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cowork-create-races-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = join(root, "project");
  await mkdir(projectRoot);
  await writeFile(join(projectRoot, "source.txt"), "unchanged");
  const directory = createWorkspaceDirectory(
    join(root, "storage"),
    join(root, "data", "workspaces.json"),
    () => undefined
  );
  const project = await directory.createProject({ projectName: "Fixture", projectDirectory: projectRoot });
  const ports = {
    directory,
    forkDirectory: join(root, "forks"),
    model: async () => {
      throw new Error("no model allowed");
    }
  };
  const request = {
    taskId: "target",
    requestId: "request-a",
    projectId: project.projectId,
    goal: "new",
    advanced: {}
  };
  return { root, directory, ports, request, service: createTaskCreationService(ports) };
}

test("different operation identities cannot adopt one target, including after cold ready replay", async (t) => {
  const f = await fixture(t);
  const results = await Promise.allSettled([
    f.service.create(f.request),
    f.service.create({ ...f.request, requestId: "request-b" })
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.equal(rejected.reason.status, 409);
  const winner = results[0].status === "fulfilled" ? f.request : { ...f.request, requestId: "request-b" };
  const cold = createTaskCreationService(f.ports);
  assert.equal((await cold.create(winner)).contextPreparation.status, "ready");
  await assert.rejects(cold.create({ ...winner, requestId: "new-owner" }), (error) => error.status === 409);
});

test("preparing task without this request journal cannot be adopted", async (t) => {
  const f = await fixture(t);
  await f.directory.createProjectTask("target", f.request.projectId, {
    goal: "original",
    contextPreparation: { status: "preparing" }
  });
  await assert.rejects(f.service.create(f.request), (error) => error.status === 409);
  assert.equal((await f.directory.locateTask("target")).task.goal, "original");
});

test("owner and request journal recover the task-created crash gap without duplicate task", async (t) => {
  const f = await fixture(t);
  await f.service.create(f.request);
  const op = join(
    f.root,
    "data",
    "task-creations",
    createHash("sha256").update(f.request.requestId).digest("hex") + ".json"
  );
  const journal = JSON.parse(await readFile(op, "utf8"));
  delete journal.created;
  delete journal.ready;
  await writeFile(op, JSON.stringify(journal));
  const location = await f.directory.locateTask("target");
  await location.store.updateTask("target", { contextPreparation: { status: "preparing" } });
  assert.equal(
    (await createTaskCreationService(f.ports).create(f.request)).contextPreparation.status,
    "ready"
  );
  await assert.rejects(
    f.service.create({ ...f.request, requestId: "impostor" }),
    (error) => error.status === 409
  );
});

test("source siblings with a live execution lease prevent a workspace fork", async (t) => {
  const f = await fixture(t);
  await f.directory.createProjectTask("source", f.request.projectId, { goal: "source" });
  await f.directory.createProjectTask("sibling", f.request.projectId, { goal: "sibling" });
  const sibling = await f.directory.locateTask("sibling");
  const lease = await beginProjectExecution(sibling.workspaceRoot, "sibling");
  try {
    const result = await f.service.create({
      ...f.request,
      advanced: { workspaceFork: true, parentTaskId: "source" }
    });
    assert.equal(result.contextPreparation.status, "failed");
    assert.equal(result.executionWorkspaceRoot, undefined);
    assert.deepEqual(await readdir(f.ports.forkDirectory).catch(() => []), []);
  } finally {
    await lease.release();
  }
});

test("copy admission holds source project lock and does not hold it during unrelated work", async (t) => {
  const f = await fixture(t);
  await f.directory.createProjectTask("source", f.request.projectId, { goal: "source" });
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  let admitted;
  const entered = new Promise((resolve) => {
    admitted = resolve;
  });
  f.ports.withIdleProjectTasks = async (ids, copy) => {
    assert.ok(ids.includes("source"));
    admitted();
    await barrier;
    return copy();
  };
  const creating = f.service.create({
    ...f.request,
    advanced: { workspaceFork: true, parentTaskId: "source" }
  });
  await entered;
  let started = false;
  const launch = f.directory.withTaskProjectLock("source", async () => {
    started = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(started, false);
  release();
  const result = await creating;
  await launch;
  assert.equal(started, true);
  assert.equal(result.contextPreparation.status, "ready");
  assert.equal(await readFile(join(result.executionWorkspaceRoot, "source.txt"), "utf8"), "unchanged");
});

test("ready context persists its identity and cold replay rejects a missing prepared pointer", async (t) => {
  const f = await fixture(t);
  await f.directory.createProjectTask("source", f.request.projectId, { goal: "source" });
  const source = await f.directory.locateTask("source");
  const pi = join(source.workspaceRoot, "source", "sessions", "main", "pi");
  await mkdir(pi, { recursive: true });
  const session = SessionManager.create(source.projectDirectory, pi);
  session.appendMessage({ role: "user", content: "Source convention", timestamp: 1 });
  await writeFile(
    session.getSessionFile(),
    [session.getHeader(), ...session.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n"
  );
  await selectMainSession(source.workspaceRoot, "source", session.getSessionFile());
  let calls = 0;
  f.ports.model = async () => ({
    model: { id: "fixture", api: "openai-completions", provider: "fixture" },
    streams: {
      streamSimple: () =>
        (async function* () {
          calls++;
          yield {
            type: "done",
            message: { stopReason: "stop", content: [{ type: "text", text: "Selected source background" }] }
          };
        })()
    }
  });
  const request = { ...f.request, advanced: { context: { sourceTaskIds: ["source"] } } };
  const result = await f.service.create(request);
  assert.equal(result.contextPreparation.status, "ready");
  assert.match(result.contextPreparation.contextId, /^[a-f0-9-]{36}$/);
  assert.equal(
    (await createTaskCreationService(f.ports).create(request)).contextPreparation.contextId,
    result.contextPreparation.contextId
  );
  const target = await f.directory.locateTask("target");
  const pointer = join(target.workspaceRoot, "target", "context-preparation", "prepared.json");
  await rm(pointer);
  await assert.rejects(createTaskCreationService(f.ports).create(request), (error) => error.status === 409);
  assert.equal(calls, 1);
});

test(
  "SIGKILL during workspace copy reuses the journaled allocation on cold retry",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    for (let i = 0; i < 1800; i++) await writeFile(join(f.root, "project", `file-${i}.txt`), `original-${i}`);
    const request = { ...f.request, advanced: { workspaceFork: true } };
    const program = [
      'import { createWorkspaceDirectory } from "./dist/src/dashboard/workspace-directory.js";',
      'import { createTaskCreationService } from "./dist/src/dashboard/task-creation-service.js";',
      `const directory = createWorkspaceDirectory(${JSON.stringify(join(f.root, "storage"))}, ${JSON.stringify(join(f.root, "data", "workspaces.json"))}, () => undefined);`,
      `await createTaskCreationService({ directory, forkDirectory: ${JSON.stringify(f.ports.forkDirectory)}, model: async () => { throw new Error("no model"); } }).create(${JSON.stringify(request)});`
    ].join("\n");
    const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (data) => (stderr += data));
    const exited = once(child, "exit");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    });
    const op = join(
      f.root,
      "data",
      "task-creations",
      createHash("sha256").update(request.requestId).digest("hex") + ".json"
    );
    let allocation;
    let copiedCount = 0;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      try {
        allocation = JSON.parse(await readFile(op, "utf8")).fork;
        if (allocation) copiedCount = (await readdir(join(allocation.directory, "workspace"))).length;
        if (copiedCount > 0 && copiedCount < 1801) break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await delay(2);
    }
    assert.ok(
      allocation && copiedCount > 0 && copiedCount < 1801,
      `must kill a real incomplete copy, got ${copiedCount}; ${stderr}`
    );
    child.kill("SIGKILL");
    assert.equal((await exited)[1], "SIGKILL");
    const resumed = await createTaskCreationService(f.ports).create(request);
    assert.equal(resumed.contextPreparation.status, "ready");
    assert.equal(resumed.executionWorkspaceRoot, join(allocation.directory, "workspace"));
    assert.deepEqual(await readdir(f.ports.forkDirectory), [allocation.directory.split("/").at(-1)]);
    assert.equal((await readdir(resumed.executionWorkspaceRoot)).length, 1801);
    assert.equal(
      await readFile(join(resumed.executionWorkspaceRoot, "file-1799.txt"), "utf8"),
      "original-1799"
    );
    assert.equal(await readFile(join(f.root, "project", "source.txt"), "utf8"), "unchanged");
    const journal = JSON.parse(await readFile(op, "utf8"));
    assert.deepEqual(journal.fork, allocation);
    assert.equal(journal.ready, true);
  }
);
