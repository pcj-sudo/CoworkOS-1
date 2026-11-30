import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, realpath, rm, writeFile, symlink, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readCodexCatalog } from "../dist/src/runtime/session-import/codex-catalog.js";
import { readCodexCurrentRollouts } from "../dist/src/runtime/session-import/codex-current-rollout.js";

async function fixture(t, modern = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-catalog-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "state_5.sqlite");
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER${modern ? ", title TEXT, name TEXT, cwd TEXT, source TEXT, preview TEXT, has_user_event INTEGER, history_mode TEXT, thread_source TEXT, project_id TEXT, attached_thread_parent_id TEXT" : ""})`
  );
  t.after(() => {
    try {
      db.close();
    } catch {}
  });
  function put(id, changes = {}) {
    const row = {
      id,
      rollout_path: join(root, `${id}.jsonl`),
      archived: 0,
      ...(modern
        ? {
            title: "Raw first prompt",
            name: `Name ${id}`,
            cwd: "/synthetic/project",
            source: "vscode",
            preview: "Hello",
            has_user_event: 0,
            history_mode: "paginated",
            thread_source: "user",
            project_id: null,
            attached_thread_parent_id: null
          }
        : {}),
      ...changes
    };
    db.prepare(
      `INSERT INTO threads (${Object.keys(row).join(",")}) VALUES (${Object.keys(row)
        .map(() => "?")
        .join(",")})`
    ).run(...Object.values(row));
  }
  return { root, db, path, put };
}

test("catalog default is exactly two active interactive threads; names override raw prompts", async (t) => {
  const { root, put } = await fixture(t);
  put("one");
  put("two", { source: "cli" });
  put("archived", { archived: 1, preview: "" });
  put("subagent", { source: '{"subagent":{"thread_spawn":{"parent_thread_id":"one"}}}' });
  put("internal", { source: '{"internal":"bootstrap"}' });
  put("exec", { source: "exec" });
  put("empty", { preview: "" });
  put("attached", { attached_thread_parent_id: "one" });
  const result = await readCodexCatalog(root);
  assert.equal(result.state, "available");
  assert.deepEqual(
    [...result.threads].filter(([, row]) => row.visible).map(([id]) => id),
    ["one", "two"]
  );
  assert.equal(result.threads.get("one").title, "Name one");
  assert.equal(result.threads.get("one").cwd, "/synthetic/project");
  assert.equal(result.threads.get("archived").userVisible, true);
  assert.equal(result.threads.get("subagent").userVisible, false);
  assert.equal(result.threads.get("attached").userVisible, false);
  assert.equal(result.selections.get("archived").archived, true);
  assert.deepEqual(
    await readCodexCurrentRollouts(root, ["one", "missing"]),
    new Map([
      ["one", result.selections.get("one")],
      ["missing", { state: "absent" }]
    ])
  );
});

test("official custom interactive source encodings; no invented user_event predicate", async (t) => {
  const { root, put } = await fixture(t);
  put("atlas", { source: '{"custom":"atlas"}' });
  put("chatgpt", { source: '{"custom":"chatgpt"}', has_user_event: 0 });
  put("other", { source: '{"custom":"other"}' });
  const result = await readCodexCatalog(root);
  assert.deepEqual(
    [...result.threads].filter(([, row]) => row.visible).map(([id]) => id),
    ["atlas", "chatgpt"]
  );
});

test("empty catalog differs from unavailable; legacy selection compatibility survives missing columns", async (t) => {
  const { root, put } = await fixture(t, false);
  assert.equal((await readCodexCatalog(root)).state, "available");
  put("legacy");
  const catalog = await readCodexCatalog(root);
  assert.equal(catalog.state, "available");
  assert.equal(catalog.threads.get("legacy").visibility, "unknown");
  assert.equal((await readCodexCurrentRollouts(root, ["legacy"])).get("legacy").state, "selected");
  assert.equal((await readCodexCatalog(join(root, "missing"))).state, "unavailable");
});

test("SQLite project names/roots win; legacy assignments and explicit projectless retained", async (t) => {
  const { root, db, put } = await fixture(t);
  db.exec(
    "CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, position INTEGER); CREATE TABLE project_roots(project_id TEXT, position INTEGER, path TEXT, PRIMARY KEY(project_id,position)); INSERT INTO projects VALUES('db-project','Current label',3); INSERT INTO project_roots VALUES('db-project',0,'/synthetic/project')"
  );
  put("assigned");
  put("direct", { project_id: "db-project" });
  put("legacy");
  put("projectless");
  await writeFile(
    join(root, ".codex-global-state.json"),
    JSON.stringify({
      "local-projects": {
        old: { id: "old", name: "Stale label", rootPaths: ["/synthetic/project"] },
        other: { id: "other", name: "Legacy only", rootPaths: ["/synthetic/elsewhere"] }
      },
      "thread-project-assignments": {
        assigned: { projectKind: "local", projectId: "old" },
        direct: { projectKind: "local", projectId: "other" },
        legacy: { projectKind: "local", projectId: "other" },
        projectless: { projectKind: "local", projectId: "other" }
      },
      "projectless-thread-ids": ["projectless"],
      "app-server-project-id-by-legacy-project-id-by-host": { [`local:${root}`]: { old: "db-project" } },
      "project-order": ["other", "old"],
      "unrelated-secret-options": { token: "DO_NOT_RETURN" }
    })
  );
  const result = await readCodexCatalog(root);
  assert.equal(result.threads.get("assigned").projectId, "db-project");
  assert.equal(result.threads.get("direct").projectId, "db-project");
  assert.equal(result.threads.get("legacy").projectId, "legacy:other");
  assert.equal(result.threads.get("projectless").projectless, true);
  assert.equal(result.threads.get("projectless").projectId, undefined);
  assert.equal(result.projects.get("db-project").name, "Current label");
  assert.equal(result.projectLabels.get("/synthetic/project"), "Current label");
  assert.equal(result.projects.get("legacy:other").order, 0);
  assert.equal(JSON.stringify([...result.projects]).includes("DO_NOT_RETURN"), false);
});

test("state symlinks, unsupported schema, corrupt state and symlink globals fail safely", async (t) => {
  const { root, path, db, put } = await fixture(t);
  put("one");
  const outside = join(root, "outside.json");
  await writeFile(
    outside,
    JSON.stringify({ "local-projects": { hidden: { name: "Unsafe", rootPaths: ["/synthetic/project"] } } })
  );
  await symlink(outside, join(root, ".codex-global-state.json"));
  assert.equal((await readCodexCatalog(root)).projects.size, 0);
  db.close();
  const original = await readFile(path);
  await rm(path);
  await symlink(outside, path);
  assert.equal((await readCodexCatalog(root)).state, "unavailable");
  await rm(path);
  await writeFile(path, "not sqlite");
  assert.equal((await readCodexCatalog(root)).state, "unavailable");
  await writeFile(path, original);
  const invalid = new DatabaseSync(path);
  invalid.exec(
    "DROP TABLE threads; CREATE VIEW threads AS SELECT 'x' AS id, '/tmp/x' AS rollout_path, 0 AS archived"
  );
  invalid.close();
  assert.equal((await readCodexCatalog(root)).state, "unavailable");
});

test("private WAL snapshot reads uncheckpointed rows and never writes source DB/WAL/SHM", async (t) => {
  const { root, db, put } = await fixture(t);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  put("in-wal");
  const paths = (await readdir(root)).filter((name) => name.startsWith("state_5.sqlite")).sort();
  const before = await Promise.all(
    paths.map(async (name) => ({
      name,
      data: await readFile(join(root, name)),
      info: await stat(join(root, name))
    }))
  );
  assert.equal((await readCodexCatalog(root)).threads.get("in-wal").visible, true);
  assert.deepEqual((await readdir(root)).filter((name) => name.startsWith("state_5.sqlite")).sort(), paths);
  for (const old of before) {
    assert.deepEqual(await readFile(join(root, old.name)), old.data);
    const after = await stat(join(root, old.name));
    assert.equal(after.mtimeMs, old.info.mtimeMs);
    assert.equal(after.ctimeMs, old.info.ctimeMs);
  }
});

test("catalog rejects oversized global state without losing SQLite authority", async (t) => {
  const { root, put } = await fixture(t);
  put("one");
  await writeFile(join(root, ".codex-global-state.json"), " ".repeat(2 * 1024 * 1024 + 1));
  const result = await readCodexCatalog(root);
  assert.equal(result.state, "available");
  assert.equal(result.threads.get("one").visible, true);
});
