import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAuxiliaryModelDiagnostics } from "../dist/src/runtime/auxiliary-model-diagnostics.js";

test("auxiliary outcomes persist safe terminal fields in submission order", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cowork-aux-diag-")));
  assert.ok(root.startsWith((await realpath(tmpdir())) + "/") && root.includes("/cowork-aux-diag-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logger = createAuxiliaryModelDiagnostics(root, "task-test", "main-test");
  logger.record("title", {
    status: "succeeded",
    attempts: 2,
    elapsedMs: 20,
    result: "unchanged",
    secret: "PRIVATE"
  });
  logger.record("estimate", {
    status: "failed",
    attempts: 3,
    elapsedMs: 30,
    reason: "invalid_response",
    text: "PRIVATE"
  });
  assert.deepEqual(await logger.close(), { persisted: true });
  const file = join(root, "task-test/sessions/main/main-test-auxiliary-outcomes.jsonl");
  const bytes = await readFile(file, "utf8");
  assert.ok(!bytes.includes("PRIVATE"));
  const rows = bytes.trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].result, "unchanged");
  assert.equal(rows[1].reason, "invalid_response");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test("diagnostic persistence failure does not throw or mask model settlement", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cowork-aux-diag-fail-")));
  assert.ok(root.startsWith((await realpath(tmpdir())) + "/") && root.includes("/cowork-aux-diag-fail-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "task-test"), "not a directory");
  const logger = createAuxiliaryModelDiagnostics(root, "task-test", "main-test");
  logger.record("estimate", { status: "failed", attempts: 3, elapsedMs: 30, reason: "timeout" });
  assert.deepEqual(await logger.close(), { persisted: false });
});
