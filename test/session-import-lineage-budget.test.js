import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createSessionImportService } from "../dist/src/runtime/session-import/import-service.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { readMainSessionSelection } from "../dist/src/runtime/main-session-selection.js";

const parent = "01922222-2222-7222-8222-222222222222";
const child = "01933333-3333-7333-8333-333333333333";
const raw = (rows) => Buffer.from(rows.map(JSON.stringify).join("\n") + "\n");
const meta = (ordinal, id, extra = {}) => ({
  ordinal,
  type: "session_meta",
  payload: { id: "budget-thread", session_id: id, history_mode: "paginated", ...extra }
});
const message = (ordinal, text) => ({
  ordinal,
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }] }
});
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "import-lineage-budget-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codexRoot = join(root, "codex");
  const sessions = join(codexRoot, "sessions");
  await mkdir(sessions, { recursive: true });
  const prefix = [meta(0, parent), message(1, "inherited-" + "p".repeat(600))];
  const parentRaw = raw([...prefix, message(2, "archived but excluded")]);
  const childRaw = raw([
    meta(2, child, {
      history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: raw(prefix).length }
    }),
    message(3, "selected-" + "c".repeat(600))
  ]);
  const parentPath = join(sessions, `rollout-${parent}.jsonl`);
  const sourcePath = join(sessions, `rollout-${child}.jsonl`);
  await writeFile(parentPath, parentRaw);
  await writeFile(sourcePath, childRaw);
  const workspaceRoot = join(root, "workspace");
  const maxSourceBytes = Math.max(parentRaw.length, childRaw.length);
  const maxLineageBytes = parentRaw.length + childRaw.length;
  const options = { workspaceRoot, maxSourceBytes, maxLineageBytes };
  const preview = (service) =>
    service.preview({
      sourcePath,
      scope: { kind: "file", path: sourcePath },
      selfContained: true,
      codexRoot
    });
  return { root, workspaceRoot, sourcePath, parentRaw, childRaw, options, preview };
}

test("separate lineage budget imports files individually within source cap, archives every exact object and reopens idempotently without a Run", async (t) => {
  const f = await fixture(t);
  const service = createSessionImportService(f.options);
  const p = await f.preview(service);
  assert.equal(p.status, "supported", JSON.stringify(p.blockers));
  assert.ok(p.bytes > f.options.maxSourceBytes);
  assert.ok(
    p.bytes < f.parentRaw.length + f.childRaw.length,
    "preview bytes describe the selected flattened prefix"
  );
  const prepared = await service.prepare({
    ...p,
    api: "openai-responses",
    metadata: { goal: "Budget regression" }
  });
  const committed = await service.commit(prepared.importId);
  assert.equal(committed.state, "committed");
  const archive = join(f.workspaceRoot, committed.taskId, "imports", "codex");
  const lineage = JSON.parse(await readFile(join(archive, "lineage.json"), "utf8"));
  assert.equal(lineage.objects.length, 2);
  for (const [index, expected] of [f.parentRaw, f.childRaw].entries()) {
    const object = lineage.objects[index];
    assert.equal(object.sha256, createHash("sha256").update(expected).digest("hex"));
    assert.deepEqual(await readFile(join(archive, "objects", object.archiveName)), expected);
  }
  const flattened = await readFile(join(archive, "source.jsonl"), "utf8");
  assert.ok(
    Buffer.byteLength(flattened) > f.options.maxSourceBytes,
    "flattened parsing uses the lineage budget too"
  );
  assert.ok(flattened.includes("inherited-"));
  assert.ok(flattened.includes("selected-"));
  assert.ok(!flattened.includes("archived but excluded"));
  const selection = await readMainSessionSelection(f.workspaceRoot, committed.taskId);
  const cold = SessionManager.open(selection.sessionFile);
  assert.ok(JSON.stringify(cold.buildSessionContext().messages).includes("inherited-"));
  cold.appendMessage({ role: "user", content: "later continuation", timestamp: Date.now() });
  const reopened = createSessionImportService(f.options);
  assert.equal((await reopened.commit(prepared.importId)).taskId, committed.taskId);
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 1);
  assert.deepEqual(await readdir(join(f.workspaceRoot, committed.taskId, "runs")), []);
});

test("service enforces aggregate lineage raw cap independently of each physical file", async (t) => {
  const f = await fixture(t);
  const service = createSessionImportService({
    ...f.options,
    maxLineageBytes: f.options.maxLineageBytes - 1
  });
  await assert.rejects(
    f.preview(service),
    (error) =>
      error.code === "cap" &&
      error.message.includes(
        `lineage raw limit: actual ${f.options.maxLineageBytes} bytes exceeds allowed ${f.options.maxLineageBytes - 1} bytes`
      )
  );
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 0);
});

test("service keeps the physical source cap even when lineage budget allows more", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.preview(createSessionImportService({ ...f.options, maxSourceBytes: f.childRaw.length - 1 })),
    /byte limit/
  );
});

test("legacy snapshots still use source cap, not the larger lineage budget", async (t) => {
  const f = await fixture(t);
  const legacy = raw([
    { type: "session_meta", payload: { id: "legacy" } },
    {
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "x".repeat(1500) }] }
    }
  ]);
  await writeFile(f.sourcePath, legacy);
  await assert.rejects(
    f.preview(createSessionImportService({ ...f.options, maxSourceBytes: legacy.length - 1 })),
    /byte limit/
  );
  const p = await f.preview(
    createSessionImportService({ ...f.options, maxSourceBytes: legacy.length, maxLineageBytes: 1 })
  );
  assert.equal(p.status, "supported", JSON.stringify(p.blockers));
});

test("source and lineage service options are positive safe integers capped at 256 MiB", () => {
  for (const key of ["maxSourceBytes", "maxLineageBytes"]) {
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 256 * 1024 * 1024 + 1]) {
      assert.throws(
        () => createSessionImportService({ workspaceRoot: "/unused-budget-test", [key]: value }),
        /Invalid .* byte limit/
      );
    }
    for (const value of [1, 256 * 1024 * 1024]) {
      assert.doesNotThrow(() =>
        createSessionImportService({ workspaceRoot: "/unused-budget-test", [key]: value })
      );
    }
  }
});
