import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, writeFile, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { PNG } from "pngjs";
const imageData = PNG.sync
  .write({ width: 1, height: 1, data: Buffer.from([1, 2, 3, 255]) })
  .toString("base64");
import { parseCodexSnapshot, reduceCodexSnapshot } from "../dist/src/runtime/session-import/codex-format.js";
import { compileCodexHistory } from "../dist/src/runtime/session-import/codex-compiler.js";
import { writeColdPiSession } from "../dist/src/runtime/session-import/pi-writer.js";
import { selectMainSession, readMainSessionSelection } from "../dist/src/runtime/main-session-selection.js";
import { importHash } from "../dist/src/storage/session-import-store.js";
import {
  upgradeImportedSession,
  readUpgradedImportManifest
} from "../dist/src/runtime/session-import/upgrade-imported-session.js";
import { readCodexImportProvenance } from "../dist/src/runtime/session-import/codex-import-provenance.js";

async function fixture(t, withImage = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cowork-upgrade-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const taskId = "task-test";
  const archive = join(root, taskId, "imports", "codex");
  await mkdir(archive, { recursive: true });
  const raw = Buffer.from(
    [
      { type: "session_meta", payload: { id: "thread-fixture", cwd: root } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "原文不能删 <literal>" }]
        }
      },
      ...(withImage
        ? [
            {
              type: "response_item",
              payload: { type: "function_call", name: "screenshot", call_id: "image-call", arguments: "{}" }
            },
            {
              type: "response_item",
              payload: {
                type: "function_call_output",
                call_id: "image-call",
                output: [
                  { type: "text", text: "screenshot result 完整文本" },
                  { type: "input_image", image_url: `data:image/png;base64,${imageData}` }
                ]
              }
            }
          ]
        : []),
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Original answer" }]
        }
      }
    ]
      .map(JSON.stringify)
      .join("\n") + "\n"
  );
  const history = reduceCodexSnapshot(parseCodexSnapshot(raw, { selfContained: true }));
  const compiled = compileCodexHistory(history, { api: "openai-responses", strategy: "T" });
  if (withImage) {
    for (const mapping of compiled.manifest.recordMappings) {
      const record = compiled.records.find((entry) => entry.id === mapping.recordId);
      if (record?.kind !== "function_call_output") continue;
      const message = compiled.messages[mapping.messageIndex];
      const envelope = JSON.parse(message.content[0].text);
      message.content = JSON.stringify({ ...envelope, source: record.raw });
    }
  }
  compiled.manifest.compilerVersion = "codex-pi-nt-v1";
  const cold = await writeColdPiSession({
    directory: join(root, taskId, "sessions", "main", "pi"),
    cwd: root,
    importId: "import-fixture",
    manifest: compiled.manifest,
    messages: compiled.messages
  });
  const manifest = {
    version: 1,
    importId: "import-fixture",
    source: { revision: importHash(raw), bytes: raw.length },
    target: { api: "openai-responses" },
    inlineBytes: compiled.manifest.inlineBytes,
    compile: compiled.manifest,
    coldSession: cold
  };
  const manifestBytes = JSON.stringify(manifest);
  await writeFile(join(archive, "source.jsonl"), raw);
  await writeFile(join(archive, "records.json"), JSON.stringify(compiled.records));
  await writeFile(join(archive, "manifest.json"), manifestBytes);
  const old = SessionManager.open(cold.sessionFile);
  old.appendThinkingLevelChange("high");
  old.appendModelChange("fixture-provider", "fixture-model");
  old.appendCustomEntry("fixture-label", { label: "keep me" });
  old.appendMessage({ role: "user", content: "latest failed user message 原样保留", timestamp: 10 });
  const before = await readFile(cold.sessionFile);
  await selectMainSession(root, taskId, cold.sessionFile);
  return {
    root,
    taskId,
    archive,
    cold,
    raw,
    manifestBytes,
    before,
    input: {
      workspaceRoot: root,
      taskId,
      expectedSessionFile: cold.sessionFile,
      expectedSessionSha256: importHash(before),
      expectedManifestSha256: importHash(manifestBytes),
      requestId: "request-fixture"
    }
  };
}

test("upgrade creates a cold-readable independent session and preserves original archive, tail and settings", async (t) => {
  const f = await fixture(t);
  const result = await upgradeImportedSession(f.input);
  assert.notEqual(result.sessionFile, f.cold.sessionFile);
  assert.equal(result.compilerVersion, "codex-pi-nt-v2");
  assert.deepEqual(await readFile(f.cold.sessionFile), f.before);
  assert.deepEqual(await readFile(join(f.archive, "source.jsonl")), f.raw);
  assert.equal(await readFile(join(f.archive, "manifest.json"), "utf8"), f.manifestBytes);
  const cold = SessionManager.open(result.sessionFile);
  const old = SessionManager.open(f.cold.sessionFile);
  assert.deepEqual(cold.buildSessionContext(), old.buildSessionContext());
  assert.deepEqual(
    cold
      .getEntries()
      .slice(-4)
      .map(({ parentId, ...entry }) => entry),
    old
      .getEntries()
      .slice(-4)
      .map(({ parentId, ...entry }) => entry)
  );
  const input = { workspaceRoot: f.root, taskId: f.taskId, messages: cold.buildSessionContext().messages };
  assert.equal((await readUpgradedImportManifest(input)).compile.compilerVersion, "codex-pi-nt-v2");
  assert.equal((await readCodexImportProvenance(input)).compile.compilerVersion, "codex-pi-nt-v2");
  const retry = await upgradeImportedSession(f.input);
  assert.equal(retry.reused, true);
  assert.equal(retry.sessionFile, result.sessionFile);
});

test("v1 tool-image upgrade preserves text and supports later native compaction in the same task", async (t) => {
  const f = await fixture(t, true);
  const result = await upgradeImportedSession(f.input);
  const manager = SessionManager.open(result.sessionFile);
  const messages = manager.buildSessionContext().messages;
  const images = messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((block) => block.type === "image") : []
  );
  assert.equal(images.length, 1);
  assert.equal(images[0].data, imageData);
  assert.ok(JSON.stringify(messages).includes("screenshot result 完整文本"));
  assert.equal(messages.at(-1).content, "latest failed user message 原样保留");
  const lastUser = manager
    .getEntries()
    .filter((entry) => entry.type === "message")
    .at(-1);
  manager.appendCompaction("User-authorized native summary", lastUser.id, 1000);
  const after = SessionManager.open(result.sessionFile);
  assert.ok(JSON.stringify(after.buildSessionContext().messages).includes("User-authorized native summary"));
  assert.equal((await readMainSessionSelection(f.root, f.taskId)).sessionFile, result.sessionFile);
  assert.deepEqual(await readFile(f.cold.sessionFile), f.before);
  // A compacted summary is ordinary native context, not falsely authorized import carriers.
  await assert.rejects(
    readCodexImportProvenance({
      workspaceRoot: f.root,
      taskId: f.taskId,
      messages: after.buildSessionContext().messages
    }),
    /prefix/
  );
});

for (const target of ["session", "manifest", "archive"]) {
  test(`upgrade rejects changed ${target} and retains original selection`, async (t) => {
    const f = await fixture(t);
    const path =
      target === "session"
        ? f.cold.sessionFile
        : join(f.archive, target === "manifest" ? "manifest.json" : "source.jsonl");
    await writeFile(path, (await readFile(path, "utf8")) + "\n");
    await assert.rejects(upgradeImportedSession(f.input), /changed|mismatch/);
    assert.equal((await readMainSessionSelection(f.root, f.taskId)).sessionFile, f.cold.sessionFile);
  });
}

test("selected revision with missing sidecar fails closed; original branch remains readable", async (t) => {
  const f = await fixture(t);
  const result = await upgradeImportedSession(f.input);
  const sidecar = join(f.archive, "upgrades", `${importHash(result.sessionFile)}.json`);
  await writeFile(sidecar, "{}");
  await assert.rejects(
    readUpgradedImportManifest({
      workspaceRoot: f.root,
      taskId: f.taskId,
      messages: SessionManager.open(result.sessionFile).buildSessionContext().messages
    }),
    /provenance/
  );
  await selectMainSession(f.root, f.taskId, f.cold.sessionFile);
  assert.equal(
    await readUpgradedImportManifest({
      workspaceRoot: f.root,
      taskId: f.taskId,
      messages: SessionManager.open(f.cold.sessionFile).buildSessionContext().messages
    }),
    undefined
  );
});
