import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startDashboard } from "./dashboard-fixture.mjs";

const thread = "01911111-1111-7111-8111-111111111111";
const parent = "01922222-2222-7222-8222-222222222222";
const child = "01933333-3333-7333-8333-333333333333";
const row = (ordinal, type, payload) => ({ timestamp: "2026-11-20T00:00:00Z", ordinal, type, payload });
const message = (ordinal, text, role = "user") =>
  row(ordinal, "response_item", {
    type: "message",
    role,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }]
  });
const raw = (rows) => Buffer.from(rows.map(JSON.stringify).join("\n") + "\n");

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-new-format-api-")));
  const codexHome = join(root, "codex");
  const sessions = join(codexHome, "sessions", "2026", "11", "20");
  const cwd = join(root, "project");
  await mkdir(sessions, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const dbPath = join(codexHome, "state_5.sqlite");
  const database = new DatabaseSync(dbPath);
  database.exec(
    "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)"
  );
  database.close();
  const selectCurrent = (sourcePath) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        "INSERT INTO threads (id, rollout_path) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET rollout_path=excluded.rollout_path"
      ).run(thread, sourcePath);
    } finally {
      db.close();
    }
  };
  const dashboard = await startDashboard({ defaultProject: false, env: { CODEX_HOME: codexHome } });
  t.after(async () => {
    await dashboard.stop();
    await rm(root, { recursive: true, force: true });
  });
  async function call(path, body) {
    const response = await fetch(
      dashboard.base + path,
      body === undefined
        ? undefined
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
    );
    return { status: response.status, payload: await response.json() };
  }
  const meta = (ordinal, rolloutId, extra = {}) =>
    row(ordinal, "session_meta", {
      id: thread,
      session_id: rolloutId,
      history_mode: "paginated",
      cli_version: "0.167.0-alpha.4.1",
      cwd,
      ...extra
    });
  const path = (rolloutId, compressed = false) =>
    join(sessions, `rollout-2026-11-20T00-00-00-${thread}_${rolloutId}.jsonl${compressed ? ".zst" : ""}`);
  const put = async (rolloutId, rows, compressed = false) => {
    const bytes = raw(rows);
    const sourcePath = path(rolloutId, compressed);
    const original = compressed
      ? Buffer.concat([zstdCompressSync(raw(rows.slice(0, 1))), zstdCompressSync(raw(rows.slice(1)))])
      : bytes;
    await writeFile(sourcePath, original);
    return { bytes, sourcePath, original };
  };
  async function preview(sourceId) {
    return call("/api/session-import/preview", { sourceId, consent: true });
  }
  async function prepare(p) {
    return call("/api/session-import/prepare", {
      sourceHandle: p.sourceHandle,
      revision: p.revision,
      expectedWorkspaceRoot: p.workspaceRoot,
      model: "new-format-fixture",
      api: "openai-responses",
      strategy: "T",
      projectAssignment: "source"
    });
  }
  return { root, codexHome, cwd, dashboard, call, meta, path, put, preview, prepare, selectCurrent };
}

test("paginated compressed lineage imports inherited prefix with exact archival bytes and project ownership", async (t) => {
  const f = await fixture(t);
  const prefix = [
    f.meta(0, parent),
    message(1, "PARENT INCLUDED ✓"),
    message(2, "PARENT TOOL CONTEXT", "assistant")
  ];
  const bytes = raw(prefix).length;
  const parentSource = await f.put(parent, [...prefix, message(3, "PARENT EXCLUDED AFTER CUTOFF")], true);
  const childSource = await f.put(child, [
    f.meta(3, child, {
      history_base: { thread_id: parent, end_ordinal_exclusive: 3, end_byte_offset: bytes }
    }),
    message(4, "CHILD CURRENT QUESTION"),
    message(5, "CHILD RESPONSE", "assistant")
  ]);
  f.selectCurrent(childSource.sourcePath);
  const discovery = await f.call("/api/session-import/discover");
  assert.equal(discovery.status, 200, JSON.stringify(discovery));
  assert.equal(
    discovery.payload.sessions.length,
    1,
    "one logical thread, not one row per physical prefix snapshot"
  );
  assert.equal(discovery.payload.sessions[0].versionCount, 2);
  assert.ok(discovery.payload.sessions.every((session) => session.status !== "unsupported-required-format"));
  const candidate = discovery.payload.sessions.find((session) => session.title === "CHILD CURRENT QUESTION");
  assert.ok(candidate, JSON.stringify(discovery));
  const preview = await f.preview(candidate.sourceId);
  assert.equal(preview.status, 200, JSON.stringify(preview));
  assert.equal(preview.payload.status, "supported", JSON.stringify(preview));
  const prepared = await f.prepare(preview.payload);
  assert.equal(prepared.status, 200, JSON.stringify(prepared));
  const committed = await f.call(`/api/session-import/${prepared.payload.importId}/commit`, {});
  assert.equal(committed.status, 200, JSON.stringify(committed));
  assert.equal(committed.payload.state, "committed");
  const taskId = committed.payload.taskId;
  const detail = await f.call(`/api/tasks/${taskId}`);
  assert.equal(detail.payload.task.projectDirectory, f.cwd);
  assert.equal(detail.payload.task.activeRunId, undefined);
  const report = await f.call(`/api/session-import/${prepared.payload.importId}/report`);
  const reportText = JSON.stringify(report.payload);
  assert.match(reportText, /PARENT INCLUDED/);
  assert.match(reportText, /CHILD CURRENT QUESTION/);
  assert.ok(!reportText.includes("PARENT EXCLUDED AFTER CUTOFF"));
  const archive = join(preview.payload.workspaceRoot, taskId, "imports", "codex");
  const lineage = JSON.parse(await readFile(join(archive, "lineage.json"), "utf8"));
  assert.equal(lineage.objects.length, 2);
  for (const object of lineage.objects) {
    const actual = await readFile(join(archive, "objects", object.archiveName));
    assert.deepEqual(actual, await readFile(object.path));
  }
  assert.deepEqual(
    await readFile(parentSource.sourcePath),
    parentSource.original,
    "source compressed bytes remain unmodified"
  );
  assert.deepEqual(await readFile(childSource.sourcePath), childSource.bytes);
});

test("default HTTP import preserves a large inherited history outside the effective checkpoint", async (t) => {
  const f = await fixture(t);
  const title = "共享历史预算回归";
  const padding = "x".repeat(9 * 1024 * 1024);
  const prefix = [f.meta(0, parent, { title }), message(1, padding), message(2, padding, "assistant")];
  const parentSource = await f.put(parent, prefix);
  const replacement = [
    message(0, "COMPACTED_EFFECTIVE_USER").payload,
    message(0, "COMPACTED_EFFECTIVE_ANSWER", "assistant").payload
  ];
  const childSource = await f.put(child, [
    f.meta(3, child, {
      title,
      history_base: {
        thread_id: parent,
        end_ordinal_exclusive: 3,
        end_byte_offset: parentSource.bytes.length
      }
    }),
    message(4, padding),
    message(5, padding, "assistant"),
    row(6, "compacted", {
      message: "SUMMARY_NOT_CONTEXT",
      replacement_history: replacement,
      replacement_history_metadata: replacement.map(() => ({})),
      window_number: 2
    })
  ]);
  assert.ok(parentSource.bytes.length < 32 * 1024 * 1024);
  assert.ok(childSource.bytes.length < 32 * 1024 * 1024);
  assert.ok(parentSource.bytes.length + childSource.bytes.length > 32 * 1024 * 1024);
  f.selectCurrent(childSource.sourcePath);
  const discovered = await f.call("/api/session-import/discover");
  const candidate = discovered.payload.sessions.find((session) => session.threadId === thread);
  assert.ok(candidate);
  const preview = await f.preview(candidate.sourceId);
  assert.equal(preview.status, 200, JSON.stringify(preview));
  assert.equal(preview.payload.status, "supported", JSON.stringify(preview));
  assert.ok(preview.payload.bytes > 32 * 1024 * 1024);
  const prepared = await f.prepare(preview.payload);
  assert.equal(prepared.status, 200, JSON.stringify(prepared));
  const committed = await f.call(`/api/session-import/${prepared.payload.importId}/commit`, {});
  assert.equal(committed.status, 200, JSON.stringify(committed));
  assert.equal(committed.payload.state, "committed");
  const taskId = committed.payload.taskId;
  assert.deepEqual(await readdir(join(f.dashboard.workspaceRoot, taskId, "runs")), []);
  const archive = join(f.dashboard.workspaceRoot, taskId, "imports", "codex");
  const lineage = JSON.parse(await readFile(join(archive, "lineage.json"), "utf8"));
  assert.equal(lineage.objects.length, 2);
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  for (const object of lineage.objects) {
    const expected = object.path === parentSource.sourcePath ? parentSource.original : childSource.original;
    assert.equal(hash(await readFile(object.path)), hash(expected), "source remains untouched");
    assert.equal(
      hash(await readFile(join(archive, "objects", object.archiveName))),
      hash(expected),
      "every original byte is archived"
    );
  }
  const detail = await f.call(`/api/session-import/${prepared.payload.importId}/detail`);
  const reportText = JSON.stringify(detail.payload.records);
  assert.match(reportText, /COMPACTED_EFFECTIVE_USER/);
  assert.match(reportText, /COMPACTED_EFFECTIVE_ANSWER/);
  assert.ok(reportText.length < 100000, "effective context need not include superseded large records");
  await f.dashboard.restart();
  const repeated = await f.call(`/api/session-import/${prepared.payload.importId}/commit`, {});
  assert.equal(repeated.payload.state, "committed");
  assert.equal(repeated.payload.taskId, taskId);
  assert.deepEqual(await readdir(join(f.dashboard.workspaceRoot, taskId, "runs")), []);
  assert.equal(
    (await f.call("/api/tasks")).payload.tasks.filter((task) => task.kind !== "workspace").length,
    1
  );
});

test("large import report details page through full canonical records without duplicating them", async (t) => {
  const f = await fixture(t);
  const padding = "x".repeat(5 * 1024 * 1024);
  const rollout = await f.put(
    child,
    [
      f.meta(0, child, { title: "Paged report" }),
      message(1, "FIRST-PAGE:" + padding),
      message(2, "SECOND-PAGE:" + padding)
    ],
    true
  );
  f.selectCurrent(rollout.sourcePath);
  const discovery = await f.call("/api/session-import/discover");
  const selected = discovery.payload.sessions.find((session) => session.threadId === thread);
  assert.ok(selected);
  const preview = await f.preview(selected.sourceId);
  assert.equal(preview.status, 200);
  const prepared = await f.prepare(preview.payload);
  assert.equal(prepared.status, 200);
  const prefix = `/api/session-import/${prepared.payload.importId}`;
  const commit = await f.call(prefix + "/commit", {});
  assert.equal(commit.payload.state, "committed");
  const report = await f.call(prefix + "/report");
  const first = await f.call(prefix + "/detail");
  assert.equal(first.status, 200);
  assert.ok(first.payload.nextOffset > 0);
  const second = await f.call(prefix + "/detail?offset=" + first.payload.nextOffset);
  assert.equal(second.status, 200);
  assert.equal(second.payload.nextOffset, undefined);
  const records = [...first.payload.records, ...second.payload.records];
  assert.equal(records.length, report.payload.recordCount);
  assert.equal(new Set(records.map((record) => record.id)).size, records.length);
  assert.ok(first.payload.records.some((record) => JSON.stringify(record).includes("FIRST-PAGE:")));
  assert.ok(second.payload.records.some((record) => JSON.stringify(record).includes("SECOND-PAGE:")));
});

test("paginated import refuses parent mutation after preview and leaves no published Task", async (t) => {
  const f = await fixture(t);
  const prefix = [f.meta(0, parent), message(1, "IMMUTABLE PARENT")];
  const p = await f.put(parent, prefix);
  await f.put(child, [
    f.meta(2, child, {
      history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: raw(prefix).length }
    }),
    message(3, "CHILD")
  ]);
  f.selectCurrent(f.path(child));
  const discovered = await f.call("/api/session-import/discover");
  const candidate = discovered.payload.sessions.find((session) => session.title === "CHILD");
  const preview = await f.preview(candidate.sourceId);
  assert.equal(preview.status, 200, JSON.stringify(preview));
  assert.equal(preview.payload.status, "supported", JSON.stringify(preview));
  await writeFile(p.sourcePath, raw([f.meta(0, parent), message(1, "PARENT WAS CHANGED")]));
  const result = await f.prepare(preview.payload);
  assert.equal(result.status, 400, JSON.stringify(result));
  const tasks = await f.call("/api/tasks");
  assert.equal(tasks.payload.tasks.length, 0);
});
