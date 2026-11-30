import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import {
  alignMainSessionSelection,
  mainSessionSelectionPath,
  readMainSessionSelection,
  selectMainSession
} from "../dist/src/runtime/main-session-selection.js";
import {
  beginMessageEditTransaction,
  rollbackMessageEditTransaction
} from "../dist/src/runtime/main-message-edit-transaction.js";
import { resolveCliSession } from "../scripts/cli-session.mjs";
import { alignSelectedTaskSession, restorePendingTaskInput } from "../scripts/main-session.mjs";
import { saveMainInput } from "../dist/src/runtime/main-continuation.js";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "atria-selected-main-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  await mkdir(project);
  const workspace = join(root, "workspace");
  await new LocalWorkspaceStore(workspace).createTask("task", {
    goal: "imported",
    projectDirectory: project
  });
  const directory = join(workspace, "task", "sessions/main/pi");
  const create = async (text) => {
    const session = SessionManager.create(project, directory);
    session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
    // A user-only imported prefix must survive a cold open.
    await writeFile(
      session.getSessionFile(),
      [session.getHeader(), ...session.getEntries()].map(JSON.stringify).join("\n") + "\n"
    );
    return session.getSessionFile();
  };
  return { root, project, workspace, directory, create };
}

test("managed selection survives cold reads independently of message edit versions", async (t) => {
  const f = await fixture(t);
  assert.equal(await readMainSessionSelection(f.workspace, "task"), undefined);
  const path = await f.create("imported prefix");
  await selectMainSession(f.workspace, "task", path);
  const newer = await f.create("abandoned newer branch");
  assert.notEqual(path, newer);
  assert.equal((await readMainSessionSelection(f.workspace, "task")).sessionFile, path);
  const chosen = await resolveCliSession({
    args: ["--continue"],
    workspaceRoot: f.workspace,
    projectDirectory: f.project,
    agentDir: join(f.root, "agent"),
    explicitTaskId: "task",
    env: {}
  });
  assert.equal(chosen.sessionPath, path);
  assert.equal(chosen.sessionDirectory, f.directory);
  assert.equal(chosen.taskId, "task");
  await assert.rejects(readFile(join(f.workspace, "task", "sessions/main/versions.json")), {
    code: "ENOENT"
  });
});

test("selection rejects arbitrary files, sibling Tasks, traversal and symlink escapes", async (t) => {
  const f = await fixture(t);
  const path = await f.create("safe");
  const outside = join(f.root, "outside.jsonl");
  await writeFile(outside, await readFile(path));
  await assert.rejects(selectMainSession(f.workspace, "task", outside), /managed/);
  await assert.rejects(selectMainSession(f.workspace, "../task", path), /Task ID/);
  await assert.rejects(selectMainSession(f.workspace, "other", path), /managed/);
  const link = join(f.directory, "escape.jsonl");
  await symlink(outside, link);
  await assert.rejects(selectMainSession(f.workspace, "task", link), /escapes/);
  await selectMainSession(f.workspace, "task", path);
  await rm(path);
  await symlink(outside, path);
  await assert.rejects(readMainSessionSelection(f.workspace, "task"), /escapes/);
});

test("missing or invalid selected files fail closed rather than selecting a newer branch", async (t) => {
  const f = await fixture(t);
  const path = await f.create("selected");
  await selectMainSession(f.workspace, "task", path);
  await f.create("wrong");
  await rm(path);
  await assert.rejects(readMainSessionSelection(f.workspace, "task"), { code: "ENOENT" });
  await writeFile(
    mainSessionSelectionPath(f.workspace, "task"),
    JSON.stringify({ version: 1, taskId: "other", sessionFile: path })
  );
  await assert.rejects(readMainSessionSelection(f.workspace, "task"), /Invalid/);
});

test("CWD remapping cold-writes and selects a fork without altering imported source", async (t) => {
  const f = await fixture(t);
  const path = await f.create("complete imported prefix");
  const before = await readFile(path, "utf8");
  await selectMainSession(f.workspace, "task", path);
  await f.create("abandoned");
  const moved = join(f.root, "moved");
  await mkdir(moved);
  await new LocalWorkspaceStore(f.workspace).updateTask("task", { projectDirectory: moved });
  const chosen = await resolveCliSession({
    args: ["--continue"],
    workspaceRoot: f.workspace,
    projectDirectory: moved,
    agentDir: join(f.root, "agent"),
    explicitTaskId: "task",
    env: {}
  });
  assert.equal(chosen.projectDirectory, moved);
  assert.equal(chosen.sessionPath, path);
  // Discovery does not mutate the branch before the launcher acquires project execution.
  assert.equal((await readMainSessionSelection(f.workspace, "task")).sessionFile, path);
  const result = await alignSelectedTaskSession(path, f.directory, moved, f.workspace, "task");
  assert.notEqual(result, path);
  assert.equal((await readMainSessionSelection(f.workspace, "task")).sessionFile, result);
  const reopened = SessionManager.open(result);
  assert.equal(reopened.getCwd(), moved);
  assert.equal(reopened.getBranch()[0].message.content, "complete imported prefix");
  assert.equal(await readFile(path, "utf8"), before);
  assert.equal((await alignMainSessionSelection(f.workspace, "task", moved)).sessionFile, result);
});

test("pending accepted input is recovered onto the selected imported prefix exactly once", async (t) => {
  const f = await fixture(t);
  const path = await f.create("prefix");
  await selectMainSession(f.workspace, "task", path);
  await f.create("abandoned");
  const input = join(f.root, "pending.json");
  await saveMainInput(input, {
    version: 1,
    source: "composer",
    prompt: "continue",
    taskId: "task",
    runId: "run",
    messageId: "message",
    submittedAt: Date.now()
  });
  for (let i = 0; i < 2; i++) await restorePendingTaskInput(f.directory, f.project, input, path);
  const messages = SessionManager.open(path).buildSessionContext().messages;
  assert.equal(messages.length, 2);
  assert.equal(messages[0].content, "prefix");
  assert.match(JSON.stringify(messages[1].content), /continue/);
});

test("failed message edit restores the prior independent selection, including absent selection", async (t) => {
  for (const selected of [false, true]) {
    const f = await fixture(t);
    const original = await f.create("prefix");
    if (selected) await selectMainSession(f.workspace, "task", original);
    await beginMessageEditTransaction(f.workspace, "task", "run", {}, { editId: "edit", prompt: "replace" });
    await selectMainSession(f.workspace, "task", await f.create("replacement"));
    await rollbackMessageEditTransaction(f.workspace, "task");
    assert.equal(
      (await readMainSessionSelection(f.workspace, "task"))?.sessionFile,
      selected ? original : undefined
    );
  }
});
