import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionImportUpgradeService } from "../dist/src/dashboard/session-import-upgrade-service.js";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cowork-upgrade-service-")));
  assert.ok(root.startsWith((await realpath(tmpdir())) + "/") && root.includes("/cowork-upgrade-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "task-import-test";
  const directory = join(root, id, "sessions/main/pi");
  await mkdir(directory, { recursive: true });
  const session = join(directory, "source.jsonl");
  await writeFile(session, "original");
  await writeFile(
    join(root, id, "sessions/main/selected-session.json"),
    JSON.stringify({ version: 1, taskId: id, sessionFile: session })
  );
  await mkdir(join(root, id, "imports/codex"), { recursive: true });
  await writeFile(join(root, id, "imports/codex/manifest.json"), "{}");
  const order = [];
  const ports = {
    directory: {
      locateTask: async () => ({ workspaceRoot: root, task: { status: "failed" } }),
      withTaskProjectLock: async (_id, action) => {
        order.push("project-enter");
        try {
          return await action();
        } finally {
          order.push("project-exit");
        }
      }
    },
    withIdleProjectTasks: async (_ids, action) => {
      order.push("idle-enter");
      try {
        return await action();
      } finally {
        order.push("idle-exit");
      }
    }
  };
  return { root, id, session, order, ports };
}

test("upgrade inspection is read-only and refuses malformed mutation identity", async (t) => {
  const f = await fixture(t);
  const service = createSessionImportUpgradeService(f.ports);
  const request = await service.inspect(f.id);
  assert.equal(request.expectedSessionFile, f.session);
  assert.match(request.expectedSessionSha256, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(f.session, "utf8"), "original");
  assert.deepEqual(f.order, []);
  await assert.rejects(service.upgrade(f.id, { ...request, requestId: "bad" }), /无效的升级/);
  assert.deepEqual(f.order, []);
});

test("upgrade mutation uses project then idle admission and never changes busy Tasks", async (t) => {
  const f = await fixture(t);
  f.ports.directory.locateTask = async () => ({ workspaceRoot: f.root, task: { status: "running" } });
  const service = createSessionImportUpgradeService(f.ports);
  const request = await service.inspect(f.id);
  await assert.rejects(service.upgrade(f.id, { ...request, requestId: "guarded-request-1" }), /停止会话/);
  assert.deepEqual(f.order, ["project-enter", "idle-enter", "idle-exit", "project-exit"]);
  assert.equal(await readFile(f.session, "utf8"), "original");
});
