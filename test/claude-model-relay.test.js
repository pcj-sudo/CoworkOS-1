import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  claudeModelConnection,
  startClaudeModelRelay
} from "../dist/src/runtime/subagent-backends/claude-model-relay.js";
import { subagentBackendStatuses } from "../dist/src/runtime/subagent-backends/configured.js";
import { nativeCliFixture } from "./native-cli-fixture.mjs";

test(
  "Claude Code model relay pins the Dev model and authenticates only its fixed provider",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "cowork-claude-relay-"));
    const native = await nativeCliFixture(root, "claude-code", false);
    const requests = [];
    const provider = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push({ path: request.url, headers: request.headers, body });
      if (request.url.endsWith("/count_tokens")) {
        response.writeHead(302, { location: "/untrusted-target" });
        response.end();
      } else if (request.method === "GET") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"data":[{"id":"dev-model"}]}');
      } else {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write("event: message_start\ndata: {}\n\n");
        response.end("event: message_stop\ndata: {}\n\n");
      }
    });
    t.after(async () => {
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
      await rm(root, { recursive: true, force: true });
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const env = {
      ...native.env,
      COWORK_CLAUDE_CODE_USE_COWORK_MODEL: "1",
      COWORK_API_BASE: `http://127.0.0.1:${provider.address().port}/gateway/v1/`,
      COWORK_API_KEY: "dev-provider-fixture-key",
      COWORK_MODEL: "dev-model"
    };
    assert.deepEqual(
      (await subagentBackendStatuses(true, env)).find(({ id }) => id === "claude-code"),
      { id: "claude-code", name: "Claude Code", connection: "cowork-model", state: "ready" }
    );
    assert.equal(
      (await subagentBackendStatuses(false, { ...env, COWORK_API_KEY: "" })).find(
        ({ id }) => id === "claude-code"
      ).state,
      "not-configured"
    );
    const relay = await startClaudeModelRelay(claudeModelConnection(env), env);
    const headers = {
      authorization: `Bearer ${relay.token}`,
      "x-api-key": "client-key",
      "content-type": "application/json",
      "anthropic-version": "2023-06-01"
    };
    const body = JSON.stringify({
      model: "different-model",
      messages: [{ role: "user", content: "fixture" }]
    });
    try {
      const denied = await fetch(`${relay.url}/v1/messages`, { method: "POST", body });
      assert.equal(denied.status, 401);
      await denied.body.cancel();
      const unsupported = await fetch(`${relay.url}/other`, { headers });
      assert.equal(unsupported.status, 404);
      await unsupported.body.cancel();
      const streamed = await fetch(`${relay.url}/v1/messages?beta=true`, { method: "POST", headers, body });
      assert.equal(streamed.headers.get("content-type"), "text/event-stream");
      assert.match(await streamed.text(), /message_start[\s\S]*message_stop/);
      const redirect = await fetch(`${relay.url}/v1/messages/count_tokens`, {
        method: "POST",
        headers,
        body
      });
      assert.equal(redirect.status, 502);
      await redirect.body.cancel();
      assert.deepEqual(
        requests.map(({ path }) => path),
        ["/gateway/v1/models", "/gateway/v1/messages?beta=true", "/gateway/v1/messages/count_tokens"]
      );
      assert.equal(requests[1].headers.authorization, `Bearer ${env.COWORK_API_KEY}`);
      assert.equal(requests[1].headers["x-api-key"], env.COWORK_API_KEY);
      assert.equal(requests[1].headers["anthropic-version"], "2023-06-01");
      assert.deepEqual(JSON.parse(requests[1].body), { ...JSON.parse(body), model: "dev-model" });
      assert.doesNotMatch(relay.token, /dev-provider/);
    } finally {
      await relay.close();
    }
    await assert.rejects(fetch(`${relay.url}/v1/models`, { headers }));
  }
);
