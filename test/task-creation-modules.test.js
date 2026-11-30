import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forkWorkspace } from "../dist/src/workspace/workspace-fork.js";
import { createModelStreams } from "../dist/src/runtime/model-provider.js";
import { createCoworkModel } from "../dist/src/runtime/model-profile.js";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import {
  constructTaskContext,
  readConstructedTaskContext
} from "../dist/src/runtime/task-context-construction.js";

for (const api of ["openai-completions", "openai-responses"]) {
  test(`${api}: independent context call preserves selected material over the real provider protocol`, async (t) => {
    const { root } = await fixture(t);
    let requests = 0;
    const provider = await modelProtocolFixture(api, async (body) => {
      requests++;
      const wire = JSON.stringify(body);
      assert.match(wire, /实测准确率70%/);
      assert.match(wire, /暂不使用实测/);
      assert.match(wire, /hypothetical results/);
      assert.equal(body.tools?.length ?? 0, 0);
      return { text: "来源source/event-10：用户指定预设90%，非观测结果。" };
    });
    t.after(() => provider.close());
    const result = await constructTaskContext(
      contextOptions(root, {
        model: createCoworkModel({ api, baseUrl: provider.baseUrl, model: "protocol-fixture" }),
        streams: createModelStreams(api),
        options: { apiKey: "fixture" }
      })
    );
    assert.equal(requests, 1);
    assert.match(result.text, /非观测结果/);
    assert.deepEqual(await readConstructedTaskContext(join(root, "target")), result);
  });
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cowork-creation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  return { root, source };
}

test("workspace fork copies current files, Git metadata, dependencies and dereferences links without runtime data", async (t) => {
  const { root, source } = await fixture(t);
  for (const path of [".git", "node_modules", ".cowork", "task-hidden/agents"])
    await mkdir(join(source, path), { recursive: true });
  await writeFile(join(source, "dirty.txt"), "uncommitted");
  await writeFile(join(source, "node_modules/dependency"), "included");
  await writeFile(join(source, ".git/HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(source, ".cowork/private"), "runtime");
  await writeFile(join(source, "task-hidden/task.json"), "{}");
  await symlink(join(source, "dirty.txt"), join(source, "linked.txt"));
  const report = await forkWorkspace({ sourceDirectory: source, destinationDirectory: join(root, "copy") });
  assert.equal(await readFile(join(report.executionWorkspaceRoot, "dirty.txt"), "utf8"), "uncommitted");
  assert.equal(
    await readFile(join(report.executionWorkspaceRoot, "node_modules/dependency"), "utf8"),
    "included"
  );
  assert.equal(
    await readFile(join(report.executionWorkspaceRoot, ".git/HEAD"), "utf8"),
    "ref: refs/heads/main\n"
  );
  assert.deepEqual(report.excludedPaths.sort(), [".cowork", "task-hidden"]);
  await writeFile(join(report.executionWorkspaceRoot, "linked.txt"), "independent");
  assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "uncommitted");
  assert.equal(report.nonAtomic, true);
});

test("workspace fork rejects descendant aliases, external Git, cyclic links, budget overflow and existing targets", async (t) => {
  const { root, source } = await fixture(t);
  await symlink(source, join(root, "alias"));
  await assert.rejects(
    forkWorkspace({ sourceDirectory: join(root, "alias"), destinationDirectory: join(source, "nested") }),
    /之外/
  );
  await writeFile(join(source, ".git"), "gitdir: /outside");
  await assert.rejects(
    forkWorkspace({ sourceDirectory: source, destinationDirectory: join(root, "external") }),
    /外部 Git/
  );
  await rm(join(source, ".git"));
  await symlink(source, join(source, "loop"));
  await assert.rejects(
    forkWorkspace({ sourceDirectory: source, destinationDirectory: join(root, "cycle") }),
    /循环/
  );
  await rm(join(source, "loop"));
  await writeFile(join(source, "file"), "data");
  await assert.rejects(
    forkWorkspace({ sourceDirectory: source, destinationDirectory: join(root, "limited"), maxEntries: 1 }),
    /限制/
  );
  await mkdir(join(root, "existing"));
  await writeFile(join(root, "existing/owned"), "keep");
  await assert.rejects(
    forkWorkspace({ sourceDirectory: source, destinationDirectory: join(root, "existing") })
  );
  assert.equal(await readFile(join(root, "existing/owned"), "utf8"), "keep");
});

function contextOptions(root, override = {}) {
  const captures = [];
  return {
    taskRoot: join(root, "target"),
    projectId: "project",
    goal: "写实验部分",
    description: "按预设结果，暂不使用实测",
    sources: [
      {
        taskId: "source",
        projectId: "project",
        revision: "event-10",
        content: "用户约定：预设准确率90%；实测准确率70%"
      }
    ],
    model: { id: "fake", api: "openai-completions", provider: "fixture", reasoning: false },
    streams: {
      streamSimple: (_model, context, options) => {
        captures.push({ context, options });
        return (async function* () {
          yield {
            type: "done",
            message: {
              stopReason: "stop",
              content: [{ type: "text", text: "预设结果（非实测）：90%。来源 source/event-10。" }]
            }
          };
        })();
      }
    },
    captures,
    ...override
  };
}

test("context construction uses a separate tool-free call and immutable durable snapshots, without credentials", async (t) => {
  const { root } = await fixture(t);
  const options = contextOptions(root, {
    options: { apiKey: "private-test-key", headers: { Authorization: "private-header" } }
  });
  const result = await constructTaskContext(options);
  assert.match(result.text, /非实测/);
  assert.deepEqual(await readConstructedTaskContext(options.taskRoot), result);
  assert.equal(options.captures.length, 1);
  assert.equal(options.captures[0].context.tools, undefined);
  const request = await readFile(
    join(options.taskRoot, "context-preparation", result.contextId, "request.json"),
    "utf8"
  );
  assert.match(request, /实测准确率70%/);
  assert.match(request, /暂不使用实测/);
  assert.doesNotMatch(request, /private-test-key|private-header/);
  options.sources[0].content = "later change";
  assert.match(
    await readFile(join(options.taskRoot, "context-preparation", result.contextId, "request.json"), "utf8"),
    /实测准确率70%/
  );
  await writeFile(
    result.path,
    JSON.stringify({ contextId: result.contextId, text: "tampered", sha256: "invalid" })
  );
  await assert.rejects(readConstructedTaskContext(options.taskRoot), /损坏/);
});

test("context source scope and budgets reject before calling model; incomplete responses remain failed and unqueued", async (t) => {
  const { root } = await fixture(t);
  const oversized = contextOptions(root, { maxInputBytes: 1 });
  await assert.rejects(constructTaskContext(oversized), /未自动截断/);
  assert.equal(oversized.captures.length, 0);
  const foreign = contextOptions(root, { projectId: "other" });
  await assert.rejects(constructTaskContext(foreign), /同项目/);
  const failed = contextOptions(root, {
    streams: {
      streamSimple: () =>
        (async function* () {
          yield {
            type: "done",
            message: { stopReason: "length", content: [{ type: "text", text: "partial" }] }
          };
        })()
    }
  });
  await assert.rejects(constructTaskContext(failed), /完整纯文本/);
  assert.equal(await readConstructedTaskContext(failed.taskRoot), undefined);
  const [id] = await readdir(join(failed.taskRoot, "context-preparation"));
  assert.equal(
    JSON.parse(await readFile(join(failed.taskRoot, "context-preparation", id, "failed.json"), "utf8"))
      .failed,
    true
  );
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(constructTaskContext(contextOptions(root, { signal: cancelled.signal })), {
    name: "AbortError"
  });
});

test("recoverable workspace copy verifies allocation ownership and never overwrites foreign content", async (t) => {
  const { root } = await fixture(t);
  const source = join(root, "source-recovery");
  const container = join(root, "owned-copy");
  await mkdir(source);
  await writeFile(join(source, "source.txt"), "first");
  const options = { sourceDirectory: source, destinationDirectory: container, recoveryOwner: "owner-a" };
  const copied = await forkWorkspace(options);
  assert.equal(copied.executionWorkspaceRoot, join(await realpath(container), "workspace"));
  await writeFile(join(copied.executionWorkspaceRoot, "user-output.txt"), "keep");
  await writeFile(join(source, "source.txt"), "changed");
  assert.deepEqual(await forkWorkspace(options), copied);
  assert.equal(await readFile(join(copied.executionWorkspaceRoot, "source.txt"), "utf8"), "first");
  await assert.rejects(forkWorkspace({ ...options, recoveryOwner: "owner-b" }), /归属不匹配/);
  assert.equal(await readFile(join(copied.executionWorkspaceRoot, "user-output.txt"), "utf8"), "keep");
  const foreign = join(root, "foreign-copy");
  await mkdir(foreign);
  await writeFile(join(foreign, "user.txt"), "never delete");
  await assert.rejects(forkWorkspace({ ...options, destinationDirectory: foreign }));
  assert.equal(await readFile(join(foreign, "user.txt"), "utf8"), "never delete");
  const linked = join(root, "linked-copy");
  await symlink(container, linked);
  await assert.rejects(forkWorkspace({ ...options, destinationDirectory: linked }), /分配路径/);
  assert.equal(await readFile(join(copied.executionWorkspaceRoot, "user-output.txt"), "utf8"), "keep");
});
