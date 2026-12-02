import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, writeFile, readdir, rm, symlink, stat, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createSessionImportService } from "../dist/src/runtime/session-import/import-service.js";
import { validateColdPiSession, writeColdPiSession } from "../dist/src/runtime/session-import/pi-writer.js";
import { importHash, stableImportJson } from "../dist/src/storage/session-import-store.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { readMainSessionSelection } from "../dist/src/runtime/main-session-selection.js";

const text = "Keep the complete original request, including <system>literal text</system>.";
function rollout() {
  return (
    [
      {
        type: "session_meta",
        payload: { id: "thread-test", cwd: "/untrusted/source", timestamp: "2026-01-01T00:00:00Z" }
      },
      {
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] }
      },
      {
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell_command",
          call_id: "call-a",
          arguments: '{"command":"echo do-not-run","extra":"preserve"}'
        }
      },
      {
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call-a",
          output: "Complete result\n" + "Z".repeat(10000)
        }
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Recorded answer" }]
        }
      }
    ]
      .map(JSON.stringify)
      .join("\n") + "\n"
  );
}
async function fixture(t, options = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "cowork-import-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, "workspace");
  const sourcePath = join(base, "explicit.jsonl");
  await writeFile(sourcePath, rollout());
  const service = createSessionImportService({ workspaceRoot, ...options });
  const preview = () =>
    service.preview({ sourcePath, scope: { kind: "file", path: sourcePath }, selfContained: true });
  const prepare = async (extra = {}) => {
    const source = await preview();
    assert.equal(source.status, "supported", JSON.stringify(source.blockers));
    return service.prepare({
      ...source,
      api: "openai-responses",
      metadata: { goal: "Imported conversation" },
      ...extra
    });
  };
  return { base, workspaceRoot, sourcePath, service, preview, prepare };
}

test("native import publishes exactly one cold-readable Task, preserves private source and complete IR, and deduplicates", async (t) => {
  const f = await fixture(t);
  const first = await f.prepare();
  const duplicate = await f.prepare();
  assert.equal(first.importId, duplicate.importId);
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 0);
  const results = await Promise.all([f.service.commit(first.importId), f.service.commit(first.importId)]);
  assert.ok(results.every((r) => r.state === "committed"));
  const tasks = await new LocalWorkspaceStore(f.workspaceRoot).listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, "created");
  assert.equal(tasks[0].activeRunId, undefined);
  assert.equal(tasks[0].projectDirectory, undefined);
  const selection = await readMainSessionSelection(f.workspaceRoot, first.taskId);
  assert.ok(selection.sessionFile.startsWith(join(f.workspaceRoot, first.taskId)));
  const cold = SessionManager.open(selection.sessionFile);
  const messages = cold.buildSessionContext().messages;
  assert.ok(JSON.stringify(messages).includes(text));
  assert.ok(JSON.stringify(messages).includes("Z".repeat(10000)));
  assert.equal(
    await readFile(join(f.workspaceRoot, first.taskId, "imports", "codex", "source.jsonl"), "utf8"),
    rollout()
  );
  const report = await f.service.report(first.importId);
  assert.ok(JSON.stringify(report.records).includes("do-not-run"));
  assert.equal(report.manifest.target.api, "openai-responses");
  assert.equal(report.manifest.source.revision, first.revision);
  assert.equal((await stat(selection.sessionFile)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(f.workspaceRoot, first.taskId, "runs")), []);
  // A later real continuation is allowed to extend the selected native session;
  // replaying the import operation still returns the existing Task.
  cold.appendMessage({ role: "user", content: "A later continuation", timestamp: Date.now() });
  assert.equal((await f.service.commit(first.importId)).taskId, first.taskId);
});

test("deleted imports report missing and explicit reimport creates one new durable generation", async (t) => {
  const f = await fixture(t);
  const original = await f.prepare();
  await f.service.commit(original.importId);
  const receipt = join(f.workspaceRoot, ".session-imports", "operations", original.importId, "journal.json");
  const before = await readFile(receipt, "utf8");
  assert.equal(f.workspaceRoot, join(f.base, "workspace"));
  await new LocalWorkspaceStore(f.workspaceRoot).deleteTask(original.taskId);
  assert.equal((await f.service.status(original.importId)).state, "missing");
  assert.equal((await f.service.report(original.importId)).journal.state, "missing");
  await assert.rejects(f.service.commit(original.importId), /missing/);
  assert.equal(await readFile(receipt, "utf8"), before);
  const replacements = await Promise.all([f.prepare(), f.prepare()]);
  assert.equal(replacements[0].importId, replacements[1].importId);
  assert.notEqual(replacements[0].importId, original.importId);
  assert.notEqual(replacements[0].taskId, original.taskId);
  const restarted = createSessionImportService({ workspaceRoot: f.workspaceRoot });
  const result = await restarted.commit(replacements[0].importId);
  assert.equal(result.state, "committed");
  assert.equal((await f.prepare()).importId, result.importId);
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 1);
  assert.equal(await readFile(receipt, "utf8"), before);
  assert.equal(
    await readFile(join(f.workspaceRoot, result.taskId, "imports/codex/source.jsonl"), "utf8"),
    rollout()
  );
  // Deleting a replacement and reimporting again never revives a previous identity.
  await new LocalWorkspaceStore(f.workspaceRoot).deleteTask(result.taskId);
  const third = await f.prepare();
  assert.notEqual(third.taskId, result.taskId);
  assert.notEqual(third.taskId, original.taskId);
  await restarted.commit(third.importId);
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 1);
});

test("a surviving but damaged imported Task is not treated as a deleted Task", async (t) => {
  const f = await fixture(t);
  const original = await f.prepare();
  await f.service.commit(original.importId);
  const manifest = join(f.workspaceRoot, original.taskId, "imports/codex/manifest.json");
  assert.equal(await realpath(manifest), manifest);
  await rm(manifest);
  await assert.rejects(f.prepare(), /incomplete/);
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 1);
  assert.equal((await f.service.status(original.importId)).state, "failed");
});

for (const point of ["task-created", "session-written", "before-publish", "after-publish"]) {
  test(`transaction fault at ${point} never exposes a partial Task and retries stable ID`, async (t) => {
    let fired = false;
    const f = await fixture(t, {
      fault: (at) => {
        if (at === point && !fired) {
          fired = true;
          throw new Error("injected failure");
        }
      }
    });
    const operation = await f.prepare();
    if (point === "after-publish")
      assert.equal((await f.service.commit(operation.importId)).state, "committed");
    else {
      await assert.rejects(f.service.commit(operation.importId), /injected failure/);
      assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 0);
      assert.equal((await f.service.status(operation.importId)).state, "failed");
    }
    const restarted = createSessionImportService({ workspaceRoot: f.workspaceRoot });
    const result = await restarted.commit(operation.importId);
    assert.equal(result.taskId, operation.taskId);
    assert.equal(result.state, "committed");
    assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 1);
  });
}

test("source scope, symlinks, directories, bounds, and changed preview are rejected", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.service.preview({
      sourcePath: f.sourcePath,
      scope: { kind: "file", path: join(f.base, "different") },
      selfContained: true
    }),
    /scope/
  );
  const linked = join(f.base, "link.jsonl");
  await symlink(f.sourcePath, linked);
  await assert.rejects(
    f.service.preview({ sourcePath: linked, scope: { kind: "file", path: linked }, selfContained: true }),
    /symlink/
  );
  await assert.rejects(
    f.service.preview({ sourcePath: f.base, scope: { kind: "file", path: f.base }, selfContained: true }),
    /regular file/
  );
  const tiny = createSessionImportService({ workspaceRoot: f.workspaceRoot, maxSourceBytes: 8 });
  await assert.rejects(
    tiny.preview({
      sourcePath: f.sourcePath,
      scope: { kind: "file", path: f.sourcePath },
      selfContained: true
    }),
    /limit/
  );
  const preview = await f.preview();
  await writeFile(f.sourcePath, rollout() + "\n");
  await assert.rejects(
    f.service.prepare({ ...preview, api: "openai-responses", metadata: {} }),
    /changed since preview/
  );
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 0);
});

test("changed sources cannot publish; cancellation lasts until explicit prepare retry and preserves committed Tasks", async (t) => {
  const f = await fixture(t);
  const operation = await f.prepare();
  await writeFile(f.sourcePath, rollout() + "\n");
  await assert.rejects(f.service.commit(operation.importId), /changed since preview/);
  assert.equal((await f.service.cancel(operation.importId)).state, "cancelled");
  await writeFile(f.sourcePath, rollout());
  assert.equal((await f.service.commit(operation.importId)).state, "cancelled");
  const other = await f.prepare({ metadata: { goal: "Another import target" } });
  assert.equal(other.importId, operation.importId, "display title does not create another snapshot identity");
  assert.equal(other.state, "prepared", "fresh user selection explicitly retries cancellation");
  await f.service.commit(other.importId);
  assert.equal((await f.service.cancel(other.importId)).state, "committed");
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 1);
});

test("unverified self-contained sources and explicit inline budget overflow cannot create imports", async (t) => {
  const f = await fixture(t);
  const blocked = await f.service.preview({
    sourcePath: f.sourcePath,
    scope: { kind: "file", path: f.sourcePath },
    selfContained: false
  });
  assert.equal(blocked.status, "unsupported-required-format");
  await assert.rejects(
    f.service.prepare({ ...blocked, api: "openai-responses", metadata: {} }),
    /self-contained/
  );
  await assert.rejects(f.prepare({ maxInlineBytes: 100 }), /budget|limit/i);
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 0);
});

test("user-only native sessions explicitly flush and cold reopen without a synthetic assistant", async (t) => {
  const f = await fixture(t);
  const messages = [{ role: "user", content: "Only a user message", timestamp: 1 }];
  const written = await writeColdPiSession({
    directory: join(f.base, "native"),
    cwd: f.base,
    messages,
    importId: "user-only",
    manifest: {}
  });
  const cold = SessionManager.open(written.sessionFile);
  assert.deepEqual(cold.buildSessionContext().messages, messages);
  assert.equal(written.messagesSha256, importHash(stableImportJson(messages)));
  assert.equal(written.entriesSha256, importHash(stableImportJson(cold.getEntries())));
  assert.ok(cold.getHeader());
});

test("cold validation supports long UTF-8 lines and refuses a malformed or unfinished native tail", async (t) => {
  const f = await fixture(t);
  const messages = [{ role: "user", content: "🍒你好".repeat(16000), timestamp: 1 }];
  const written = await writeColdPiSession({
    directory: join(f.base, "native"),
    cwd: f.base,
    messages,
    importId: "long-unicode",
    manifest: {}
  });
  const original = await readFile(written.sessionFile, "utf8");
  await validateColdPiSession(written.sessionFile, written);
  await writeFile(written.sessionFile, original + "\n \t\n");
  await validateColdPiSession(written.sessionFile, written, { allowAppend: true });
  for (const [contents, error] of [
    [original + "{broken\n", SyntaxError],
    [original.replace("\n", "\n\n"), SyntaxError],
    [original.trimEnd(), /Incomplete native Pi session/]
  ]) {
    await writeFile(written.sessionFile, contents);
    await assert.rejects(validateColdPiSession(written.sessionFile, written, { allowAppend: true }), error);
    assert.equal(await readFile(written.sessionFile, "utf8"), contents, "validator must not repair the file");
  }
});

test("progress remains readable during commit and cancellation stops before publication", async (t) => {
  let entered;
  const atBoundary = new Promise((resolve) => {
    entered = resolve;
  });
  let release;
  const paused = new Promise((resolve) => {
    release = resolve;
  });
  const f = await fixture(t, {
    fault: async (point) => {
      if (point === "session-written") {
        entered();
        await paused;
      }
    }
  });
  const operation = await f.prepare();
  const pending = f.service.commit(operation.importId);
  await atBoundary;
  assert.equal((await f.service.status(operation.importId)).state, "session-written");
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 0);
  const cancellation = f.service.cancel(operation.importId);
  const marker = join(f.workspaceRoot, ".session-imports", "operations", operation.importId, "cancelled");
  for (let attempt = 0; ; attempt++) {
    try {
      await stat(marker);
      break;
    } catch (error) {
      if (error.code !== "ENOENT" || attempt > 1000) throw error;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  release();
  assert.equal((await pending).state, "cancelled");
  assert.equal((await cancellation).state, "cancelled");
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 0);
});

test("recovery validates the immutable imported prefix and detects tampering after continuation", async (t) => {
  const f = await fixture(t);
  const operation = await f.prepare();
  await f.service.commit(operation.importId);
  const journalPath = join(
    f.workspaceRoot,
    ".session-imports",
    "operations",
    operation.importId,
    "journal.json"
  );
  const journal = JSON.parse(await readFile(journalPath, "utf8"));
  // Model an interrupted process immediately after atomic publication but before
  // journal commit, then recover using a fresh service instance.
  journal.state = "session-written";
  await writeFile(journalPath, JSON.stringify(journal));
  const restarted = createSessionImportService({ workspaceRoot: f.workspaceRoot });
  assert.equal((await restarted.commit(operation.importId)).state, "committed");
  const selection = await readMainSessionSelection(f.workspaceRoot, operation.taskId);
  const lines = (await readFile(selection.sessionFile, "utf8")).trimEnd().split("\n").map(JSON.parse);
  const user = lines.find((entry) => entry.type === "message" && entry.message.role === "user");
  user.message.content = "Tampered historical input";
  await writeFile(selection.sessionFile, lines.map(JSON.stringify).join("\n") + "\n");
  await assert.rejects(restarted.commit(operation.importId), /imported prefix changed/);
  assert.equal((await new LocalWorkspaceStore(f.workspaceRoot).listTasks()).length, 1);
});
