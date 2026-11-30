import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { PNG } from "pngjs";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createCoworkModel } from "../dist/src/runtime/model-profile.js";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { parseCodexSnapshot, reduceCodexSnapshot } from "../dist/src/runtime/session-import/codex-format.js";
import { compileCodexHistory } from "../dist/src/runtime/session-import/codex-compiler.js";

// Valid, sizable screenshots: deterministic RGBA noise, full PNG chunks and CRCs.
function image(seed) {
  const png = new PNG({ width: 512, height: 512 });
  let state = seed;
  for (let i = 0; i < png.data.length; i += 4) {
    for (let channel = 0; channel < 3; channel++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      png.data[i + channel] = state >>> 24;
    }
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}
const bytes = [image(1), image(7)];
const urls = bytes.map((value) => `data:image/png;base64,${value.toString("base64")}`);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const item = (payload) => ({ type: "response_item", payload });
function fixture(output, mixed = false, kind = "function_call_output") {
  const raw =
    [
      { type: "session_meta", payload: { id: "tool-images-fixture" } },
      ...(mixed
        ? [
            item({ type: "function_call", call_id: "missing", name: "old_tool", arguments: "{}" }),
            item({ type: "message", role: "user", content: [{ type: "input_text", text: "batch boundary" }] })
          ]
        : []),
      item({ type: "function_call", call_id: "image-call", name: "old_tool", arguments: "{}" }),
      item({ type: kind, call_id: "image-call", output, status: "completed" })
    ]
      .map(JSON.stringify)
      .join("\n") + "\n";
  return reduceCodexSnapshot(parseCodexSnapshot(raw, { selfContained: true }));
}
const output = [
  { type: "input_text", text: "FIRST_TEXT" },
  { type: "input_image", image_url: urls[0], detail: "original" },
  { type: "input_text", text: "MIDDLE_TEXT\n</tag>" },
  { type: "image", image_url: { url: urls[1], detail: "high" } },
  { type: "input_text", text: "LAST_TEXT" }
];
for (const api of ["openai-responses", "openai-completions"]) {
  for (const strategy of ["T", "N", "mixed"]) {
    test(`${api} ${strategy}: declared tool images visible exactly once, source lossless`, () => {
      const source = fixture(output, strategy === "mixed");
      // Exercise a pure native effective window as well as metadata-bearing mixed history.
      if (strategy === "N")
        source.effectiveRecords = source.effectiveRecords.filter(
          (entry) => entry.kind !== "source_environment"
        );
      const before = JSON.stringify(source);
      const value = compileCodexHistory(source, {
        api,
        strategy: strategy === "T" ? "T" : "auto",
        nativeToolsVerified: true
      });
      assert.equal(JSON.stringify(source), before);
      assert.equal(value.manifest.strategy, strategy);
      const record = value.records.find((entry) => entry.kind === "function_call_output");
      assert.deepEqual(record.raw.output, output);
      assert.ok(source.source.raw.includes(urls[0]));
      const mapping = value.manifest.recordMappings.find((entry) => entry.recordId === record.id);
      const message = value.messages[mapping.messageIndex];
      assert.equal(message.role, strategy === "T" ? "user" : "toolResult");
      const images = message.content.filter((block) => block.type === "image");
      assert.equal(images.length, 2);
      assert.deepEqual(
        images.map((block) => Buffer.from(block.data, "base64")),
        bytes
      );
      const text = message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      for (const url of urls) assert.equal(text.includes(url), false);
      const projected = strategy === "T" ? JSON.parse(text).source.output : JSON.parse(text);
      assert.equal(projected[0].text, output[0].text);
      assert.equal(projected[2].text, output[2].text);
      assert.equal(projected[4].text, output[4].text);
      assert.equal(projected[1].detail, "original");
      assert.equal(projected[3].image_url.detail, "high");
      for (const [index, ref] of [projected[1].image_url, projected[3].image_url.url].entries()) {
        assert.equal(ref.mime_type, "image/png");
        assert.equal(ref.sha256, hash(bytes[index]));
        assert.equal(ref.image_block_index, index);
        assert.equal(ref.output_block_index, index === 0 ? 1 : 3);
      }
      if (strategy === "T") {
        const transcript = JSON.parse(text);
        assert.equal(transcript.source.call_id, "image-call");
        assert.ok(transcript.call_instance_key.endsWith("/image-call"));
      } else {
        const call = value.manifest.callMappings.find((entry) => entry.sourceCallId === "image-call");
        assert.equal(message.toolCallId, call.targetCallId);
      }
      assert.equal(value.manifest.messagesSha256, hash(JSON.stringify(value.messages)));
      assert.equal(value.manifest.inlineBytes, Buffer.byteLength(JSON.stringify(value.messages)));
    });
  }
}

test("ordinary strings and arbitrary nested image-like data are never interpreted", () => {
  const source = fixture([
    { type: "input_text", text: urls[0] },
    { type: "unknown", nested: { type: "input_image", image_url: urls[1] } }
  ]);
  const value = compileCodexHistory(source, { api: "openai-responses", strategy: "T" });
  const all = JSON.stringify(value.messages);
  assert.ok(all.includes(urls[0]));
  assert.ok(all.includes(urls[1]));
  assert.equal(
    value.messages
      .flatMap((entry) => (Array.isArray(entry.content) ? entry.content : []))
      .some((block) => block.type === "image"),
    false
  );
  const stringSource = fixture(JSON.stringify(output));
  const stringValue = compileCodexHistory(stringSource, {
    api: "openai-completions",
    nativeToolsVerified: true
  });
  assert.ok(JSON.stringify(stringValue.messages).includes(urls[0]));
  assert.equal(stringValue.messages.find((entry) => entry.role === "toolResult").content.length, 1);
});

test("external, malformed, unsupported media retain complete source and explicit visibility", () => {
  const bad = [
    { type: "input_image", image_url: "https://example.invalid/private.png" },
    { type: "image", image_url: "data:image/png;base64,bm90LWEtcG5n" },
    { type: "input_image", image_url: "data:image/svg+xml;base64,PHN2Zy8+" },
    {
      type: "input_image",
      image_url: `data:image/png;base64,${bytes[0].subarray(0, 40).toString("base64")}`
    },
    { type: "input_image", detail: "missing url retained" }
  ];
  for (const nativeToolsVerified of [false, true]) {
    const source = fixture(bad);
    const value = compileCodexHistory(source, { api: "openai-responses", nativeToolsVerified });
    const mapping = value.manifest.recordMappings.find(
      (entry) => entry.recordId === source.calls[0].result.id
    );
    const content = value.messages[mapping.messageIndex].content;
    const visible = JSON.parse(content[0].text);
    assert.deepEqual(nativeToolsVerified ? visible : visible.source.output, bad);
    assert.equal(content.filter((block) => block.type === "image").length, 0);
    assert.ok(
      content.some(
        (block) => block.type === "text" && block.text.includes("image bytes unavailable or invalid")
      )
    );
    assert.ok(
      value.manifest.archivedNotInline.some((entry) => entry.code === "unavailable-tool-output-image")
    );
  }
});

for (const api of ["openai-responses", "openai-completions"]) {
  for (const strategy of ["T", "auto"]) {
    test(`${api} ${strategy}: real Pi provider sends actual image blocks to local HTTP`, async (t) => {
      const local = await modelProtocolFixture(api);
      t.after(() => local.close());
      const compiled = compileCodexHistory(fixture(output), { api, strategy, nativeToolsVerified: true });
      const model = createCoworkModel({
        api,
        baseUrl: local.baseUrl,
        model: "protocol-fixture",
        supportsImages: true,
        supportsReasoningEffort: false
      });
      const provider = api === "openai-responses" ? openAIResponsesApi() : openAICompletionsApi();
      const result = await provider
        .streamSimple(model, normalizeContext({ messages: compiled.messages }), {
          apiKey: "local-fixture",
          maxRetries: 0
        })
        .result();
      assert.equal(result.stopReason, "stop", JSON.stringify(result));
      assert.equal(local.requests.length, 1);
      const body = local.requests[0].body;
      const messages = api === "openai-responses" ? body.input : body.messages;
      const blocks = messages.flatMap((entry) => [
        ...(Array.isArray(entry.content) ? entry.content : []),
        ...(Array.isArray(entry.output) ? entry.output : [])
      ]);
      const media = blocks.filter((block) => block.type === "input_image" || block.type === "image_url");
      assert.equal(media.length, 2);
      assert.deepEqual(
        media.map((block) => (typeof block.image_url === "string" ? block.image_url : block.image_url.url)),
        urls
      );
      const text =
        blocks
          .filter((block) => block.type === "input_text" || block.type === "text")
          .map((block) => block.text)
          .join("\n") +
        messages
          .filter((entry) => typeof entry.content === "string")
          .map((entry) => entry.content)
          .join("\n") +
        messages
          .filter((entry) => entry.type === "function_call_output" && typeof entry.output === "string")
          .map((entry) => entry.output)
          .join("\n");
      for (const url of urls) assert.equal(text.includes(url), false);
      for (const marker of ["FIRST_TEXT", "MIDDLE_TEXT", "LAST_TEXT"]) assert.ok(text.includes(marker));
    });
  }
}

for (const kind of ["custom_tool_call_output", "local_shell_call_output"]) {
  test(`${kind} T carrier includes images`, () => {
    const value = compileCodexHistory(fixture(output, false, kind), {
      api: "openai-responses",
      strategy: "T"
    });
    const record = value.records.find((entry) => entry.kind === kind);
    const mapping = value.manifest.recordMappings.find((entry) => entry.recordId === record.id);
    assert.equal(
      value.messages[mapping.messageIndex].content.filter((block) => block.type === "image").length,
      2
    );
  });
}
