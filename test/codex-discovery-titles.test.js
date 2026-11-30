import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm, realpath, stat, utimes, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { createCodexDiscovery } from "../dist/src/runtime/session-import/codex-discovery.js";
import { readCodexTitle, userTitle } from "../dist/src/runtime/session-import/codex-title-reader.js";

const row = (value) => JSON.stringify(value) + "\n";
const meta = (id, extra = {}) =>
  row({ type: "session_meta", payload: { id, cwd: "/synthetic/project", ...extra } });
const user = (text) =>
  row({
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] }
  });
const developer = (size) =>
  row({
    type: "response_item",
    payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "D".repeat(size) }] }
  });
const placeholder = "未命名 Codex 会话";
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-titles-")));
  await mkdir(join(root, "sessions"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (name, body) => {
    const path = join(root, "sessions", name);
    await writeFile(path, body);
    return path;
  };
  const calls = [];
  const reader = async (...args) => {
    const before = { ...args[2] };
    try {
      return await readCodexTitle(...args);
    } finally {
      calls.push({
        path: args[0],
        decoded: before.decoded - args[2].decoded,
        input: before.input - args[2].input
      });
    }
  };
  return { root, put, calls, reader };
}

for (const encoding of ["plain", "zstd", "multiframe"]) {
  test(`late real user title after 150KB bootstrap, ${encoding}`, async (t) => {
    const { root, put } = await fixture(t);
    const prefix =
      meta("late") +
      developer(150_000) +
      user("<environment_context>\nBOOTSTRAP_ONLY\n</environment_context>");
    const title = "修复发现标题 🧭 与 Unicode 边界";
    const suffix = user(title) + developer(1_000_000);
    const body =
      encoding === "plain"
        ? prefix + suffix
        : encoding === "zstd"
          ? zstdCompressSync(prefix + suffix)
          : Buffer.concat([
              zstdCompressSync(prefix.slice(0, 80_000)),
              zstdCompressSync(prefix.slice(80_000) + suffix)
            ]);
    await put(`late.jsonl${encoding === "plain" ? "" : ".zst"}`, body);
    const result = await createCodexDiscovery({ roots: [root] }).discover();
    assert.equal(result.sessions[0].title, title);
    assert.equal(result.sessions[0].threadId, "late");
    assert.equal(result.sessions[0].cwd, "/synthetic/project");
    assert.ok(!JSON.stringify(result).includes("BOOTSTRAP_ONLY"));
    assert.ok(!JSON.stringify(result).includes("D".repeat(100)));
  });
}

test("UTF8 and JSON records crossing read and Zstd frame boundaries", async (t) => {
  const { root, put } = await fixture(t);
  const title = "实际请求😀中文跨边界";
  const start = Buffer.from(meta("unicode") + developer(135_000));
  const bytes = Buffer.concat([start, Buffer.from(user(title))]);
  const emoji = bytes.indexOf(Buffer.from("😀"));
  await put(
    "unicode.jsonl.zst",
    Buffer.concat([
      zstdCompressSync(bytes.subarray(0, emoji + 1)),
      zstdCompressSync(bytes.subarray(emoji + 1))
    ])
  );
  assert.equal((await createCodexDiscovery({ roots: [root] }).discover()).sessions[0].title, title);
  // Position a multibyte character over the plain reader's 16KiB boundary too.
  const head = meta("plain-unicode");
  const opening = '{"type":"event_msg","payload":{"type":"user_message","message":"';
  const padding = " ".repeat(16383 - Buffer.byteLength(head + opening));
  await put("plain.jsonl", head + opening + padding + '😀边界"}}\n');
  const rows = (await createCodexDiscovery({ roots: [root] }).discover()).sessions;
  assert.equal(rows.find((entry) => entry.threadId === "plain-unicode").title, "😀边界");
});

test("whole environment context is not a human title; mentions and real instructions remain titles", async (t) => {
  const { root, put } = await fixture(t);
  await put(
    "empty.jsonl",
    meta("empty") +
      developer(150_000) +
      user("<environment_context>cwd: /private/bootstrap</environment_context>")
  );
  const result = await createCodexDiscovery({ roots: [root] }).discover();
  assert.equal(result.sessions[0].title, placeholder);
  assert.ok(!JSON.stringify(result).includes("/private/bootstrap"));
  assert.equal(
    userTitle(JSON.parse(user("Explain <environment_context> tags"))),
    "Explain <environment_context> tags"
  );
  assert.equal(
    userTitle(JSON.parse(user("<INSTRUCTIONS>My real instructions</INSTRUCTIONS>"))),
    "<INSTRUCTIONS>My real instructions</INSTRUCTIONS>"
  );
});

test("index and metadata titles skip expanded reads; index rename wins over cached user title", async (t) => {
  const { root, put, calls, reader } = await fixture(t);
  await put("index.jsonl", meta("indexed") + developer(150_000) + user("Not index"));
  await put("meta.jsonl", meta("metadata", { title: "Metadata title" }) + developer(150_000));
  const index = join(root, "session_index.jsonl");
  await writeFile(index, row({ id: "indexed", thread_name: "Index title" }));
  const service = createCodexDiscovery({ roots: [root] }, reader);
  assert.equal((await service.discover()).sessions.length, 2);
  assert.equal(calls.length, 0);
  await put("late.jsonl", meta("cached") + developer(150_000) + user("Human title"));
  let result = await service.discover();
  assert.equal(result.sessions.find((entry) => entry.threadId === "cached").title, "Human title");
  assert.equal(calls.length, 1);
  await service.discover();
  assert.equal(calls.length, 1);
  await writeFile(index, row({ id: "cached", thread_name: "Renamed in index" }));
  result = await service.discover();
  assert.equal(result.sessions.find((entry) => entry.threadId === "cached").title, "Renamed in index");
  assert.equal(calls.filter((entry) => entry.path.endsWith("late.jsonl")).length, 1);
});

test("expanded incomplete session_meta preserves exact ID/cwd without caching history", async (t) => {
  const { root, put, calls, reader } = await fixture(t);
  await put(
    "huge-meta.jsonl",
    meta(" exact id ", { developer_instructions: "PRIVATE_META".repeat(18_000) }) + user("Real user")
  );
  const service = createCodexDiscovery({ roots: [root] }, reader);
  const result = await service.discover();
  assert.equal(result.sessions[0].threadId, " exact id ");
  assert.equal(result.sessions[0].cwd, "/synthetic/project");
  assert.equal(result.sessions[0].title, "Real user");
  assert.ok(!JSON.stringify(result).includes("PRIVATE_META"));
  await service.discover();
  assert.equal(calls.length, 1);
});

test("per-file decoded and compressed input caps, scan budget, negative cache and pruning", async (t) => {
  const { root, put, calls, reader } = await fixture(t);
  const cap = 128 * 1024;
  const path = await put("z.jsonl", meta("outside-cap") + developer(150_000) + user("Too late"));
  const service = createCodexDiscovery(
    { roots: [root], maxTitleBytesPerFile: cap, maxTitleBytesPerScan: cap },
    reader
  );
  assert.equal((await service.discover()).sessions[0].title, placeholder);
  assert.ok(calls[0].decoded <= cap && calls[0].input <= cap);
  await service.discover();
  assert.equal(calls.length, 1, "unchanged cap miss is cached");
  const oldId = (await service.discover()).sessions[0].sourceId;
  await rm(path);
  assert.equal((await service.discover()).sessions.length, 0);
  await assert.rejects(service.resolve(oldId), /expired/);
  await put("z.jsonl", meta("outside-cap") + developer(150_000) + user("Too late"));
  await service.discover();
  assert.equal(calls.length, 2, "disappeared source was pruned");
  await put("a.jsonl", meta("second") + developer(150_000) + user("Second too late"));
  calls.length = 0;
  const bounded = createCodexDiscovery(
    { roots: [root], maxTitleBytesPerFile: cap, maxTitleBytesPerScan: cap },
    reader
  );
  const partialTitles = await bounded.discover();
  assert.ok(partialTitles.sessions.every((entry) => entry.title === placeholder));
  assert.equal(partialTitles.truncated, true, "scan-budget exhaustion reports incomplete titles");
  assert.ok(
    partialTitles.sessions.every((entry) => entry.selectionState === "single"),
    "title-only limits must not invent snapshot ambiguity"
  );
  assert.ok(calls.reduce((sum, call) => sum + call.decoded, 0) <= cap);
  assert.ok(calls.reduce((sum, call) => sum + call.input, 0) <= cap);
  calls.length = 0;
  assert.equal((await bounded.discover()).truncated, false);
  assert.equal(calls.length, 1, "scan-budget miss retries after earlier negative result is cached");
});

test("Zstd high expansion is bounded and capped misses are cached", async (t) => {
  const { root, put, calls, reader } = await fixture(t);
  await put(
    "bomb.jsonl.zst",
    zstdCompressSync(meta("bomb") + developer(5_000_000) + user("No scan this far"))
  );
  const cap = 64 * 1024;
  const service = createCodexDiscovery(
    { roots: [root], maxTitleBytesPerFile: cap, maxTitleBytesPerScan: cap },
    reader
  );
  assert.equal((await service.discover()).sessions[0].title, placeholder);
  assert.ok(calls[0].decoded <= cap && calls[0].input <= cap);
  await service.discover();
  assert.equal(calls.length, 1);
});

test("identity/ctime invalidate cache even with restored size+mtime; roots stay separate", async (t) => {
  const { root, put, calls, reader } = await fixture(t);
  const path = await put("mutable.jsonl", meta("same") + developer(150_000) + user("First title"));
  const service = createCodexDiscovery({ roots: [root] }, reader);
  const first = (await service.discover()).sessions[0];
  const before = await stat(path);
  await new Promise((resolve) => setTimeout(resolve, 15));
  await put("mutable.jsonl", meta("same") + developer(150_000) + user("Other title"));
  await utimes(path, before.atime, before.mtime);
  const second = (await service.discover()).sessions[0];
  assert.equal(second.title, "Other title");
  assert.notEqual(second.sourceId, first.sourceId);
  assert.equal(calls.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 15));
  await chmod(path, 0o600);
  await service.discover();
  assert.equal(calls.length, 3);
  const other = await fixture(t);
  await other.put("mutable.jsonl", meta("same") + developer(150_000) + user("Other root"));
  const result = await createCodexDiscovery({ roots: [root, other.root] }).discover();
  assert.deepEqual(
    new Set(result.sessions.map((entry) => entry.title)),
    new Set(["Other title", "Other root"])
  );
});

test("bad compressed files and transient reader failures do not poison other sources or cache", async (t) => {
  const { root, put, reader } = await fixture(t);
  await put("bad.jsonl.zst", Buffer.from("not zstd"));
  await put("good.jsonl", meta("good") + developer(150_000) + user("Recoverable title"));
  let fail = true;
  const service = createCodexDiscovery({ roots: [root] }, async (...args) => {
    if (fail) {
      fail = false;
      throw new Error("Synthetic transient read error");
    }
    return reader(...args);
  });
  assert.equal((await service.discover()).sessions.length, 2);
  const result = await service.discover();
  assert.equal(result.sessions.find((entry) => entry.threadId === "good").title, "Recoverable title");
});

test("expanded readers stop after first usable user and validate finite capped limits", async (t) => {
  const { root, put } = await fixture(t);
  const path = await put(
    "stop.jsonl",
    meta("stop") + developer(150_000) + user("First user") + developer(2_000_000)
  );
  const cap = 2 * 1024 * 1024;
  const budget = { decoded: cap, input: cap };
  const result = await readCodexTitle(path, cap, budget);
  assert.equal(userTitle(result.rows.at(-1)), "First user");
  assert.ok(cap - budget.decoded < 180_000);
  assert.ok(cap - budget.input < 180_000);
  assert.ok(JSON.stringify(result).length < 1000);
  for (const name of ["maxTitleBytesPerFile", "maxTitleBytesPerScan"]) {
    for (const value of [NaN, Infinity, -1, 0, 0.5, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => createCodexDiscovery({ roots: [root], [name]: value }), /Invalid/);
    }
  }
});

test("expanded headers normalize metadata titles, bound malformed fields, preserve top-level timestamp", async (t) => {
  const { root, put } = await fixture(t);
  const path = await put(
    "summary.jsonl",
    row({
      type: "session_meta",
      timestamp: "2025-01-02T03:04:05Z",
      payload: {
        id: "summary",
        cwd: "/synthetic/project",
        instructions: "X".repeat(150_000),
        title: " ".repeat(300) + " Normalized title "
      }
    }) + developer(1_000_000)
  );
  const cap = 2 * 1024 * 1024;
  const summary = await readCodexTitle(path, cap, { decoded: cap, input: cap });
  assert.ok(JSON.stringify(summary).length < 1000);
  const found = (await createCodexDiscovery({ roots: [root] }).discover()).sessions[0];
  assert.equal(found.title, "Normalized title");
  assert.equal(found.createdAt, "2025-01-02T03:04:05.000Z");
  const malformed = await put(
    "malformed.jsonl",
    meta("malformed", {
      cwd: { huge: "BAD_VALUE".repeat(20_000) },
      title: { huge: "BAD_TITLE".repeat(20_000) }
    }) + user("Actual human")
  );
  const invalidSummary = await readCodexTitle(malformed, cap, { decoded: cap, input: cap });
  assert.ok(JSON.stringify(invalidSummary).length < 1000);
  assert.equal(userTitle(invalidSummary.rows.at(-1)), "Actual human");
});

test("index for an expanded header stops at metadata, and index removal resumes user search", async (t) => {
  const { root, put, calls, reader } = await fixture(t);
  await put(
    "huge.jsonl",
    meta("indexed-huge", { instructions: "X".repeat(150_000) }) +
      developer(1_000_000) +
      user("Recovered after removal")
  );
  const index = join(root, "session_index.jsonl");
  await writeFile(index, row({ id: "indexed-huge", thread_name: "Index wins" }));
  const service = createCodexDiscovery({ roots: [root] }, reader);
  assert.equal((await service.discover()).sessions[0].title, "Index wins");
  assert.ok(calls[0].decoded < 180_000);
  await service.discover();
  assert.equal(calls.length, 1);
  await rm(index);
  assert.equal((await service.discover()).sessions[0].title, "Recovered after removal");
  assert.equal(calls.length, 2);
});

test("Zstd title probe stops compressed I/O as well as decoded output", async (t) => {
  const { randomBytes } = await import("node:crypto");
  const { put } = await fixture(t);
  const path = await put(
    "early.jsonl.zst",
    zstdCompressSync(
      meta("early") +
        developer(150_000) +
        user("Early title") +
        developer(1_000_000).replace("D".repeat(1_000_000), randomBytes(1_000_000).toString("base64"))
    )
  );
  const cap = 2 * 1024 * 1024;
  const budget = { decoded: cap, input: cap };
  const result = await readCodexTitle(path, cap, budget);
  assert.equal(userTitle(result.rows.at(-1)), "Early title");
  assert.ok(cap - budget.decoded < 180_000);
  // A compressed Zstd block (up to 128KiB) may contain both the title and
  // following text; still do not consume the remaining megabyte-long history.
  assert.ok(cap - budget.input < 160_000);
});
