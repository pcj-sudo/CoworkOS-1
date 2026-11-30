import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { test } from "node:test";
import { acquireCodexLineage, CodexLineageError } from "../dist/src/runtime/session-import/codex-lineage.js";
const parent = "01922222-2222-7222-8222-222222222222";
const child = "01933333-3333-7333-8333-333333333333";
const raw = (rows) => Buffer.from(rows.map(JSON.stringify).join("\n") + "\n");
const meta = (ordinal, id, extra = {}) => ({
  ordinal,
  type: "session_meta",
  payload: { id, history_mode: "paginated", ...extra }
});
const item = (ordinal, text) => ({
  ordinal,
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }] }
});
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-lineage-")));
  const sessions = join(root, "sessions", "2026", "11", "20");
  await mkdir(sessions, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = (id, z = false) => join(sessions, `rollout-2026-11-20T00-00-00-${id}.jsonl${z ? ".zst" : ""}`);
  const put = async (id, rows, z = false) => {
    const bytes = raw(rows);
    await writeFile(path(id, z), z ? zstdCompressSync(bytes) : bytes);
    return path(id, z);
  };
  return { root, sessions, path, put };
}
const reject = (p, code) => assert.rejects(p, (e) => e instanceof CodexLineageError && e.code === code);
test("nested compressed parent exact byte/ordinal cutoff archives full bytes but excludes later records", async (t) => {
  const f = await fixture(t);
  const prefix = [meta(0, parent), item(1, "included Unicode 🍒")];
  const p = await f.put(parent, [...prefix, item(2, "excluded")], true);
  const c = await f.put(child, [
    meta(2, child, {
      history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: raw(prefix).length }
    }),
    item(3, "child")
  ]);
  const result = await acquireCodexLineage({ sourcePath: c, codexRoot: f.root });
  assert.equal(result.objects.length, 2);
  assert.equal(result.objects[0].path, p);
  assert.equal(result.objects[0].rolloutId, parent);
  assert.equal(result.lineage.selectedThreadId, child);
  assert.deepEqual(
    result.records.map((r) => r.ordinal),
    [0, 1, 2, 3]
  );
  assert.ok(!result.raw.toString().includes("excluded"));
  assert.equal(result.objects[0].encoding, "jsonl.zst");
});
test("single selected file works without ambient root and preserves duplicate metadata", async (t) => {
  const f = await fixture(t);
  const c = await f.put(child, [meta(0, child), meta(1, child), item(2, "local")], true);
  const r = await acquireCodexLineage({ sourcePath: c });
  assert.equal(r.objects.length, 1);
  assert.equal(r.records.length, 3);
});
test("requires explicit dependency scope and rejects missing and cyclic ancestors", async (t) => {
  const f = await fixture(t);
  const c = await f.put(child, [
    meta(2, child, { history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: 12 } }),
    item(3, "child")
  ]);
  await reject(acquireCodexLineage({ sourcePath: c }), "missing");
  await reject(acquireCodexLineage({ sourcePath: c, codexRoot: f.root }), "missing");
  await f.put(parent, [
    meta(2, parent, { history_base: { thread_id: child, end_ordinal_exclusive: 2, end_byte_offset: 12 } }),
    item(3, "parent")
  ]);
  await reject(acquireCodexLineage({ sourcePath: c, codexRoot: f.root }), "cycle");
});
test("rejects mismatched byte/ordinal boundary, midline cutoff and overflow", async (t) => {
  const f = await fixture(t);
  const prefix = [meta(0, parent), item(1, "first")];
  await f.put(parent, [...prefix, item(2, "later")]);
  for (const [end, bytes] of [
    [2, raw([...prefix, item(2, "later")]).length],
    [2, raw(prefix).length - 1],
    [Number.MAX_SAFE_INTEGER + 1, raw(prefix).length]
  ]) {
    const c = await f.put(child, [
      meta(end, child, {
        history_base: { thread_id: parent, end_ordinal_exclusive: end, end_byte_offset: bytes }
      }),
      item(end + 1, "child")
    ]);
    await assert.rejects(acquireCodexLineage({ sourcePath: c, codexRoot: f.root }));
  }
});
test("rejects missing local ordinals and a child metadata boundary inconsistent with its base", async (t) => {
  const f = await fixture(t);
  const prefix = [meta(0, parent), item(1, "parent")];
  await f.put(parent, prefix);
  let c = await f.put(child, [
    meta(3, child, {
      history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: raw(prefix).length }
    }),
    item(4, "child")
  ]);
  await reject(acquireCodexLineage({ sourcePath: c, codexRoot: f.root }), "invalid-ordinal");
  c = await f.put(child, [meta(0, child), item(2, "missing ordinal one")]);
  await reject(acquireCodexLineage({ sourcePath: c }), "invalid-ordinal");
});
test("rejects duplicate immutable rollout IDs", async (t) => {
  const f = await fixture(t);
  const c = await f.put(child, [meta(0, child), item(1, "one")]);
  await mkdir(join(f.root, "archived_sessions"));
  await writeFile(
    join(f.root, "archived_sessions", `rollout-2026-11-20T00-00-00-${child}.jsonl`),
    raw([meta(0, child)])
  );
  await reject(acquireCodexLineage({ sourcePath: c, codexRoot: f.root }), "ambiguous");
});
test("rejects source and ancestor-directory symlinks", async (t) => {
  const f = await fixture(t);
  const c = await f.put(child, [meta(0, child), item(1, "one")]);
  const link = join(f.sessions, "link.jsonl");
  await symlink(c, link);
  await assert.rejects(acquireCodexLineage({ sourcePath: link }));
  const parentLink = join(f.root, "alias");
  await symlink(f.sessions, parentLink);
  await assert.rejects(
    acquireCodexLineage({ sourcePath: join(parentLink, `rollout-2026-11-20T00-00-00-${child}.jsonl`) })
  );
});
test("bounded decoding and unsafe JSON numbers fail before constructing false context", async (t) => {
  const f = await fixture(t);
  const c = await f.put(child, [meta(0, child), item(1, "x".repeat(10000))], true);
  await assert.rejects(acquireCodexLineage({ sourcePath: c, maxBytes: 1000 }));
  const path = f.path(parent);
  await writeFile(
    path,
    '{"ordinal":9007199254740993,"type":"session_meta","payload":{"id":"x","history_mode":"paginated"}}\n'
  );
  await assert.rejects(acquireCodexLineage({ sourcePath: path }));
});

test("independent raw/decoded budgets accept the exact aggregate boundary and reject one byte over", async (t) => {
  const f = await fixture(t);
  const prefix = [meta(0, parent), item(1, "p".repeat(600))];
  const parentRows = [...prefix, item(2, "excluded but still budgeted")];
  await f.put(parent, parentRows);
  const childRows = [
    meta(2, child, {
      history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: raw(prefix).length }
    }),
    item(3, "c".repeat(600))
  ];
  const c = await f.put(child, childRows);
  const perFile = Math.max(raw(parentRows).length, raw(childRows).length);
  const total = raw(parentRows).length + raw(childRows).length;
  const input = {
    sourcePath: c,
    codexRoot: f.root,
    limits: { maxCompressedBytes: perFile, maxRawBytes: total, maxDecodedBytes: total }
  };
  const r = await acquireCodexLineage(input);
  assert.equal(r.objects.length, 2);
  assert.ok(r.raw.length > perFile);
  for (const [key, kind] of [
    ["maxRawBytes", "raw"],
    ["maxDecodedBytes", "decoded"]
  ]) {
    await assert.rejects(
      acquireCodexLineage({ ...input, limits: { ...input.limits, [key]: total - 1 } }),
      (e) =>
        e instanceof CodexLineageError &&
        e.code === "cap" &&
        e.message.includes(`lineage ${kind} limit: actual ${total} bytes exceeds allowed ${total - 1} bytes`)
    );
  }
  await assert.rejects(
    acquireCodexLineage({ ...input, limits: { ...input.limits, maxCompressedBytes: perFile - 1 } }),
    /physical source raw limit/
  );
  // The legacy maxBytes override still means per-file raw plus aggregate decoded,
  // even if the new explicit limits would otherwise allow the chain.
  await assert.rejects(acquireCodexLineage({ ...input, maxBytes: perFile }), /lineage decoded limit/);
});

test("compressed ancestors honor aggregate decoded remaining budget before full expansion", async (t) => {
  const f = await fixture(t);
  const prefix = [meta(0, parent), item(1, "p".repeat(2000))];
  const parentRows = [...prefix, item(2, "excluded".repeat(200))];
  await f.put(parent, parentRows, true);
  const childRows = [
    meta(2, child, {
      history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: raw(prefix).length }
    }),
    item(3, "c".repeat(2000))
  ];
  const c = await f.put(child, childRows, true);
  const total = raw(parentRows).length + raw(childRows).length;
  const input = { sourcePath: c, codexRoot: f.root, limits: { maxDecodedBytes: total } };
  assert.equal((await acquireCodexLineage(input)).objects.length, 2);
  await assert.rejects(
    acquireCodexLineage({ ...input, limits: { maxDecodedBytes: total - 1 } }),
    (e) =>
      e instanceof CodexLineageError && e.code === "cap" && e.message.includes(`allowed ${total - 1} bytes`)
  );
});

test("skippable Zstd frame inflation counts as raw source bytes despite tiny decoded history", async (t) => {
  const f = await fixture(t);
  const prefix = [meta(0, parent), item(1, "parent")];
  const p = await f.put(parent, prefix, true);
  const c = await f.put(
    child,
    [
      meta(2, child, {
        history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: raw(prefix).length }
      }),
      item(3, "child")
    ],
    true
  );
  const skip = Buffer.alloc(1032);
  skip.writeUInt32LE(0x184d2a50, 0);
  skip.writeUInt32LE(1024, 4);
  const parentRaw = Buffer.concat([skip, zstdCompressSync(raw(prefix))]);
  const childRaw = Buffer.concat([
    skip,
    zstdCompressSync(
      raw([
        meta(2, child, {
          history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: raw(prefix).length }
        }),
        item(3, "child")
      ])
    )
  ]);
  await writeFile(p, parentRaw);
  await writeFile(c, childRaw);
  const total = parentRaw.length + childRaw.length;
  const input = {
    sourcePath: c,
    codexRoot: f.root,
    limits: {
      maxCompressedBytes: Math.max(parentRaw.length, childRaw.length),
      maxRawBytes: total,
      maxDecodedBytes: 4096
    }
  };
  assert.equal((await acquireCodexLineage(input)).objects.length, 2);
  await assert.rejects(
    acquireCodexLineage({ ...input, limits: { ...input.limits, maxRawBytes: total - 1 } }),
    /lineage raw limit: actual .* bytes exceeds allowed .* bytes/
  );
});

test("lineage raw budget validates positive safe integers through the acquisition wrapper", async (t) => {
  const f = await fixture(t);
  const c = await f.put(child, [meta(0, child), item(1, "local")]);
  for (const maxRawBytes of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(
      acquireCodexLineage({ sourcePath: c, limits: { maxRawBytes } }),
      /maxRawBytes must be a positive safe integer/
    );
  }
});
