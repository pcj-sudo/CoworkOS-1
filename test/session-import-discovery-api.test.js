import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile, readFile, readdir, utimes } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startDashboard } from "./dashboard-fixture.mjs";

async function fixture(t) {
  const codexHome = await realpath(await mkdtemp(join(tmpdir(), "codex-discovery-api-")));
  const directory = join(codexHome, "sessions", "2026", "01", "02");
  await mkdir(directory, { recursive: true });
  const legacy = join(directory, "rollout-legacy.jsonl");
  const source = (id, history_mode = "legacy", cwd = "/historical/project") =>
    [
      {
        type: "session_meta",
        payload: { id, history_mode, cwd, timestamp: "2026-01-02T03:04:05Z" }
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "历史会话内容".repeat(100) + "HISTORICAL_BODY_NOT_IN_DISCOVERY" }
          ]
        }
      }
    ]
      .map(JSON.stringify)
      .join("\n") + "\n";
  await writeFile(legacy, source("legacy-thread"));
  await writeFile(join(directory, "rollout-paged.jsonl"), source("paged-thread", "future-unknown"));
  await writeFile(
    join(codexHome, "session_index.jsonl"),
    JSON.stringify({ id: "legacy-thread", thread_name: "修复樱桃页面", updated_at: "2026-01-03T04:05:06Z" }) +
      "\n"
  );
  await writeFile(join(codexHome, "auth.json"), "PRIVATE_AUTH_MUST_NEVER_BE_LISTED");
  await writeFile(join(codexHome, "state_5.sqlite"), "STORAGE_CONTAINER_NOT_A_SESSION");
  await writeFile(join(codexHome, "thread_history_1.sqlite"), "STORAGE_CONTAINER_NOT_A_SESSION");
  const dashboard = await startDashboard({ defaultProject: false, env: { CODEX_HOME: codexHome } });
  t.after(async () => {
    await dashboard.stop();
    await rm(codexHome, { recursive: true, force: true });
  });
  async function call(path, body) {
    const response = await fetch(
      dashboard.base + path,
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body)
          }
    );
    return { status: response.status, payload: await response.json() };
  }
  return { codexHome, legacy, source, dashboard, call };
}

test("Dashboard discovers likely Codex storage and imports an opaque selected session without path input", async (t) => {
  const f = await fixture(t);
  const discovered = await f.call("/api/session-import/discover");
  assert.equal(discovered.status, 200, JSON.stringify(discovered));
  assert.equal(discovered.payload.sessions.length, 2);
  assert.equal(JSON.stringify(discovered.payload).includes("PRIVATE_AUTH_MUST_NEVER_BE_LISTED"), false);
  assert.equal(JSON.stringify(discovered.payload).includes("HISTORICAL_BODY_NOT_IN_DISCOVERY"), false);
  assert.ok(discovered.payload.sessions.every((session) => !("sourcePath" in session)));
  const legacy = discovered.payload.sessions.find((session) => session.threadId === "legacy-thread");
  const paged = discovered.payload.sessions.find((session) => session.threadId === "paged-thread");
  assert.equal(legacy.title, "修复樱桃页面");
  assert.equal(paged.status, "unsupported-required-format");
  assert.equal(
    (await f.call("/api/session-import/preview", { sourceId: paged.sourceId, consent: true })).status,
    400
  );
  assert.equal(
    (await f.call("/api/session-import/preview", { sourceId: "../../auth.json", consent: true })).status,
    400
  );
  assert.equal((await f.call("/api/session-import/preview", { sourceId: legacy.sourceId })).status, 400);
  assert.equal(
    (
      await f.call("/api/session-import/preview", {
        sourceId: legacy.sourceId,
        sourcePath: f.legacy,
        consent: true
      })
    ).status,
    400
  );
  const preview = await f.call("/api/session-import/preview", { sourceId: legacy.sourceId, consent: true });
  assert.equal(preview.status, 200, JSON.stringify(preview));
  assert.equal(preview.payload.status, "supported");
  const prepared = await f.call("/api/session-import/prepare", {
    sourceHandle: preview.payload.sourceHandle,
    revision: preview.payload.revision,
    expectedWorkspaceRoot: preview.payload.workspaceRoot,
    model: "fixture-model",
    api: "openai-responses",
    strategy: "auto"
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared));
  const committed = await f.call(`/api/session-import/${prepared.payload.importId}/commit`, {});
  assert.equal(committed.status, 200, JSON.stringify(committed));
  assert.equal(committed.payload.state, "committed");
  const detail = await f.call(`/api/tasks/${committed.payload.taskId}`);
  assert.equal(detail.payload.task.goal, "修复樱桃页面");
  assert.equal(detail.payload.task.status, "created");
  assert.equal(detail.payload.task.activeRunId, undefined);
  assert.equal(detail.payload.runtime.active, false);
  await writeFile(
    join(f.codexHome, "session_index.jsonl"),
    JSON.stringify({
      id: "legacy-thread",
      thread_name: "已更新的来源标题",
      updated_at: "2026-01-04T04:05:06Z"
    }) + "\n"
  );
  const refreshed = await f.call("/api/session-import/discover");
  const renamed = refreshed.payload.sessions.find((session) => session.threadId === "legacy-thread");
  assert.equal(renamed.title, "已更新的来源标题");
  const again = await f.call("/api/session-import/preview", { sourceId: renamed.sourceId, consent: true });
  const duplicate = await f.call("/api/session-import/prepare", {
    sourceHandle: again.payload.sourceHandle,
    revision: again.payload.revision,
    expectedWorkspaceRoot: again.payload.workspaceRoot,
    model: "fixture-model",
    api: "openai-responses",
    strategy: "auto"
  });
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate));
  assert.equal(
    duplicate.payload.importId,
    prepared.payload.importId,
    "a title-only change must not duplicate the imported Task"
  );
});

test("late user-message titles reach discovery and imported Tasks without exposing initialization history", async (t) => {
  const f = await fixture(t);
  const title = "修复深层历史中的会话标题 🧭";
  const encoded = new Map();
  for (const format of ["plain", "zstd"]) {
    const id = `delayed-${format}`;
    const rows = [
      {
        type: "session_meta",
        payload: { id, history_mode: "paginated", cwd: f.codexHome, timestamp: "2026-01-02T03:04:05Z" }
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "INITIALIZATION_NOT_A_TITLE".repeat(6000) }]
        }
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "<environment_context>\n<cwd>/synthetic/project</cwd>\n</environment_context>"
            }
          ]
        }
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `${title} · ${format}` }]
        }
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "PRIVATE_ASSISTANT_BODY" }]
        }
      }
    ].map((row, ordinal) => ({ ...row, ordinal }));
    const pack = (entries) => Buffer.from(entries.map(JSON.stringify).join("\n") + "\n");
    const path = join(f.codexHome, "sessions", `rollout-${id}.jsonl${format === "zstd" ? ".zst" : ""}`);
    const raw =
      format === "plain"
        ? pack(rows)
        : Buffer.concat([zstdCompressSync(pack(rows.slice(0, 2))), zstdCompressSync(pack(rows.slice(2)))]);
    await writeFile(path, raw);
    encoded.set(path, raw);
  }
  const discovered = await f.call("/api/session-import/discover");
  assert.equal(discovered.status, 200);
  assert.ok(!JSON.stringify(discovered.payload).includes("INITIALIZATION_NOT_A_TITLE"));
  assert.ok(!JSON.stringify(discovered.payload).includes("PRIVATE_ASSISTANT_BODY"));
  for (const format of ["plain", "zstd"]) {
    const selected = discovered.payload.sessions.find((row) => row.threadId === `delayed-${format}`);
    assert.ok(selected);
    assert.equal(selected.title, `${title} · ${format}`);
    assert.ok(selected.versions.every((version) => version.title === selected.title));
    assert.ok(!("sourcePath" in selected));
    const preview = await f.call("/api/session-import/preview", {
      sourceId: selected.sourceId,
      consent: true
    });
    assert.equal(preview.status, 200, JSON.stringify(preview));
    assert.equal(preview.payload.status, "supported", JSON.stringify(preview));
    const prepared = await f.call("/api/session-import/prepare", {
      sourceHandle: preview.payload.sourceHandle,
      revision: preview.payload.revision,
      expectedWorkspaceRoot: preview.payload.workspaceRoot,
      model: "fixture-model",
      api: "openai-responses",
      strategy: "T"
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared));
    const committed = await f.call(`/api/session-import/${prepared.payload.importId}/commit`, {});
    assert.equal(committed.payload.state, "committed", JSON.stringify(committed));
    const task = await f.call(`/api/tasks/${committed.payload.taskId}`);
    assert.equal(task.payload.task.goal, selected.title);
    assert.equal(task.payload.runtime.active, false);
    assert.equal(task.payload.task.activeRunId, undefined);
  }
  await writeFile(
    join(f.codexHome, "session_index.jsonl"),
    JSON.stringify({ id: "delayed-zstd", thread_name: "索引里的新标题" }) + "\n"
  );
  const refreshed = await f.call("/api/session-import/discover");
  const renamed = refreshed.payload.sessions.find((row) => row.threadId === "delayed-zstd");
  assert.equal(renamed.title, "索引里的新标题");
  assert.equal(
    renamed.sourceId,
    discovered.payload.sessions.find((row) => row.threadId === "delayed-zstd").sourceId
  );
  for (const [path, bytes] of encoded) assert.deepEqual(await readFile(path), bytes);
});

test("default visible catalog matches Codex names and project membership while hiding archived, internal and orphan rows", async (t) => {
  const f = await fixture(t);
  const projectRoot = join(f.codexHome, "source-folder-not-display-name");
  const nested = join(projectRoot, "nested");
  const elsewhere = join(f.codexHome, "historical-other-project");
  await mkdir(nested, { recursive: true });
  await mkdir(elsewhere, { recursive: true });
  const ids = {
    first: "catalog-first",
    second: "catalog-second",
    archived: "catalog-archived",
    internal: "catalog-internal"
  };
  const titles = {
    first: "我们正在进行iclr rebuttal，你先阅读一下我们的文章",
    second: "这是我审的一篇文章，我本来给的回复如下： Critical Strengths"
  };
  const paths = new Map();
  for (const [kind, id] of Object.entries(ids)) {
    const path = join(f.codexHome, "sessions", `rollout-${id}.jsonl`);
    await writeFile(path, f.source(id, "legacy", kind === "second" ? elsewhere : nested));
    paths.set(kind, path);
  }
  await rm(join(f.codexHome, "state_5.sqlite"));
  const db = new DatabaseSync(join(f.codexHome, "state_5.sqlite"));
  db.exec(
    "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0,cwd TEXT NOT NULL,title TEXT NOT NULL DEFAULT '',name TEXT,source TEXT NOT NULL,thread_source TEXT,has_user_event INTEGER NOT NULL DEFAULT 0,project_id TEXT,preview TEXT NOT NULL DEFAULT 'Visible user preview'); CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,position INTEGER NOT NULL); CREATE TABLE project_roots(project_id TEXT NOT NULL,position INTEGER NOT NULL,path TEXT NOT NULL,PRIMARY KEY(project_id,position));"
  );
  db.prepare("INSERT INTO projects VALUES(?, ?, 0)").run("project-live", "iclr rebuttal");
  db.prepare("INSERT INTO project_roots VALUES(?, 0, ?)").run("project-live", projectRoot);
  const insert = db.prepare(
    "INSERT INTO threads(id,rollout_path,archived,cwd,title,name,source,thread_source,has_user_event,project_id) VALUES(?,?,?,?,?,?,?,?,0,?)"
  );
  for (const [kind, id] of Object.entries(ids))
    insert.run(
      id,
      paths.get(kind),
      kind === "archived" ? 1 : 0,
      kind === "second" ? elsewhere : nested,
      "RAW_FIRST_MESSAGE_IS_NOT_THE_DISPLAY_NAME",
      titles[kind] || kind,
      kind === "internal"
        ? JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: ids.first, depth: 1 } } })
        : "vscode",
      kind === "internal" ? "subagent" : "user",
      kind === "second" ? null : "project-live"
    );
  db.close();
  const dbBefore = await readFile(join(f.codexHome, "state_5.sqlite"));
  await writeFile(
    join(f.codexHome, ".codex-global-state.json"),
    JSON.stringify({
      "local-projects": {
        legacy: { id: "legacy", name: "Legacy stale project name", rootPaths: [projectRoot] }
      },
      "thread-project-assignments": { [ids.second]: { projectKind: "local", projectId: "legacy" } },
      "app-server-project-id-by-legacy-project-id-by-host": {
        [`local:${f.codexHome}`]: { legacy: "project-live" }
      },
      "project-order": ["legacy"],
      "unrelated-private-state": "DO_NOT_RETURN_PRIVATE_PREFERENCES"
    })
  );
  const result = await f.call("/api/session-import/discover");
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.payload.catalogMode, "codex");
  assert.equal(result.payload.sessions.length, 2, "like Codex, show the two active user conversations only");
  assert.deepEqual(result.payload.sessions.map((row) => row.title).sort(), Object.values(titles).sort());
  assert.ok(result.payload.sessions.every((row) => row.archived === false));
  const projects = result.payload.sessions.map((row) => row.sourceProject);
  assert.ok(
    projects.every((project) => project?.name === "iclr rebuttal" && project.rootPath === projectRoot)
  );
  assert.equal(new Set(projects.map((project) => project.id)).size, 1);
  assert.ok(!JSON.stringify(result.payload).includes("DO_NOT_RETURN_PRIVATE_PREFERENCES"));
  assert.ok(!JSON.stringify(result.payload).includes("RAW_FIRST_MESSAGE_IS_NOT_THE_DISPLAY_NAME"));
  assert.ok(!JSON.stringify(result.payload).includes("sourcePath"));
  const withArchived = await f.call("/api/session-import/discover?includeArchived=true");
  assert.equal(withArchived.payload.sessions.length, 3);
  assert.equal(withArchived.payload.sessions.filter((row) => row.archived).length, 1);
  assert.ok(!withArchived.payload.sessions.some((row) => row.threadId === ids.internal));
  const importedIds = new Set();
  for (const selected of result.payload.sessions) {
    const preview = await f.call("/api/session-import/preview", {
      sourceId: selected.sourceId,
      consent: true
    });
    assert.equal(preview.status, 200, JSON.stringify(preview));
    const prepared = await f.call("/api/session-import/prepare", {
      sourceHandle: preview.payload.sourceHandle,
      revision: preview.payload.revision,
      expectedWorkspaceRoot: preview.payload.workspaceRoot,
      projectAssignment: "source",
      model: "fixture-model",
      api: "openai-responses",
      strategy: "T"
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared));
    const committed = await f.call(`/api/session-import/${prepared.payload.importId}/commit`, {});
    assert.equal(committed.payload.state, "committed");
    importedIds.add(committed.payload.taskId);
    assert.deepEqual(await readdir(join(f.dashboard.workspaceRoot, committed.payload.taskId, "runs")), []);
    const task = (await f.call(`/api/tasks/${committed.payload.taskId}`)).payload;
    assert.equal(task.task.goal, selected.title);
    assert.equal(task.task.projectDirectory, projectRoot);
    assert.equal(task.task.activeRunId, undefined);
    assert.equal(task.runtime.active, false);
  }
  assert.equal(importedIds.size, 2, "distinct logical threads stay distinct Cowork Tasks");
  const taskList = (await f.call("/api/tasks")).payload;
  assert.equal(taskList.projects.length, 1);
  assert.equal(taskList.projects[0].projectName, "iclr rebuttal");
  assert.deepEqual(await readFile(join(f.codexHome, "state_5.sqlite")), dbBefore);
});

for (const mode of ["missing-project", "empty-roots", "projectless"]) {
  test(`source catalog assignment does not silently lose project identity: ${mode}`, async (t) => {
    const f = await fixture(t);
    const cwd = join(f.codexHome, "valid-historical-cwd");
    await mkdir(cwd);
    await writeFile(f.legacy, f.source("legacy-thread", "legacy", cwd));
    await rm(join(f.codexHome, "state_5.sqlite"));
    const db = new DatabaseSync(join(f.codexHome, "state_5.sqlite"));
    db.exec(
      "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,archived INTEGER,name TEXT,title TEXT,cwd TEXT,source TEXT,preview TEXT,project_id TEXT); CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER); CREATE TABLE project_roots(project_id TEXT,path TEXT,position INTEGER)"
    );
    db.prepare("INSERT INTO threads VALUES(?,?,0,'正式标题','Raw title',?,'vscode','User preview',?)").run(
      "legacy-thread",
      f.legacy,
      cwd,
      mode === "projectless" ? null : "broken-project"
    );
    if (mode === "empty-roots")
      db.prepare("INSERT INTO projects VALUES('broken-project','没有根目录的项目',0)").run();
    db.close();
    if (mode === "projectless")
      await writeFile(
        join(f.codexHome, ".codex-global-state.json"),
        JSON.stringify({ "projectless-thread-ids": ["legacy-thread"] })
      );
    const discovered = await f.call("/api/session-import/discover");
    assert.equal(discovered.payload.sessions.length, 1);
    const selected = discovered.payload.sessions[0];
    if (mode === "projectless") assert.equal(selected.sourceProject, null);
    else {
      assert.ok(selected.sourceProject);
      assert.equal(selected.sourceProject.rootPath, undefined);
    }
    const preview = await f.call("/api/session-import/preview", {
      sourceId: selected.sourceId,
      consent: true
    });
    assert.equal(preview.status, 200);
    const request = {
      sourceHandle: preview.payload.sourceHandle,
      revision: preview.payload.revision,
      expectedWorkspaceRoot: preview.payload.workspaceRoot,
      model: "fixture-model",
      api: "openai-responses",
      strategy: "T"
    };
    const prepare = await f.call("/api/session-import/prepare", { ...request, projectAssignment: "source" });
    if (mode === "projectless") assert.equal(prepare.status, 200, JSON.stringify(prepare));
    else {
      assert.equal(prepare.status, 400);
      assert.match(prepare.payload.error, /来源项目.*不可用.*选择目标项目或当前工作区/);
      assert.equal(
        (await f.call("/api/session-import/prepare", request)).status,
        200,
        "explicit current-workspace fallback remains available"
      );
    }
  });
}

test("discovery refuses stale selections and refreshes after a source change", async (t) => {
  const f = await fixture(t);
  const discovered = await f.call("/api/session-import/discover");
  const selected = discovered.payload.sessions.find((session) => session.threadId === "legacy-thread");
  await writeFile(f.legacy, f.source("replacement-thread") + "\n");
  const stale = await f.call("/api/session-import/preview", { sourceId: selected.sourceId, consent: true });
  assert.equal(stale.status, 400, JSON.stringify(stale));
  const refreshed = await f.call("/api/session-import/discover");
  assert.ok(refreshed.payload.sessions.some((session) => session.threadId === "replacement-thread"));
});

test("source project assignment reuses existing projects, separates same-name folders, and groups imported Tasks", async (t) => {
  const f = await fixture(t);
  const a = join(f.codexHome, "projects", "one", "app");
  const b = join(f.codexHome, "projects", "two  spaces", "app");
  await mkdir(a, { recursive: true });
  await mkdir(b, { recursive: true });
  await writeFile(f.legacy, f.source("legacy-thread", "legacy", a));
  await writeFile(join(f.codexHome, "sessions", "b.jsonl"), f.source("project-b", "legacy", b));
  await writeFile(join(f.codexHome, "sessions", "b-again.jsonl"), f.source("project-b-again", "legacy", b));
  const existing = await f.call("/api/projects", { projectName: "Existing A", projectDirectory: a });
  assert.equal(existing.status, 201, JSON.stringify(existing));
  const discovered = await f.call("/api/session-import/discover");
  const selected = discovered.payload.sessions.filter((session) => session.status === "supported");
  assert.equal(selected.length, 3);
  assert.equal(
    selected.find((session) => session.threadId === "project-b").cwd,
    b,
    "preserve path whitespace exactly"
  );
  assert.equal(
    (await f.call("/api/tasks")).payload.projects.length,
    1,
    "discovery must not register projects"
  );
  const tasks = [];
  for (const session of selected) {
    const preview = await f.call("/api/session-import/preview", {
      sourceId: session.sourceId,
      consent: true
    });
    assert.equal(preview.status, 200, JSON.stringify(preview));
    const prepared = await f.call("/api/session-import/prepare", {
      sourceHandle: preview.payload.sourceHandle,
      revision: preview.payload.revision,
      expectedWorkspaceRoot: preview.payload.workspaceRoot,
      model: "fixture-model",
      api: "openai-responses",
      strategy: "auto",
      projectAssignment: "source",
      projectDirectory: "/untrusted-client-override"
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared));
    const committed = await f.call(`/api/session-import/${prepared.payload.importId}/commit`, {});
    assert.equal(committed.status, 200, JSON.stringify(committed));
    const detail = await f.call(`/api/tasks/${committed.payload.taskId}`);
    tasks.push(detail.payload.task);
    assert.equal(detail.payload.task.projectDirectory, session.cwd);
    assert.equal(detail.payload.task.activeRunId, undefined);
  }
  const projectA = tasks.find((task) => task.projectDirectory === a);
  const projectB = tasks.filter((task) => task.projectDirectory === b);
  assert.equal(projectA.projectId, existing.payload.project.projectId);
  assert.equal(projectB.length, 2);
  assert.equal(projectB[0].projectId, projectB[1].projectId);
  assert.notEqual(projectA.projectId, projectB[0].projectId);
  const projects = (await f.call("/api/tasks")).payload.projects;
  assert.equal(projects.length, 2, "same basename folders must remain distinct projects");
  const grouped = (await f.call("/api/tasks")).payload.projects;
  assert.equal(grouped.find((project) => project.projectId === projectA.projectId).tasks.length, 1);
  assert.equal(grouped.find((project) => project.projectId === projectB[0].projectId).tasks.length, 2);
});

test("source project assignment rejects unavailable directories and permits an explicit target fallback", async (t) => {
  const f = await fixture(t);
  const discovered = await f.call("/api/session-import/discover");
  const selected = discovered.payload.sessions.find((session) => session.threadId === "legacy-thread");
  const preview = await f.call("/api/session-import/preview", { sourceId: selected.sourceId, consent: true });
  const input = {
    sourceHandle: preview.payload.sourceHandle,
    revision: preview.payload.revision,
    expectedWorkspaceRoot: preview.payload.workspaceRoot,
    model: "fixture-model",
    api: "openai-responses",
    strategy: "auto"
  };
  const invalid = await f.call("/api/session-import/prepare", {
    ...input,
    projectAssignment: "source",
    projectId: "override"
  });
  assert.equal(invalid.status, 400, JSON.stringify(invalid));
  const missing = await f.call("/api/session-import/prepare", { ...input, projectAssignment: "source" });
  assert.equal(missing.status, 400, JSON.stringify(missing));
  assert.match(JSON.stringify(missing.payload), /选择目标项目或当前工作区/);
  assert.equal(
    (await f.call("/api/tasks")).payload.projects.length,
    0,
    "failed source mapping must not create a project"
  );
  const explicit = await f.call("/api/session-import/prepare", input);
  assert.equal(explicit.status, 200, JSON.stringify(explicit));
  const committed = await f.call(`/api/session-import/${explicit.payload.importId}/commit`, {});
  assert.equal(committed.status, 200, JSON.stringify(committed));
  assert.equal(committed.payload.state, "committed");
});

test("one logical thread defaults to the state-selected older snapshot, hides duplicate rows and reuses repeated imports", async (t) => {
  const f = await fixture(t);
  const tail = (text) =>
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] }
    }) + "\n";
  await writeFile(f.legacy, f.source("legacy-thread") + tail("SELECTED_OLDER_HISTORY"));
  const newer = join(f.codexHome, "sessions", "rollout-newer.jsonl");
  await writeFile(newer, f.source("legacy-thread") + tail("UNSELECTED_NEWER_HISTORY"));
  await utimes(f.legacy, new Date("2026-01-01"), new Date("2026-01-01"));
  await utimes(newer, new Date("2026-02-01"), new Date("2026-02-01"));
  const dbPath = join(f.codexHome, "state_5.sqlite");
  await rm(dbPath);
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)"
  );
  db.prepare("INSERT INTO threads (id, rollout_path) VALUES (?, ?)").run("legacy-thread", f.legacy);
  db.close();
  const before = await readFile(dbPath);
  const discovery = await f.call("/api/session-import/discover");
  assert.equal(discovery.status, 200, JSON.stringify(discovery));
  const sessions = discovery.payload.sessions.filter((session) => session.threadId === "legacy-thread");
  assert.equal(sessions.length, 1);
  const session = sessions[0];
  assert.equal(session.selectionState, "current");
  assert.equal(session.versionCount, 2);
  assert.equal(session.sourceId, session.currentSourceId);
  assert.equal(session.versions.length, 2);
  assert.ok(
    session.versions.every((version) => !("sourcePath" in version)),
    "nested versions must also omit server paths"
  );
  const other = session.versions.find((version) => version.sourceId !== session.currentSourceId);
  const rejected = await f.call("/api/session-import/preview", { sourceId: other.sourceId, consent: true });
  assert.equal(rejected.status, 400, JSON.stringify(rejected));
  const explicit = await f.call("/api/session-import/preview", {
    sourceId: other.sourceId,
    consent: true,
    explicitVersion: true
  });
  assert.equal(explicit.status, 200, JSON.stringify(explicit));
  const preview = await f.call("/api/session-import/preview", { sourceId: session.sourceId, consent: true });
  assert.equal(preview.status, 200, JSON.stringify(preview));
  const input = {
    sourceHandle: preview.payload.sourceHandle,
    revision: preview.payload.revision,
    expectedWorkspaceRoot: preview.payload.workspaceRoot,
    model: "fixture-model",
    api: "openai-responses",
    strategy: "T"
  };
  const prepared = await f.call("/api/session-import/prepare", input);
  assert.equal(prepared.status, 200, JSON.stringify(prepared));
  const committed = await f.call(`/api/session-import/${prepared.payload.importId}/commit`, {});
  assert.equal(committed.status, 200, JSON.stringify(committed));
  const repeated = await f.call("/api/session-import/prepare", input);
  assert.equal(repeated.payload.importId, prepared.payload.importId);
  assert.equal(repeated.payload.taskId, committed.payload.taskId);
  const report = await f.call(`/api/session-import/${prepared.payload.importId}/detail`);
  assert.ok(JSON.stringify(report.payload).includes("SELECTED_OLDER_HISTORY"));
  assert.ok(!JSON.stringify(report.payload).includes("UNSELECTED_NEWER_HISTORY"));
  assert.deepEqual(
    await readFile(dbPath),
    before,
    "discovery/preview/import must not mutate source state DB"
  );
});

test("a bad Codex environment cannot prevent ordinary Dashboard startup", async (t) => {
  const dashboard = await startDashboard({
    defaultProject: false,
    env: { CODEX_HOME: "invalid-relative-root" }
  });
  t.after(() => dashboard.stop());
  assert.equal((await fetch(`${dashboard.base}/api/tasks`)).status, 200);
  const response = await fetch(`${dashboard.base}/api/session-import/discover`);
  assert.equal(response.status, 400);
  assert.equal((await fetch(`${dashboard.base}/api/tasks`)).status, 200);
});
