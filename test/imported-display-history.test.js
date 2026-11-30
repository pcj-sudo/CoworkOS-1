import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readImportedDisplayHistory } from "../dist/src/runtime/session-import/imported-display-history.js";
import { selectMainSession } from "../dist/src/runtime/main-session-selection.js";

test("import display reads selected durable branch, not compacted context or stale cache", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cowork-import-display-")));
  assert.ok(root.startsWith((await realpath(tmpdir())) + "/") && root.includes("/cowork-import-display-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "task-import-display";
  assert.equal(await readImportedDisplayHistory(root, id), undefined);
  const directory = join(root, id, "sessions/main/pi");
  await mkdir(directory, { recursive: true });
  await mkdir(join(root, id, "imports/codex"), { recursive: true });
  await writeFile(join(root, id, "imports/codex/manifest.json"), "{}");
  await assert.rejects(readImportedDisplayHistory(root, id), /no selected/);
  const session = SessionManager.create(root, directory);
  session.appendMessage({ role: "user", content: "original historical user", timestamp: 1 });
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "original historical assistant" }],
    api: "openai-responses",
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: "stop",
    timestamp: 2
  });
  const firstKept = session.getLeafId();
  session.appendCompaction("lossy checkpoint", firstKept, 300000);
  session.appendMessage({ role: "user", content: "latest user after checkpoint", timestamp: 3 });
  const file = session.getSessionFile();
  await writeFile(file, [session.getHeader(), ...session.getEntries()].map(JSON.stringify).join("\n") + "\n");
  await selectMainSession(root, id, file);
  const branch = await readImportedDisplayHistory(root, id);
  assert.ok(branch.some((e) => e.type === "compaction"));
  assert.ok(branch.some((e) => e.type === "message" && e.message.content === "original historical user"));
  assert.ok(branch.some((e) => e.type === "message" && e.message.role === "assistant"));
  assert.equal(
    branch.filter((e) => e.type === "message" && e.message.content === "latest user after checkpoint").length,
    1
  );
  assert.ok(!session.buildSessionContext().messages.some((m) => m.content === "original historical user"));
});
