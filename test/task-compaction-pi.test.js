import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PNG } from "pngjs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { startDashboard } from "./dashboard-fixture.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { auxiliaryRequestReply } from "./auxiliary-request.mjs";
import { parseCodexSnapshot, reduceCodexSnapshot } from "../dist/src/runtime/session-import/codex-format.js";
import { compileCodexHistory } from "../dist/src/runtime/session-import/codex-compiler.js";
import { writeColdPiSession } from "../dist/src/runtime/session-import/pi-writer.js";
import { importHash, stableImportJson } from "../dist/src/storage/session-import-store.js";
import { selectMainSession } from "../dist/src/runtime/main-session-selection.js";
import { readConstructedTaskContext } from "../dist/src/runtime/task-context-construction.js";

// The Dashboard starts the shipped Main CLI and a real Pi session. Only the
// external model endpoint is replaced; the source reader and copy service are real.
test(
  "old imported tool images survive explicit copy and real Pi resumes its prepared context once",
  { timeout: 60000 },
  async (t) => {
    const api = "openai-responses";
    const image = PNG.sync
      .write({ width: 1, height: 1, data: Buffer.from([30, 80, 120, 255]) })
      .toString("base64");
    let compressionCalls = 0;
    let imageCalls = 0;
    const mainRequests = [];
    const provider = await modelProtocolFixture(api, async (body) => {
      const auxiliary = auxiliaryRequestReply(body);
      if (auxiliary) return auxiliary;
      const wire = JSON.stringify(body);
      if (wire.includes("Explicitly authorized LOSSY compression for an independent conversation copy.")) {
        compressionCalls++;
        assert.equal(body.tools?.length ?? 0, 0);
        assert.match(wire, /OLD_SOURCE_QUESTION/);
        assert.match(wire, /LATEST_SOURCE_QUESTION/);
        const blocks = (body.input ?? []).flatMap((item) =>
          Array.isArray(item.content) ? item.content : []
        );
        const images = blocks.filter((block) => block.type === "input_image");
        const text = blocks
          .filter((block) => block.type === "input_text")
          .map((block) => block.text)
          .join("\n");
        assert.ok(!text.includes(image), "the old v1 image is not replayed as base64 text");
        assert.equal(images.length, 1);
        assert.equal(images[0].image_url, `data:image/png;base64,${image}`);
        imageCalls++;
        return {
          text: "PREPARED_COPY_EVIDENCE: screenshot observed, KEEP_IDENTIFIER /repo/design.ts; latest source question remains unresolved."
        };
      }
      mainRequests.push(body);
      const messages = body.input;
      const first = messages.find((message) => !["system", "developer"].includes(message.role));
      assert.match(JSON.stringify(first), /PREPARED_COPY_EVIDENCE/);
      assert.match(JSON.stringify(first), /Explicitly authorized LOSSY compressed copy/);
      assert.match(JSON.stringify(first), /Original task imported-parent, revision/);
      assert.equal((wire.match(/PREPARED_COPY_EVIDENCE/g) ?? []).length, 1);
      assert.ok(!wire.includes(image), "Main receives a summary, not the original base64 carrier");
      return { text: "COPY_RESUMED_SUCCESSFULLY: KEEP_IDENTIFIER retained." };
    });
    t.after(() => provider.close());
    const dashboard = await startDashboard({
      modelEndpoint: provider.baseUrl,
      model: "protocol-fixture",
      supportsImages: true,
      defaultProject: false,
      env: { COWORK_MODEL_API: api, COWORK_API: api }
    });
    t.after(() => dashboard.stop());
    const call = async (path, method = "GET", body) => {
      const response = await fetch(`${dashboard.base}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const value = await response.json();
      assert.ok(response.ok, `${response.status}: ${JSON.stringify(value)}`);
      return value;
    };
    const projectDirectory = join(dashboard.root, "shared-project");
    await mkdir(projectDirectory);
    const { project } = await call("/api/projects", "POST", {
      projectName: "Imported source",
      projectDirectory
    });
    await call("/api/tasks", "POST", {
      taskId: "imported-parent",
      goal: "Original imported conversation",
      projectId: project.projectId
    });
    const sourceRoot = join(dashboard.workspaceRoot, "imported-parent");
    const archive = join(sourceRoot, "imports", "codex");
    await mkdir(archive, { recursive: true });
    const entries = [
      { type: "session_meta", payload: { id: "synthetic-source-for-copy" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "OLD_SOURCE_QUESTION KEEP_IDENTIFIER /repo/design.ts" }]
        }
      },
      {
        type: "response_item",
        payload: { type: "function_call", call_id: "old-call", name: "old_screenshot", arguments: "{}" }
      },
      {
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "old-call",
          output: [
            { type: "input_text", text: "OLD_SCREENSHOT_RESULT" },
            { type: "input_image", image_url: `data:image/png;base64,${image}` }
          ]
        }
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Prior answer from imported source." }]
        }
      }
    ];
    const rawSource = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    const compiled = compileCodexHistory(
      reduceCodexSnapshot(parseCodexSnapshot(rawSource, { selfContained: true })),
      { api, strategy: "T" }
    );
    // Reconstruct the already-shipped v1 carrier. This is the form whose tool
    // output image was mistakenly encoded as ordinary JSON text in imported Tasks.
    compiled.manifest.compilerVersion = "codex-pi-nt-v1";
    for (const mapping of compiled.manifest.recordMappings) {
      const record = compiled.records.find((record) => record.id === mapping.recordId);
      if (record.kind !== "function_call_output") continue;
      const message = compiled.messages[mapping.messageIndex];
      const carrier = JSON.parse(
        typeof message.content === "string" ? message.content : message.content[0].text
      );
      carrier.source.output = record.raw.output;
      message.content = JSON.stringify(carrier);
    }
    compiled.manifest.messagesSha256 = importHash(stableImportJson(compiled.messages));
    const cold = await writeColdPiSession({
      directory: join(sourceRoot, "sessions", "main", "pi"),
      cwd: projectDirectory,
      messages: compiled.messages,
      importId: "synthetic-old-import",
      manifest: {},
      name: "Original imported conversation"
    });
    await writeFile(
      join(archive, "manifest.json"),
      JSON.stringify({ version: 1, compile: compiled.manifest, coldSession: cold })
    );
    await writeFile(join(archive, "records.json"), JSON.stringify(compiled.records));
    await writeFile(join(archive, "original.jsonl"), rawSource);
    await selectMainSession(dashboard.workspaceRoot, "imported-parent", cold.sessionFile);
    SessionManager.open(cold.sessionFile).appendMessage({
      role: "user",
      content: "LATEST_SOURCE_QUESTION",
      timestamp: 1000
    });
    const originalPaths = [
      join(sourceRoot, "task.json"),
      cold.sessionFile,
      join(archive, "manifest.json"),
      join(archive, "records.json"),
      join(archive, "original.jsonl"),
      join(sourceRoot, "sessions", "main", "selected-session.json")
    ];
    const originalBytes = await Promise.all(originalPaths.map((path) => readFile(path)));
    const copyRequest = { taskId: "compressed-child", requestId: randomUUID(), confirmLossy: true };
    const created = await call("/api/tasks/imported-parent/compact-copy", "POST", copyRequest);
    assert.equal(created.taskId, "compressed-child");
    assert.equal(created.contextPreparation.status, "ready");
    assert.equal(compressionCalls, 1);
    assert.equal(imageCalls, 1);
    assert.equal(mainRequests.length, 0, "preparation must not start either Main");
    const childRoot = join(dashboard.workspaceRoot, "compressed-child");
    const prepared = await readConstructedTaskContext(childRoot);
    assert.match(prepared.text, /PREPARED_COPY_EVIDENCE/);
    const run = async (prompt) => {
      await call("/api/tasks/compressed-child/run", "POST", { prompt });
      for (let attempt = 0; attempt < 600; attempt++) {
        const detail = await call("/api/tasks/compressed-child");
        if (!detail.runtime.active) {
          assert.equal(detail.task.status, "completed", JSON.stringify(detail));
          assert.ok(JSON.stringify(detail.messages).includes("COPY_RESUMED_SUCCESSFULLY"));
          return;
        }
        await delay(30);
      }
      assert.fail("compressed-copy Main did not finish");
    };
    await run("Continue from the explicit compressed copy.");
    await dashboard.restart();
    await run("Continue after restart without duplicating prepared context.");
    assert.equal(mainRequests.length, 2);
    assert.equal(compressionCalls, 1, "resuming Main never recompresses the source");
    const piDirectory = join(childRoot, "sessions", "main", "pi");
    const delivered = (await readdir(piDirectory))
      .filter((file) => file.endsWith(".jsonl"))
      .flatMap((file) =>
        SessionManager.open(join(piDirectory, file))
          .getEntries()
          .filter(
            (entry) => entry.type === "custom_message" && entry.customType === "cowork-prepared-context"
          )
      );
    assert.equal(delivered.length, 1, "the summary is durably delivered exactly once across restart");
    assert.equal(delivered[0].details.contextId, prepared.contextId);
    assert.deepEqual(await Promise.all(originalPaths.map((path) => readFile(path))), originalBytes);
    assert.deepEqual(
      await readdir(join(sourceRoot, "runs")).catch(() => []),
      [],
      "no Run ever started on the imported parent"
    );
  }
);
