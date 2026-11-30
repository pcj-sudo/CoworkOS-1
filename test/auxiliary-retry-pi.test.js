import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TaskEstimateStore } from "../dist/src/runtime/task-estimate-store.js";
import { auxiliaryRequestPurpose } from "./auxiliary-request.mjs";
import { startDashboard } from "./dashboard-fixture.mjs";
import { readFixtureRequestBody } from "./http-request-body-fixture.mjs";
import { protocolStream } from "./model-protocol-fixture.mjs";

async function request(dashboard, path, body) {
  const response = await fetch(
    `${dashboard.base}${path}`,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        }
  );
  const value = await response.json();
  assert.ok(response.ok, JSON.stringify(value));
  return value;
}
async function waitFor(check) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(25);
  }
  throw new Error("Real Pi auxiliary retry fixture did not settle");
}

for (const api of ["openai-completions", "openai-responses"]) {
  test(
    `${api}: real Pi retries only failing sidecars, preserves full context and persists safe outcomes`,
    { timeout: 60000 },
    async (t) => {
      const received = { main: [], title: [], estimate: [] };
      const privateError = "PRIVATE_PROVIDER_RESPONSE_BODY_DO_NOT_LOG";
      const prompt = "PRIVATE_USER_PROMPT: complete this local fixture without tools.";
      const provider = createServer(async (req, res) => {
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "auxiliary-retry-fixture" }] }));
          return;
        }
        const raw = await readFixtureRequestBody(req);
        const body = JSON.parse(raw);
        const purpose = auxiliaryRequestPurpose(body) ?? "main";
        received[purpose].push({ body, raw, path: req.url });
        const failures = purpose === "title" ? 1 : purpose === "estimate" ? 2 : 0;
        if (received[purpose].length <= failures) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: privateError, type: "server_error" } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          protocolStream(api, {
            text:
              purpose === "title"
                ? "Recovered local title"
                : purpose === "estimate"
                  ? "120"
                  : "Main completed once."
          })
        );
      });
      provider.listen(0, "127.0.0.1");
      await once(provider, "listening");
      t.after(async () => {
        provider.closeAllConnections();
        await new Promise((resolve) => provider.close(resolve));
      });
      const dashboard = await startDashboard({
        modelEndpoint: `http://127.0.0.1:${provider.address().port}/v1`,
        model: "auxiliary-retry-fixture",
        env: { COWORK_MODEL_API: api }
      });
      t.after(() => dashboard.stop());
      await request(dashboard, "/api/tasks", {
        taskId: "auxiliary-retry",
        goal: "Local retry fixture",
        projectId: dashboard.projectId
      });
      const run = await request(dashboard, "/api/tasks/auxiliary-retry/run", { prompt });
      const detail = await waitFor(async () => {
        const value = await request(dashboard, "/api/tasks/auxiliary-retry");
        return !value.runtime.active && value.task.status === "completed" ? value : undefined;
      });
      assert.equal(detail.task.title, "Recovered local title");
      const observation = await new TaskEstimateStore(dashboard.workspaceRoot).current(
        "auxiliary-retry",
        run.runId
      );
      assert.equal(observation.state, "ready");
      assert.equal(observation.rawSeconds, 120);
      assert.equal(observation.outcome, "completed");
      assert.equal(received.main.length, 1, "auxiliary failures must not replay Main");
      assert.equal(received.title.length, 2, "one runner retry without nested SDK retries");
      assert.equal(received.estimate.length, 3, "two runner retries without nested SDK retries");
      const field = api === "openai-responses" ? "input" : "messages";
      const main = received.main[0].body;
      assert.ok(JSON.stringify(main[field]).includes(prompt), "original user context remains intact");
      for (const purpose of ["title", "estimate"]) {
        const first = received[purpose][0];
        assert.deepEqual(
          first.body[field].slice(0, -1),
          main[field],
          "sidecar shares the full Main history prefix"
        );
        assert.deepEqual(first.body.tools, main.tools, "sidecar shares tool context without invoking tools");
        assert.equal(first.body.instructions, main.instructions, "Responses system prefix remains exact");
        for (const next of received[purpose].slice(1)) {
          assert.equal(
            next.raw,
            first.raw,
            "all retry generation parameters and instruction timestamps remain identical"
          );
          assert.equal(next.path, first.path);
        }
      }
      const diagnosticPath = join(
        dashboard.workspaceRoot,
        "auxiliary-retry",
        "sessions",
        "main",
        `${run.runId}-auxiliary-outcomes.jsonl`
      );
      const diagnosticText = await readFile(diagnosticPath, "utf8");
      const outcomes = diagnosticText
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(outcomes.length, 2, "persist exactly one final outcome per sidecar");
      for (const purpose of ["title", "estimate"]) {
        const outcome = outcomes.find((row) => row.purpose === purpose);
        assert.equal(outcome.status, "succeeded");
        assert.equal(outcome.result, purpose === "title" ? "suggested" : "predicted");
        assert.equal(outcome.attempts, purpose === "title" ? 2 : 3);
        assert.equal(outcome.taskId, "auxiliary-retry");
        assert.equal(outcome.runId, run.runId);
        assert.ok(Number.isFinite(outcome.elapsedMs) && outcome.elapsedMs >= 0);
        assert.deepEqual(
          Object.keys(outcome).sort(),
          [
            "version",
            "taskId",
            "runId",
            "purpose",
            "occurredAt",
            "status",
            "result",
            "attempts",
            "elapsedMs"
          ].sort()
        );
      }
      for (const privateValue of [
        privateError,
        prompt,
        "Recovered local title",
        "local-fixture",
        `http://127.0.0.1:${provider.address().port}`
      ]) {
        assert.ok(
          !diagnosticText.includes(privateValue),
          "diagnostics exclude private request, response and transport content"
        );
      }
    }
  );
}
