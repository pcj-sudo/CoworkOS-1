import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, realpath, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { acquireCodexLineage } from "../dist/src/runtime/session-import/codex-lineage.js";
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
  return { root, workspaceRoot, codexRoot, sourcePath, parentRaw, childRaw, options, preview };
}

const privateSource = (f, preview) =>
  join(f.workspaceRoot, ".session-imports", "sources", preview.sourceHandle);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const prepare = (service, preview) =>
  service.prepare({ ...preview, api: "openai-responses", metadata: { goal: "Budget regression" } });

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
  const source = privateSource(f, p);
  const acquisition = JSON.parse(await readFile(join(source, "acquisition.json"), "utf8"));
  assert.equal(acquisition.version, 2);
  assert.equal(acquisition.raw, undefined);
  assert.equal(acquisition.selectedRaw, undefined);
  assert.equal(acquisition.records, undefined);
  for (const expected of [f.parentRaw, f.childRaw]) {
    assert.deepEqual(await readFile(join(source, "objects", sha256(expected) + ".raw")), expected);
  }
  const prepared = await prepare(service, p);
  const committed = await service.commit(prepared.importId);
  assert.equal(committed.state, "committed");
  const archive = join(f.workspaceRoot, committed.taskId, "imports", "codex");
  const lineage = JSON.parse(await readFile(join(archive, "lineage.json"), "utf8"));
  assert.equal(lineage.objects.length, 2);
  for (const [index, expected] of [f.parentRaw, f.childRaw].entries()) {
    const object = lineage.objects[index];
    assert.equal(object.sha256, sha256(expected));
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

test("a byte-identical standalone rollout reuses the private snapshot and still publishes the exact original", async (t) => {
  const f = await fixture(t);
  const standalone = raw([meta(0, child), message(1, "standalone")]);
  await writeFile(f.sourcePath, standalone);
  const service = createSessionImportService(f.options);
  const preview = await f.preview(service);
  const source = privateSource(f, preview);
  assert.deepEqual((await readdir(source)).sort(), ["acquisition.json", "snapshot.jsonl", "source.json"]);
  const prepared = await prepare(service, preview);
  const committed = await service.commit(prepared.importId);
  const archive = join(f.workspaceRoot, committed.taskId, "imports", "codex");
  assert.deepEqual(await readFile(join(archive, "objects", "0-" + sha256(standalone) + ".raw")), standalone);
});

test("a prepared import rejects private object or snapshot corruption before publishing and can retry", async (t) => {
  const f = await fixture(t);
  const service = createSessionImportService(f.options);
  const preview = await f.preview(service);
  const prepared = await prepare(service, preview);
  const source = privateSource(f, preview);
  const reopened = createSessionImportService(f.options);
  for (const file of [
    join(source, "objects", sha256(f.parentRaw) + ".raw"),
    join(source, "snapshot.jsonl")
  ]) {
    const original = await readFile(file);
    const damaged = Buffer.from(original);
    damaged[0] ^= 1;
    await writeFile(file, damaged);
    await assert.rejects(reopened.commit(prepared.importId), /archive failed integrity validation/);
    assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 0);
    await writeFile(file, original);
  }
  assert.equal((await reopened.commit(prepared.importId)).state, "committed");
});

test("a pending import using an older Base64 acquisition and monolithic plan can commit after restart", async (t) => {
  const f = await fixture(t);
  const service = createSessionImportService(f.options);
  const preview = await f.preview(service);
  const prepared = await prepare(service, preview);
  const source = privateSource(f, preview);
  const old = await acquireCodexLineage({ sourcePath: f.sourcePath, codexRoot: f.codexRoot });
  await writeFile(
    join(source, "acquisition.json"),
    JSON.stringify({
      ...old,
      raw: old.raw.toString("base64"),
      selectedRaw: old.selectedRaw.toString("base64"),
      objects: old.objects.map((object) => ({ ...object, raw: object.raw.toString("base64") }))
    })
  );
  await rm(join(source, "objects"), { recursive: true, force: true });
  const operation = join(f.workspaceRoot, ".session-imports", "operations", prepared.importId);
  const { metadata, manifest } = JSON.parse(await readFile(join(operation, "plan.json"), "utf8"));
  const persistedManifest = JSON.parse(await readFile(join(operation, "manifest.json"), "utf8"));
  delete persistedManifest.recordsFormat;
  await writeFile(join(operation, "manifest.json"), JSON.stringify(persistedManifest));
  const messages = JSON.parse(await readFile(join(operation, "messages.json"), "utf8"));
  const records = JSON.parse(await readFile(join(operation, "records.json"), "utf8"));
  await writeFile(join(operation, "plan.json"), JSON.stringify({ metadata, manifest, messages, records }));
  await rm(join(operation, "messages.json"));
  await rm(join(operation, "records.json"));
  const committed = await createSessionImportService(f.options).commit(prepared.importId);
  assert.equal(committed.state, "committed");
  const archive = join(f.workspaceRoot, committed.taskId, "imports", "codex");
  assert.deepEqual(
    await readFile(join(archive, "objects", "0-" + sha256(f.parentRaw) + ".raw")),
    f.parentRaw
  );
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

test("source and lineage service options are positive safe integers with independent caps", () => {
  const limits = { maxSourceBytes: 512 * 1024 * 1024, maxLineageBytes: 1024 * 1024 * 1024 };
  for (const [key, cap] of Object.entries(limits)) {
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, cap + 1]) {
      assert.throws(
        () => createSessionImportService({ workspaceRoot: "/unused-budget-test", [key]: value }),
        /Invalid .* byte limit/
      );
    }
    for (const value of [1, cap]) {
      assert.doesNotThrow(() =>
        createSessionImportService({ workspaceRoot: "/unused-budget-test", [key]: value })
      );
    }
  }
});

test("default service rejects a source one byte above 512 MiB before taking a snapshot", async (t) => {
  const f = await fixture(t);
  const cap = 512 * 1024 * 1024;
  await truncate(f.sourcePath, cap + 1);
  await assert.rejects(
    f.preview(createSessionImportService({ workspaceRoot: f.workspaceRoot })),
    new RegExp(`${cap + 1} bytes exceeds allowed ${cap} bytes`)
  );
  assert.deepEqual(await readdir(join(f.workspaceRoot, ".session-imports")), []);
});
