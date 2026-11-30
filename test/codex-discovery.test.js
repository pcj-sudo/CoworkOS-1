import assert from "node:assert/strict";
import { zstdCompressSync } from "node:zlib";
import { test } from "node:test";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  symlink,
  link,
  appendFile,
  rename,
  realpath,
  utimes
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createCodexDiscovery } from "../dist/src/runtime/session-import/codex-discovery.js";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-discovery-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (path, value) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value);
    return path;
  };
  return { root, put };
}
const jsonl = (rows) => rows.map(JSON.stringify).join("\n") + "\n";
const meta = (id, extra = {}) => ({
  type: "session_meta",
  payload: { id, timestamp: "2026-01-01T00:00:00Z", cwd: "/synthetic/project", ...extra }
});
const user = (value) => ({
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text: value }] }
});
const session = (id, title = "First user request") => jsonl([meta(id), user(title)]);

test("automatic known locations and explicit CODEX_HOME use only synthetic roots", async (t) => {
  const { root, put } = await fixture(t);
  const home = join(root, "home");
  const paths = [
    join(home, ".codex"),
    join(home, ".config", "codex"),
    join(home, "Library", "Application Support", "Codex"),
    join(root, "xdg", "codex"),
    join(root, "appdata", "Codex"),
    join(root, "local", "Codex")
  ];
  for (const [i, path] of paths.entries())
    await put(join(path, "sessions", "2026", "01", "02", `${i}.jsonl`), session(`thread-${i}`));
  const env = {
    XDG_CONFIG_HOME: join(root, "xdg"),
    APPDATA: join(root, "appdata"),
    LOCALAPPDATA: join(root, "local")
  };
  const result = await createCodexDiscovery({ home, env }).discover();
  assert.equal(result.sessions.length, paths.length);
  assert.equal(result.roots.length, paths.length);
  assert.ok(result.sessions.every((row) => row.status === "supported"));
  const exclusive = await createCodexDiscovery({ home, env: { ...env, CODEX_HOME: paths[0] } }).discover();
  assert.equal(exclusive.roots.length, 1);
  assert.equal(exclusive.sessions.length, 1);
  assert.equal(exclusive.sessions[0].threadId, "thread-0");
});

test("bounded index titles, fallback title, dates, archived flags and opaque scope resolution", async (t) => {
  const { root, put } = await fixture(t);
  await put(
    join(root, "session_index.jsonl"),
    jsonl([{ id: "indexed", thread_name: "Named thread", sourcePath: "/never-follow-this" }])
  );
  const indexed = await put(
    join(root, "sessions", "2026", "01", "01", "a.jsonl"),
    session("indexed", "ignored fallback")
  );
  await put(
    join(root, "archived_sessions", "b.jsonl"),
    session("fallback", "  Need\n  help " + "x".repeat(300))
  );
  const service = createCodexDiscovery({ roots: [root] });
  const result = await service.discover();
  const first = result.sessions.find((row) => row.threadId === "indexed");
  const second = result.sessions.find((row) => row.threadId === "fallback");
  assert.equal(first.title, "Named thread");
  assert.equal(first.createdAt, "2026-01-01T00:00:00.000Z");
  assert.equal(first.cwd, "/synthetic/project");
  assert.ok(first.updatedAt);
  assert.equal(second.archived, true);
  assert.ok(second.title.startsWith("Need help "));
  assert.equal(second.title.length, 200);
  assert.ok(!first.sourceId.includes(root));
  assert.match(first.sourceId, /^[0-9a-f-]{36}$/);
  const resolved = await service.resolve(first.sourceId);
  assert.equal(resolved.sourcePath, indexed);
  assert.equal(resolved.status, "supported");
  assert.deepEqual(resolved.scope, { kind: "file", path: indexed });
  assert.equal(resolved.selfContained, true);
  await assert.rejects(service.resolve(indexed), /Unknown/);
  await assert.rejects(service.resolve("arbitrary-id"), /Unknown/);
});

test("only rollout sessions are listed; SQLite containers are ignored and formats are checked per session", async (t) => {
  const { root, put } = await fixture(t);
  await put(join(root, "sessions", "z.jsonl.zst"), "not valid compressed data");
  await put(join(root, "sessions", "s2.jsonl"), jsonl([meta("s2", { history_mode: "S2" })]));
  await put(join(root, "sessions", "ordinal.jsonl"), jsonl([{ ...meta("ordinal"), ordinal: 1 }]));
  await put(join(root, "sessions", "shared.jsonl"), jsonl([meta("shared", { forked_from_id: "parent" })]));
  await put(join(root, "state_5.sqlite"), "invalid database data; must not open or decode");
  await put(join(root, "thread_history_1.sqlite"), "invalid database data; names only");
  await put(join(root, "sessions", "unknown.jsonl"), "{bad json\n");
  const service = createCodexDiscovery({ roots: [root], maxFiles: 5 });
  const result = await service.discover();
  assert.equal(result.sessions.length, 5);
  assert.equal(result.sessions.filter((row) => row.status === "unsupported-required-format").length, 1);
  assert.equal(result.sessions.find((row) => row.threadId === "ordinal").status, "unknown");
  assert.equal(result.sessions.find((row) => row.threadId === "shared").status, "unknown");
  assert.ok(
    result.sessions.every((row) => !row.sourcePath.endsWith(".sqlite")),
    "storage containers must not become fake conversations"
  );
  assert.equal(result.truncated, false, "containers must not consume the session discovery limit");
  for (const row of result.sessions.filter((row) => row.status === "unsupported-required-format")) {
    assert.ok(row.reason);
    await assert.rejects(service.resolve(row.sourceId), /supported format/);
  }
  const unknown = result.sessions.find((row) => row.status === "unknown");
  assert.equal((await service.resolve(unknown.sourceId)).status, "unknown");
  assert.ok(!JSON.stringify(result).includes("invalid database data"));
});

test("deduplicates root aliases and physical files while preserving distinct thread revisions", async (t) => {
  const { root, put } = await fixture(t);
  const file = await put(join(root, "sessions", "a.jsonl"), session("same-thread", "Revision A"));
  await put(join(root, "sessions", "b.jsonl"), session("same-thread", "Revision B"));
  await link(file, join(root, "sessions", "hardlink.jsonl"));
  const service = createCodexDiscovery({ roots: [root, join(root, ".")] });
  const result = await service.discover();
  assert.equal(result.sessions.length, 1);
  const group = result.sessions[0];
  assert.equal(group.versionCount, 2);
  assert.equal(group.selectionState, "unresolved");
  assert.equal(group.currentSourceId, undefined);
  assert.deepEqual(group.versions.map((row) => row.title).sort(), ["Revision A", "Revision B"]);
  await assert.rejects(service.resolve(group.sourceId), /unresolved/);
  for (const version of group.versions)
    assert.equal(
      (await service.resolve(version.sourceId, { explicitVersion: true })).threadId,
      "same-thread"
    );
  const ids = group.versions.map((row) => row.sourceId).sort();
  const refreshed = (await service.discover()).sessions[0];
  assert.equal(refreshed.logicalId, group.logicalId);
  assert.deepEqual(refreshed.versions.map((row) => row.sourceId).sort(), ids);
});

test("does not follow symlinks or scan auth/config/project trees", async (t) => {
  const { root, put } = await fixture(t);
  const data = join(root, "codex");
  const outside = await put(join(root, "outside", "escape.jsonl"), session("escape"));
  await put(join(data, "sessions", "ok.jsonl"), session("ok"));
  await put(join(data, "sessions", "projects", "hidden.jsonl"), session("project"));
  await put(join(data, "projects", "other.jsonl"), session("project-root"));
  await put(join(data, "auth.json"), "secret auth text");
  await put(join(data, "config.toml"), "secret config text");
  await symlink(outside, join(data, "sessions", "link.jsonl"));
  await symlink(join(root, "outside"), join(data, "sessions", "2026"));
  await symlink(data, join(root, "linked-root"));
  const result = await createCodexDiscovery({
    roots: [data, join(root, "linked-root"), join(root, "missing")]
  }).discover();
  assert.deepEqual(
    result.sessions.map((row) => row.threadId),
    ["ok"]
  );
  assert.equal(result.roots[1].status, "skipped-symlink");
  assert.equal(result.roots[2].status, "missing");
  assert.ok(!JSON.stringify(result).includes("secret"));
});

test("bounds files, directory depth, index bytes and metadata reads without leaking bodies", async (t) => {
  const { root, put } = await fixture(t);
  const bodySuffix = "PRIVATE_TOOL_OUTPUT_SUFFIX";
  await put(
    join(root, "sessions", "a.jsonl"),
    session("large", "Short title") +
      jsonl([
        {
          type: "response_item",
          payload: { type: "function_call_output", output: "Z".repeat(10000) + bodySuffix }
        }
      ])
  );
  await put(join(root, "sessions", "b.jsonl"), session("second"));
  await put(
    join(root, "session_index.jsonl"),
    jsonl([{ id: "large", thread_name: "Indexed" }]) + "X".repeat(10000)
  );
  const bounded = await createCodexDiscovery({ roots: [root], maxFiles: 1, maxBytesPerFile: 512 }).discover();
  assert.equal(bounded.sessions.length, 1);
  assert.equal(bounded.truncated, true);
  assert.ok(!JSON.stringify(bounded).includes(bodySuffix));
  await put(join(root, "sessions", "1", "2", "3", "4", "5", "6", "7", "deep.jsonl"), session("too-deep"));
  const deep = await createCodexDiscovery({ roots: [root] }).discover();
  assert.ok(!deep.sessions.some((row) => row.threadId === "too-deep"));
  assert.equal(deep.truncated, true);
  const recovered = await createCodexDiscovery({ roots: [root], maxBytesPerFile: 8 }).discover();
  assert.deepEqual(recovered.sessions.map((row) => row.threadId).sort(), ["large", "second"]);
  assert.ok(recovered.sessions.every((row) => row.status === "supported"));
  assert.ok(!JSON.stringify(recovered).includes(bodySuffix));
  const incomplete = await createCodexDiscovery({
    roots: [root],
    maxBytesPerFile: 8,
    maxTitleBytesPerFile: 8
  }).discover();
  assert.ok(incomplete.sessions.every((row) => row.status === "unknown"));
});

test("bounded directory enumeration stops even when no files are candidates", async (t) => {
  const { root, put } = await fixture(t);
  for (let i = 0; i < 110; i++) await put(join(root, "sessions", `ignored-${i}.txt`), "not read");
  const result = await createCodexDiscovery({ roots: [root], maxFiles: 1 }).discover();
  assert.equal(result.truncated, true);
  assert.equal(result.sessions.length, 0);
});

test("rejects stale IDs on mutations, removal, replacement and parent symlinks", async (t) => {
  const { root, put } = await fixture(t);
  const file = await put(join(root, "sessions", "a.jsonl"), session("original"));
  const service = createCodexDiscovery({ roots: [root] });
  const initial = (await service.discover()).sessions[0].sourceId;
  await appendFile(file, jsonl([user("new turn")]));
  await assert.rejects(service.resolve(initial), /changed/);
  const updated = (await service.discover()).sessions[0].sourceId;
  assert.notEqual(updated, initial);
  await assert.rejects(service.resolve(initial), /Unknown/);
  await rename(file, join(root, "old.jsonl"));
  await put(file, session("replacement"));
  await assert.rejects(service.resolve(updated), /changed/);
  const latest = (await service.discover()).sessions[0].sourceId;
  await rename(join(root, "sessions"), join(root, "moved"));
  await symlink(join(root, "moved"), join(root, "sessions"));
  await assert.rejects(service.resolve(latest), /directory changed/);
  assert.equal((await service.discover()).sessions.length, 0);
  await assert.rejects(service.resolve(latest), /Unknown/);
});

test("append-only index uses bounded tail, latest rename and logical updated activity", async (t) => {
  const { root, put } = await fixture(t);
  const file = await put(join(root, "sessions", "a.jsonl"), session("renamed", "User fallback"));
  const mtime = new Date("2026-02-01T00:00:00Z");
  await utimes(file, mtime, mtime);
  // The valid-looking suffix of the first partial line must never become an index record.
  const partial = JSON.stringify({ id: "renamed", thread_name: "Partial title" });
  await put(
    join(root, "session_index.jsonl"),
    "X".repeat(70000) +
      partial +
      "\n" +
      jsonl([
        { id: "renamed", thread_name: "Created title", updated_at: "2026-01-01T00:00:00Z" },
        { id: "renamed", thread_name: "Updated title", updated_at: "2026-03-01T00:00:00Z" }
      ])
  );
  const result = await createCodexDiscovery({ roots: [root] }).discover();
  assert.equal(result.sessions[0].title, "Updated title");
  assert.equal(result.sessions[0].createdAt, "2026-01-01T00:00:00.000Z");
  assert.equal(result.sessions[0].updatedAt, "2026-03-01T00:00:00.000Z");
  assert.equal(result.truncated, true);
  // A later filesystem update must not be replaced with an older logical index date.
  await put(
    join(root, "session_index.jsonl"),
    jsonl([{ id: "renamed", thread_name: "Created title", updated_at: "2026-01-01T00:00:00Z" }])
  );
  assert.equal(
    (await createCodexDiscovery({ roots: [root] }).discover()).sessions[0].updatedAt,
    mtime.toISOString()
  );
});

test("tail drops a partial first record and preserves the last complete index record", async (t) => {
  const { root, put } = await fixture(t);
  await put(join(root, "sessions", "a.jsonl"), session("partial"));
  await put(join(root, "sessions", "b.jsonl"), session("complete"));
  const suffix = JSON.stringify({ id: "partial", thread_name: "Must be ignored" });
  const last = jsonl([{ id: "complete", thread_name: "Complete title", ignored: "Z".repeat(512) }]);
  const maxBytesPerFile = suffix.length + 1 + last.length;
  await put(join(root, "session_index.jsonl"), "prefix" + suffix + "\n" + last);
  const result = await createCodexDiscovery({ roots: [root], maxBytesPerFile }).discover();
  assert.equal(result.sessions.find((row) => row.threadId === "partial").title, "First user request");
  assert.equal(result.sessions.find((row) => row.threadId === "complete").title, "Complete title");
});

test("normal large rollout metadata reads do not mark the listing truncated", async (t) => {
  const { root, put } = await fixture(t);
  await put(join(root, "sessions", "large.jsonl"), session("large") + "X".repeat(100000));
  await put(join(root, "sessions", "unknown.jsonl"), "X".repeat(100000));
  const service = createCodexDiscovery({ roots: [root] });
  const result = await service.discover();
  assert.equal(result.truncated, false);
  assert.equal(result.sessions.find((row) => row.threadId === "large").status, "supported");
  const unknown = result.sessions.find((row) => row.status === "unknown");
  assert.ok(unknown);
  assert.equal((await service.resolve(unknown.sourceId)).status, "unknown");
});

test("title priority is index then metadata then first user", async (t) => {
  const { root, put } = await fixture(t);
  for (const id of ["indexed", "metadata", "user"]) {
    await put(
      join(root, "sessions", `${id}.jsonl`),
      jsonl([meta(id, id === "user" ? {} : { title: "Metadata title" }), user("User title")])
    );
  }
  await put(join(root, "session_index.jsonl"), jsonl([{ id: "indexed", thread_name: "Index title" }]));
  const result = await createCodexDiscovery({ roots: [root] }).discover();
  assert.equal(result.sessions.find((row) => row.threadId === "indexed").title, "Index title");
  assert.equal(result.sessions.find((row) => row.threadId === "metadata").title, "Metadata title");
  assert.equal(result.sessions.find((row) => row.threadId === "user").title, "User title");
});

test("file cap chooses recent date directories and descending rollout filenames", async (t) => {
  const { root, put } = await fixture(t);
  for (const [year, month, day, name] of [
    ["2025", "12", "31", "rollout-2025-12-31"],
    ["2026", "01", "01", "rollout-2026-01-01"],
    ["2026", "02", "01", "rollout-2026-02-01"],
    ["2026", "02", "02", "rollout-2026-02-02T01"],
    ["2026", "02", "02", "rollout-2026-02-02T02"]
  ])
    await put(join(root, "sessions", year, month, day, `${name}.jsonl`), session(name));
  const result = await createCodexDiscovery({ roots: [root], maxFiles: 2 }).discover();
  assert.deepEqual(
    new Set(result.sessions.map((row) => row.threadId)),
    new Set(["rollout-2026-02-02T02", "rollout-2026-02-02T01"])
  );
  assert.equal(result.truncated, true);
});

test("limits and roots reject invalid values before discovery", () => {
  for (const maxFiles of [0, -1, 1.5, 5001])
    assert.throws(() => createCodexDiscovery({ roots: [], maxFiles }), /limit/);
  for (const maxBytesPerFile of [0, NaN, 1024 * 1024 + 1])
    assert.throws(() => createCodexDiscovery({ roots: [], maxBytesPerFile }), /limit/);
  assert.throws(() => createCodexDiscovery({ roots: ["relative/path"] }), /absolute/);
  assert.throws(() => createCodexDiscovery({ roots: Array(33).fill("/synthetic") }), /Too many/);
});

async function stateDb(root, rows) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(root, "state_5.sqlite"));
  db.exec(
    "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)"
  );
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?)");
  for (const [id, path, archived = 0] of rows) insert.run(id, path, archived);
  return db;
}

test("same-size in-place rewrite with restored mtime invalidates the discovery identity", async (t) => {
  const { root, put } = await fixture(t);
  const path = await put(join(root, "sessions", "same.jsonl"), session("thread-a", "Same title"));
  const fixed = new Date("2026-01-01T00:00:00.000Z");
  await utimes(path, fixed, fixed);
  const service = createCodexDiscovery({ roots: [root] });
  const before = (await service.discover()).sessions[0];
  await new Promise((resolve) => setTimeout(resolve, 5));
  await writeFile(path, session("thread-b", "Same title"));
  await utimes(path, fixed, fixed);
  await assert.rejects(service.resolve(before.sourceId), /source changed/);
  await assert.rejects(service.resolve(before.sourceId, { explicitVersion: true }), /source changed/);
  const after = (await service.discover()).sessions[0];
  assert.notEqual(after.sourceId, before.sourceId);
  assert.equal(after.threadId, "thread-b");
});

test("current DB path wins over mtime; one root-scoped logical thread retains explicit versions", async (t) => {
  const { root, put } = await fixture(t);
  const older = await put(join(root, "sessions", "old.jsonl"), session("thread", "Current old revision"));
  const newer = await put(join(root, "sessions", "new.jsonl"), session("thread", "Stale newer revision"));
  await utimes(older, new Date("2020-01-01"), new Date("2020-01-01"));
  await utimes(newer, new Date("2026-01-01"), new Date("2026-01-01"));
  const db = await stateDb(root, [["thread", older]]);
  t.after(() => db.close());
  const service = createCodexDiscovery({ roots: [root] });
  const { sessions } = await service.discover();
  assert.equal(sessions.length, 1);
  const current = sessions[0];
  assert.equal(current.versionCount, 2);
  assert.equal(current.selectionState, "current");
  assert.equal(current.selectionSource, "codex-state-db");
  assert.equal(current.sourceId, current.currentSourceId);
  assert.equal((await service.resolve(current.sourceId)).sourcePath, older);
  const historical = current.versions.find((row) => row.sourceId !== current.sourceId);
  await assert.rejects(service.resolve(historical.sourceId), /unresolved/);
  assert.equal((await service.resolve(historical.sourceId, { explicitVersion: true })).sourcePath, newer);
  assert.ok(!JSON.stringify(current.versions).includes(root));
  db.prepare("UPDATE threads SET rollout_path = ? WHERE id = ?").run(newer, "thread");
  await assert.rejects(service.resolve(current.sourceId), /current snapshot changed/);
  assert.equal((await service.resolve(current.sourceId, { explicitVersion: true })).sourcePath, older);
  const refreshed = (await service.discover()).sessions[0];
  assert.equal(refreshed.logicalId, current.logicalId);
  assert.equal(refreshed.sourceId, historical.sourceId);
});

test("an in-place compressed encoding of the DB-selected immutable filename remains current", async (t) => {
  const { root, put } = await fixture(t);
  const selected = join(
    root,
    "sessions",
    "rollout-2026-11-20T00-00-00-01911111-1111-7111-8111-111111111111.jsonl"
  );
  const compressed = await put(
    `${selected}.zst`,
    Buffer.concat([
      zstdCompressSync(Buffer.from(jsonl([meta("thread")]))),
      zstdCompressSync(Buffer.from(jsonl([user("Current compressed encoding")])))
    ])
  );
  await put(join(root, "sessions", "newer.jsonl"), session("thread", "Different snapshot"));
  const db = await stateDb(root, [["thread", selected]]);
  t.after(() => db.close());
  const service = createCodexDiscovery({ roots: [root] });
  const row = (await service.discover()).sessions[0];
  assert.equal(row.selectionState, "current");
  assert.equal(row.title, "Current compressed encoding");
  assert.equal((await service.resolve(row.sourceId)).sourcePath, compressed);
  await put(selected, session("thread", "Plain encoding has reappeared"));
  await assert.rejects(service.resolve(row.sourceId), /storage changed/);
  assert.equal((await service.resolve((await service.discover()).sessions[0].sourceId)).sourcePath, selected);
});

test("selected missing or out-of-scope DB paths never fall back, even to a single file", async (t) => {
  const { root, put } = await fixture(t);
  await put(join(root, "sessions", "stale.jsonl"), session("missing"));
  await put(join(root, "sessions", "outside.jsonl"), session("outside"));
  const db = await stateDb(root, [
    ["missing", join(root, "sessions", "deleted.jsonl")],
    ["outside", join(root, "..", "escape.jsonl")]
  ]);
  t.after(() => db.close());
  const service = createCodexDiscovery({ roots: [root] });
  for (const row of (await service.discover()).sessions) {
    assert.equal(row.selectionState, "missing-current");
    assert.equal(row.currentSourceId, undefined);
    await assert.rejects(service.resolve(row.sourceId), /unresolved/);
    assert.equal(
      (await service.resolve(row.versions[0].sourceId, { explicitVersion: true })).threadId,
      row.threadId
    );
  }
});

test("identical IDs in different roots and forks with identical titles stay distinct", async (t) => {
  const { root, put } = await fixture(t);
  const roots = [join(root, "one"), join(root, "two")];
  for (const data of roots) {
    await put(join(data, "sessions", "same.jsonl"), session("same", "Same title"));
    await put(join(data, "sessions", "fork.jsonl"), session("fork", "Same title"));
  }
  const service = createCodexDiscovery({ roots });
  const rows = (await service.discover()).sessions;
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map((row) => row.logicalId)).size, 4);
  for (const row of rows) {
    assert.equal(row.selectionState, "single");
    assert.equal(row.selectionSource, "single-snapshot");
    assert.equal(row.versionCount, 1);
    assert.equal((await service.resolve(row.sourceId)).logicalId, row.logicalId);
  }
});

test("lookalike views and unindexed tables cannot supply authoritative current selections", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { root, put } = await fixture(t);
  const selected = await put(join(root, "sessions", "a.jsonl"), session("same"));
  await put(join(root, "sessions", "b.jsonl"), session("same"));
  const db = new DatabaseSync(join(root, "state_5.sqlite"));
  t.after(() => db.close());
  db.exec("CREATE TABLE backing(id TEXT, rollout_path TEXT, archived INTEGER)");
  db.prepare("INSERT INTO backing VALUES (?, ?, 0)").run("same", selected);
  db.exec("CREATE VIEW threads AS SELECT * FROM backing");
  const service = createCodexDiscovery({ roots: [root] });
  assert.equal((await service.discover()).sessions[0].selectionState, "unresolved");
  db.exec("DROP VIEW threads; ALTER TABLE backing RENAME TO threads");
  assert.equal((await service.discover()).sessions[0].selectionState, "unresolved");
});

test("malformed or unknown-version databases leave multiple versions unresolved", async (t) => {
  const { root, put } = await fixture(t);
  await put(join(root, "sessions", "a.jsonl"), session("same", "A"));
  await put(join(root, "sessions", "b.jsonl"), session("same", "B"));
  await put(join(root, "state_5.sqlite"), "not sqlite");
  await put(join(root, "state_999.sqlite"), "not a supported schema");
  const service = createCodexDiscovery({ roots: [root] });
  const row = (await service.discover()).sessions[0];
  assert.equal(row.selectionState, "unresolved");
  await assert.rejects(service.resolve(row.sourceId), /unresolved/);
  assert.equal(row.versionCount, 2);
});

test("archived selection and DB-selected hardlink preserve exact current path", async (t) => {
  const { root, put } = await fixture(t);
  const original = await put(join(root, "archived_sessions", "a.jsonl"), session("archived"));
  const alias = join(root, "archived_sessions", "z.jsonl");
  await link(original, alias);
  const db = await stateDb(root, [["archived", alias, 1]]);
  t.after(() => db.close());
  const service = createCodexDiscovery({ roots: [root] });
  const row = (await service.discover()).sessions[0];
  assert.equal(row.selectionState, "current");
  assert.equal(row.archived, true);
  assert.equal(row.versionCount, 1);
  assert.equal((await service.resolve(row.sourceId)).sourcePath, alias);
  db.prepare("UPDATE threads SET archived = 0 WHERE id = ?").run("archived");
  await assert.rejects(service.resolve(row.sourceId), /changed/);
  const refreshed = (await service.discover()).sessions[0];
  assert.equal(refreshed.selectionState, "current");
  assert.equal(refreshed.archived, false, "Codex DB archive state wins over the physical directory");
  assert.equal((await service.resolve(refreshed.sourceId)).sourcePath, alias);
});

test("WAL selection is read from a private copy without modifying DB, WAL or SHM", async (t) => {
  const { readFile, stat } = await import("node:fs/promises");
  const { root, put } = await fixture(t);
  const stale = await put(join(root, "sessions", "stale.jsonl"), session("wal"));
  const current = await put(join(root, "sessions", "current.jsonl"), session("wal"));
  const db = await stateDb(root, [["wal", stale]]);
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  db.prepare("UPDATE threads SET rollout_path=? WHERE id=?").run(current, "wal");
  const paths = ["state_5.sqlite", "state_5.sqlite-wal", "state_5.sqlite-shm"].map((name) =>
    join(root, name)
  );
  const before = await Promise.all(
    paths.map(async (path) => ({ bytes: await readFile(path), info: await stat(path) }))
  );
  const service = createCodexDiscovery({ roots: [root] });
  const row = (await service.discover()).sessions[0];
  assert.equal(row.selectionState, "current");
  assert.equal((await service.resolve(row.sourceId)).sourcePath, current);
  for (let i = 0; i < paths.length; i++) {
    assert.deepEqual(await readFile(paths[i]), before[i].bytes);
    const info = await stat(paths[i]);
    assert.equal(info.mtimeMs, before[i].info.mtimeMs);
    assert.equal(info.ctimeMs, before[i].info.ctimeMs);
  }
});

test("logical identity preserves exact metadata ID, including whitespace differences", async (t) => {
  const { root, put } = await fixture(t);
  for (const [name, id] of [
    ["a", "thread a"],
    ["b", "thread  a"],
    ["c", "x".repeat(201)],
    ["d", "x".repeat(202)]
  ])
    await put(join(root, "sessions", `${name}.jsonl`), session(id, "Same title"));
  const rows = (await createCodexDiscovery({ roots: [root] }).discover()).sessions;
  assert.equal(rows.length, 4);
  assert.equal(rows.filter((row) => row.threadId !== undefined).length, 2);
  assert.equal(new Set(rows.map((row) => row.logicalId)).size, 4);
  const restarted = (await createCodexDiscovery({ roots: [root] }).discover()).sessions;
  for (const row of rows.filter((row) => row.threadId))
    assert.equal(restarted.find((other) => other.threadId === row.threadId).logicalId, row.logicalId);
});

test("truncated enumeration cannot label an unauthoritative sole candidate current", async (t) => {
  const { root, put } = await fixture(t);
  await put(join(root, "sessions", "a.jsonl"), session("same"));
  await put(join(root, "sessions", "b.jsonl"), session("same"));
  const service = createCodexDiscovery({ roots: [root], maxFiles: 1 });
  const listing = await service.discover();
  assert.equal(listing.truncated, true);
  assert.equal(listing.sessions.length, 1);
  assert.equal(listing.sessions[0].selectionState, "unresolved");
  await assert.rejects(service.resolve(listing.sessions[0].sourceId), /unresolved/);
});

test("state DB symlinks and oversized snapshots are refused without fallback among versions", async (t) => {
  const { truncate } = await import("node:fs/promises");
  const { root, put } = await fixture(t);
  await put(join(root, "sessions", "a.jsonl"), session("same"));
  await put(join(root, "sessions", "b.jsonl"), session("same"));
  const other = join(root, "outside");
  await mkdir(other);
  const db = await stateDb(other, [["same", join(root, "sessions", "a.jsonl")]]);
  db.close();
  await symlink(join(other, "state_5.sqlite"), join(root, "state_5.sqlite"));
  const service = createCodexDiscovery({ roots: [root] });
  assert.equal((await service.discover()).sessions[0].selectionState, "unresolved");
  await rm(join(root, "state_5.sqlite"));
  await writeFile(join(root, "state_5.sqlite"), "");
  await truncate(join(root, "state_5.sqlite"), 64 * 1024 * 1024 + 1);
  assert.equal((await service.discover()).sessions[0].selectionState, "unresolved");
});
