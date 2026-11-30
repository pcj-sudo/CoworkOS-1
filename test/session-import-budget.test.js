import assert from "node:assert/strict";
import { test } from "node:test";
import { compactImportedPreparation } from "../dist/src/runtime/session-import/native-compaction.js";
import {
  assertImportedContextBudget,
  assertImportedModelVisibility,
  guardImportedContext
} from "../dist/src/runtime/session-import/continuation-guard.js";

test("bounded compaction packs adjacent short blocks into one request", async () => {
  const calls = [];
  const event = {
    signal: new AbortController().signal,
    preparation: {
      messagesToSummarize: Array.from({ length: 40 }, (_, i) => ({
        role: "user",
        content: [{ type: "text", text: `EVIDENCE_${i}` }]
      })),
      turnPrefixMessages: [],
      firstKeptEntryId: "tail",
      tokensBefore: 123,
      fileOps: { read: new Set(), edited: new Set(), written: new Set() }
    }
  };
  const streams = {
    streamSimple(model, context, options) {
      calls.push({ context, options });
      return {
        result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "checkpoint" }] })
      };
    }
  };
  const result = await compactImportedPreparation(
    event,
    { contextWindow: 131072, maxTokens: 2048, input: ["text"] },
    streams,
    {}
  );
  assert.equal(calls.length, 1);
  assert.equal(result.firstKeptEntryId, "tail");
  assert.equal(calls[0].options.signal, event.signal);
  for (let i = 0; i < 40; i++) assert.ok(JSON.stringify(calls[0].context).includes(`EVIDENCE_${i}`));
  assert.ok(!JSON.stringify(calls[0].context).includes("toolsAdded"));
});

test("bounded compaction delivers source images as real blocks in source order", async () => {
  const image = {
    type: "image",
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH6sAAAAASUVORK5CYII="
  };
  const calls = [];
  const event = {
    signal: new AbortController().signal,
    preparation: {
      messagesToSummarize: [
        {
          role: "user",
          content: [{ type: "text", text: "BEFORE_IMAGE" }, image, { type: "text", text: "AFTER_IMAGE" }]
        }
      ],
      turnPrefixMessages: [],
      firstKeptEntryId: "tail",
      tokensBefore: 123,
      fileOps: { read: new Set(), edited: new Set(), written: new Set() }
    }
  };
  const streams = {
    streamSimple(model, context) {
      calls.push(context);
      return {
        result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "checkpoint" }] })
      };
    }
  };
  await compactImportedPreparation(
    event,
    { contextWindow: 65536, maxTokens: 2048, input: ["text", "image"] },
    streams,
    {}
  );
  assert.equal(calls.length, 4, "text/image/text map and one reduce");
  assert.ok(JSON.stringify(calls[0]).includes("BEFORE_IMAGE"));
  assert.deepEqual(
    calls[1].messages
      .find((message) => message.role === "user")
      .content.find((block) => block.type === "image"),
    image
  );
  assert.ok(JSON.stringify(calls[2]).includes("AFTER_IMAGE"));
  assert.equal(event.preparation.messagesToSummarize[0].content[1], image);
});

test("bounded hook preserves source on failure/cancel and never retries or silently truncates", async () => {
  const controller = new AbortController();
  const event = {
    signal: controller.signal,
    preparation: {
      messagesToSummarize: [{ role: "user", content: "source 🍒".repeat(20000) }],
      turnPrefixMessages: [],
      firstKeptEntryId: "keep-original",
      tokensBefore: 200000,
      fileOps: { read: new Set(), edited: new Set(), written: new Set() }
    }
  };
  const original = JSON.stringify(event.preparation.messagesToSummarize);
  const model = { contextWindow: 65536, maxTokens: 2048, input: ["text"] };
  let calls = 0;
  const streams = {
    streamSimple() {
      calls++;
      return { result: async () => ({ stopReason: "error", content: [] }) };
    }
  };
  await assert.rejects(compactImportedPreparation(event, model, streams, {}), /checkpoint not committed/);
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(event.preparation.messagesToSummarize), original);
  controller.abort();
  await assert.rejects(compactImportedPreparation(event, model, streams, {}), /abort/i);
  assert.equal(calls, 1);
});

test("import preflight accounts for full system/tools and output reserve without truncation", () => {
  const source = {
    messages: [{ role: "user", content: "FULL_SOURCE" }],
    tools: [{ name: "current_tool", description: "x".repeat(80000) }],
    systemPrompt: "current instructions"
  };
  const original = JSON.stringify(source);
  assert.throws(() => assertImportedContextBudget(source, 32768, 16384), /exceeds the context window/);
  assert.equal(JSON.stringify(source), original);
  assert.doesNotThrow(() => assertImportedContextBudget(source, 65536, 16384));
  const imageContext = {
    messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AA==" }] }]
  };
  assert.throws(() => assertImportedModelVisibility(imageContext, ["text"]), /No image was silently omitted/);
  assert.doesNotThrow(() => assertImportedModelVisibility(imageContext, ["text", "image"]));
  assert.throws(() => assertImportedContextBudget(source, 65536, 60000), /exceeds the context window/);
});

test("import preflight refuses before provider transport and preserves normal sessions", async () => {
  let called = 0;
  const streams = {
    stream() {
      called++;
      throw new Error("provider should not be called");
    },
    streamSimple() {
      called++;
      throw new Error("provider should not be called");
    }
  };
  assert.equal(guardImportedContext(streams, false), streams);
  const wrapped = guardImportedContext(streams, true);
  const stream = wrapped.streamSimple(
    { id: "small", provider: "fixture", api: "openai-completions", contextWindow: 16000, maxTokens: 100 },
    { messages: [{ role: "user", content: "source" }] }
  );
  const result = await stream.result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /exceeds the context window/);
  assert.equal(called, 0);
});
