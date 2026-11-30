import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createDashboardHandler } from "../dist/src/dashboard/routes.js";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceDirectory } from "../dist/src/dashboard/workspace-directory.js";
import { createTaskCompactionService } from "../dist/src/dashboard/task-compaction-service.js";
import {
  compactExplicitSource,
  splitCompactionText
} from "../dist/src/runtime/session-import/explicit-compaction.js";
import { readConstructedTaskContext } from "../dist/src/runtime/task-context-construction.js";
import { createCoworkModel } from "../dist/src/runtime/model-profile.js";
import { createModelStreams } from "../dist/src/runtime/model-provider.js";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

async function fixture(t, api = "openai-completions") {
  const root = await mkdtemp(join(tmpdir(), "cowork-explicit-copy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = join(root, "project");
  await mkdir(projectRoot);
  const directory = createWorkspaceDirectory(
    join(root, "storage"),
    join(root, "data", "workspaces.json"),
    () => undefined
  );
  const project = await directory.createProject({ projectName: "Fixture", projectDirectory: projectRoot });
  await directory.createProjectTask("parent", project.projectId, { goal: "Original" });
  const parent = await directory.locateTask("parent");
  let calls = 0,
    admitted = false,
    captures = 0,
    failAt = 0;
  const bodies = [];
  const provider = await modelProtocolFixture(api, async (body) => {
    calls++;
    assert.equal(admitted, false, "source admission released before model I/O");
    assert.equal(body.tools?.length ?? 0, 0);
    bodies.push(JSON.stringify(body));
    if (calls === failAt) return { text: "" };
    return {
      text: "LOSSY summary: exact /repo/code.ts identifier KEEP; prescribed != measured; unresolved latest prompt."
    };
  });
  t.after(() => provider.close());
  const source = {
    taskId: "parent",
    projectId: project.projectId,
    revision: "immutable-1",
    content: "用户约束 KEEP /repo/code.ts\n".repeat(12000) + "LATEST_PROMPT"
  };
  const ports = {
    directory,
    withIdleProjectTasks: async (_ids, action) => {
      admitted = true;
      try {
        return await action();
      } finally {
        admitted = false;
      }
    },
    readSource: async () => {
      captures++;
      return structuredClone(source);
    },
    model: async () => ({
      model: {
        ...createCoworkModel({
          api,
          baseUrl: provider.baseUrl,
          model: "protocol-fixture",
          supportsImages: true
        }),
        contextWindow: 32768
      },
      streams: createModelStreams(api),
      options: { apiKey: "fixture-only" }
    })
  };
  return {
    root,
    directory,
    parent,
    source,
    ports,
    bodies,
    calls: () => calls,
    captures: () => captures,
    failNext: (at) => {
      failAt = at;
    }
  };
}

for (const api of ["openai-completions", "openai-responses"])
  test(`${api}: explicit lossy copy is bounded, independent and durably idempotent`, async (t) => {
    const f = await fixture(t, api);
    const sourceTaskFile = join(f.parent.workspaceRoot, "parent", "task.json");
    const before = await readFile(sourceTaskFile);
    const request = { taskId: "copy", requestId: randomUUID(), confirmLossy: true };
    const service = createTaskCompactionService(f.ports);
    await assert.rejects(service.create("parent", { ...request, confirmLossy: false }));
    assert.equal(f.calls(), 0);
    const result = await service.create("parent", request);
    assert.equal(result.contextPreparation.status, "ready");
    assert.ok(f.calls() > 10, "large source uses multiple map and reduce calls");
    for (const body of f.bodies) assert.ok(Buffer.byteLength(body) < 20000, "bounded real provider request");
    assert.ok(f.bodies.some((body) => body.includes("LATEST_PROMPT")));
    assert.deepEqual(await readFile(sourceTaskFile), before);
    const target = await f.directory.locateTask("copy");
    const targetRoot = join(target.workspaceRoot, "copy");
    const prepared = await readConstructedTaskContext(targetRoot);
    assert.match(prepared.text, /LOSSY/);
    assert.ok(Buffer.byteLength(prepared.text) <= 16384);
    assert.equal(target.task.executionWorkspaceRoot, f.parent.projectDirectory);
    const snapshot = JSON.parse(
      await readFile(join(targetRoot, "explicit-compaction", "source.json"), "utf8")
    );
    assert.equal(snapshot.source.content, f.source.content);
    assert.deepEqual(await readdir(join(targetRoot, "runs")).catch(() => []), []);
    const calls = f.calls();
    f.source.content = "changed later";
    await createTaskCompactionService(f.ports).create("parent", request);
    assert.equal(f.calls(), calls);
    assert.equal(f.captures(), 1);
    await assert.rejects(service.create("parent", { ...request, requestId: randomUUID() }), /身份/);
  });

test("failed preparation resumes immutable snapshot and completed chunks; corrupt snapshot fails closed", async (t) => {
  const f = await fixture(t);
  f.failNext(2);
  const request = { taskId: "copy", requestId: randomUUID(), confirmLossy: true };
  assert.equal(
    (await createTaskCompactionService(f.ports).create("parent", request)).contextPreparation.status,
    "failed"
  );
  assert.equal(f.calls(), 2);
  f.source.content = "must never recapture";
  const ready = await createTaskCompactionService(f.ports).create("parent", request);
  assert.equal(ready.contextPreparation.status, "ready");
  assert.equal(f.captures(), 1);
  assert.equal(f.bodies.filter((body) => body.includes("LATEST_PROMPT")).length, 1);
  const operationRoot = join(f.root, "data", "task-compactions");
  const operation = (await readdir(operationRoot)).find(
    (name) => !name.startsWith("task-") && name.endsWith(".json")
  );
  const file = join(operationRoot, operation);
  const journal = JSON.parse(await readFile(file, "utf8"));
  journal.source.content = "tampered";
  await writeFile(file, JSON.stringify(journal));
  await assert.rejects(createTaskCompactionService(f.ports).create("parent", request), /快照损坏/);
});

async function clearJournalReady(f) {
  const root = join(f.root, "data", "task-compactions");
  const name = (await readdir(root)).find((name) => !name.startsWith("task-") && name.endsWith(".json"));
  const file = join(root, name);
  const journal = JSON.parse(await readFile(file, "utf8"));
  journal.ready = false;
  await writeFile(file, JSON.stringify(journal));
  return file;
}

test("cold replay reconciles published ready queue even after target starts running without writes or model", async (t) => {
  const f = await fixture(t);
  const request = { taskId: "copy", requestId: randomUUID(), confirmLossy: true };
  await createTaskCompactionService(f.ports).create("parent", request);
  const journalFile = await clearJournalReady(f);
  const target = await f.directory.locateTask("copy");
  const taskRoot = join(target.workspaceRoot, "copy");
  const taskFile = join(taskRoot, "task.json");
  const metadata = JSON.parse(await readFile(taskFile, "utf8"));
  metadata.status = "running";
  await writeFile(taskFile, JSON.stringify(metadata));
  const before = await readFile(taskFile);
  const snapshotBefore = await readFile(join(taskRoot, "explicit-compaction", "source.json"));
  const prepared = await readConstructedTaskContext(taskRoot);
  const queueBefore = await readFile(prepared.path);
  f.ports.model = async () => {
    throw new Error("must not reselect model after publish");
  };
  f.ports.withIdleProjectTasks = async () => {
    throw new Error("running ready target must not be readmitted");
  };
  const calls = f.calls();
  const result = await createTaskCompactionService(f.ports).create("parent", request);
  assert.equal(result.status, "running");
  assert.equal(result.contextPreparation.status, "ready");
  assert.equal(JSON.parse(await readFile(journalFile, "utf8")).ready, true);
  assert.deepEqual(await readFile(taskFile), before);
  assert.deepEqual(await readFile(join(taskRoot, "explicit-compaction", "source.json")), snapshotBefore);
  assert.deepEqual(await readFile(prepared.path), queueBefore);
  assert.equal(f.calls(), calls);
  for (const corrupt of [join(taskRoot, "explicit-compaction", "source.json"), prepared.path]) {
    await clearJournalReady(f);
    const good = await readFile(corrupt);
    await writeFile(corrupt, "invalid json");
    await assert.rejects(createTaskCompactionService(f.ports).create("parent", request), { status: 409 });
    assert.deepEqual(await readFile(taskFile), before);
    assert.equal(f.calls(), calls);
    await writeFile(corrupt, good);
  }
});

test("nonready running target is rejected before changing preparation or calling model", async (t) => {
  const f = await fixture(t);
  f.failNext(2);
  const request = { taskId: "copy", requestId: randomUUID(), confirmLossy: true };
  await createTaskCompactionService(f.ports).create("parent", request);
  const target = await f.directory.locateTask("copy");
  const taskFile = join(target.workspaceRoot, "copy", "task.json");
  const metadata = JSON.parse(await readFile(taskFile, "utf8"));
  metadata.status = "running";
  await writeFile(taskFile, JSON.stringify(metadata));
  const before = await readFile(taskFile);
  const calls = f.calls();
  f.ports.model = async () => {
    throw new Error("must not call model for busy target");
  };
  await assert.rejects(createTaskCompactionService(f.ports).create("parent", request), { status: 409 });
  assert.deepEqual(await readFile(taskFile), before);
  assert.equal(f.calls(), calls);
});

test("cold retry never adopts an unrelated preparing task created after capture", async (t) => {
  const f = await fixture(t);
  const create = f.directory.createProjectTask;
  f.directory.createProjectTask = async () => {
    throw new Error("simulated creation interruption");
  };
  const request = { taskId: "collision", requestId: randomUUID(), confirmLossy: true };
  await assert.rejects(createTaskCompactionService(f.ports).create("parent", request), /interruption/);
  f.directory.createProjectTask = create;
  await create("collision", f.source.projectId, {
    goal: "unrelated",
    contextPreparation: { status: "preparing" }
  });
  await assert.rejects(createTaskCompactionService(f.ports).create("parent", request), /身份冲突/);
  const target = await f.directory.locateTask("collision");
  assert.equal(target.task.goal, "unrelated");
  assert.equal(f.calls(), 0);
});

test("production HTTP compact-copy route enforces boundary and confirmation then returns independent ready task", async (t) => {
  const f = await fixture(t);
  let handler;
  const server = createServer((request, response) => {
    void handler(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  handler = createDashboardHandler({
    ...f.directory,
    dashboardUrl: base,
    workspaceRoot: () => f.parent.workspaceRoot,
    taskCompaction: createTaskCompactionService(f.ports)
  });
  const request = { taskId: "http-copy", requestId: randomUUID(), confirmLossy: true };
  const post = (body, extra = {}) =>
    fetch(`${base}/api/tasks/parent/compact-copy`, {
      method: "POST",
      headers: { "content-type": "application/json", ...extra },
      body: JSON.stringify(body)
    });
  assert.equal((await post(request, { origin: "https://attacker.invalid" })).status, 403);
  assert.equal((await post({ ...request, confirmLossy: false })).status, 400);
  assert.equal((await post({ ...request, model: "unapproved" })).status, 400);
  assert.equal((await post({ ...request, requestId: "not-uuid" })).status, 400);
  assert.equal(f.captures(), 0);
  assert.equal(f.calls(), 0);
  const response = await post(request, { origin: base });
  assert.equal(response.status, 201);
  const ready = await response.json();
  assert.equal(ready.taskId, "http-copy");
  assert.equal(ready.contextPreparation.status, "ready");
  assert.equal(ready.task, undefined, "DTO is direct TaskListItem, not wrapper");
  const calls = f.calls();
  const again = await post(request);
  assert.equal(again.status, 201);
  assert.equal((await again.json()).taskId, "http-copy");
  assert.equal(f.calls(), calls);
  assert.equal((await post({ ...request, requestId: randomUUID() })).status, 409);
});

test("busy admission rejects before capture/model/target creation", async (t) => {
  const f = await fixture(t);
  f.ports.withIdleProjectTasks = async () => {
    throw new Error("busy");
  };
  await assert.rejects(
    createTaskCompactionService(f.ports).create("parent", {
      taskId: "copy",
      requestId: randomUUID(),
      confirmLossy: true
    }),
    /busy/
  );
  assert.equal(f.captures(), 0);
  assert.equal(f.calls(), 0);
  await assert.rejects(f.directory.locateTask("copy"), /unknown task/);
});

for (const api of ["openai-completions", "openai-responses"])
  test(`${api}: each verified image is visible in exactly its attributed map chunk`, async (t) => {
    const f = await fixture(t, api);
    const image = {
      type: "image",
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFooAAAAASUVORK5CYII="
    };
    f.source.images = [
      { offset: 0, image },
      { offset: f.source.content.length - 1, image }
    ];
    const result = await createTaskCompactionService(f.ports).create("parent", {
      taskId: "image-copy",
      requestId: randomUUID(),
      confirmLossy: true
    });
    assert.equal(result.contextPreparation.status, "ready");
    assert.equal(f.bodies.filter((body) => body.includes(image.data)).length, 2);
  });

test("unsupported source images fail closed, preserving snapshot and original task", async (t) => {
  const f = await fixture(t);
  f.source.images = [{ offset: 0, image: { type: "image", mimeType: "image/webp", data: "YQ==" } }];
  const result = await createTaskCompactionService(f.ports).create("parent", {
    taskId: "unsupported",
    requestId: randomUUID(),
    confirmLossy: true
  });
  assert.equal(result.contextPreparation.status, "failed");
  assert.equal(f.calls(), 0);
  const target = await f.directory.locateTask("unsupported");
  assert.equal(await readConstructedTaskContext(join(target.workspaceRoot, "unsupported")), undefined);
});

test("truncated, tool-using, empty and oversized responses never publish a queue", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cowork-compaction-errors-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const responses = [
    { stopReason: "length", content: [{ type: "text", text: "partial" }] },
    { stopReason: "stop", content: [{ type: "toolCall", id: "x", name: "exec", arguments: {} }] },
    { stopReason: "stop", content: [{ type: "text", text: "" }] },
    { stopReason: "stop", content: [{ type: "text", text: "x".repeat(9000) }] }
  ];
  for (let index = 0; index < responses.length; index++) {
    const taskRoot = join(root, String(index));
    await assert.rejects(
      compactExplicitSource({
        taskRoot,
        source: { taskId: "source", projectId: "project", revision: "1", content: "Full source" },
        model: {
          model: {
            id: "fixture",
            provider: "fixture",
            api: "openai-completions",
            input: ["text"],
            contextWindow: 32768
          },
          options: { apiKey: "must-not-persist" },
          streams: {
            streamSimple: () =>
              (async function* () {
                yield { type: "done", message: responses[index] };
              })()
          }
        }
      })
    );
    assert.equal(await readConstructedTaskContext(taskRoot), undefined);
  }
});

test("Unicode chunk split includes every code point exactly once", () => {
  const text = "汉字🧪é".repeat(1000);
  const chunks = splitCompactionText(text, 127);
  assert.equal(chunks.map((chunk) => chunk.text).join(""), text);
  for (const chunk of chunks) assert.ok(Buffer.byteLength(chunk.text) <= 127);
});
