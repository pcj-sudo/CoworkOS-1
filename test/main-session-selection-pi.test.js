import { auxiliaryRequestReply } from "./auxiliary-request.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { selectMainSession, readMainSessionSelection } from "../dist/src/runtime/main-session-selection.js";
import { startDashboard } from "./dashboard-fixture.mjs";
import { protocolStream } from "./model-protocol-fixture.mjs";

for (const api of ["openai-completions", "openai-responses"]) {
  test(
    `${api}: first Main run and restart retain independent selected user-only prefix`,
    { timeout: 90_000 },
    async (t) => {
      const requests = [];
      const provider = createServer(async (request, response) => {
        if (request.method === "GET")
          return response.end(JSON.stringify({ data: [{ id: "selected-fixture" }] }));
        let raw = "";
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw);
        const auxiliary = auxiliaryRequestReply(body);
        if (auxiliary) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          return response.end(protocolStream(api, auxiliary));
        }
        requests.push(body);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(protocolStream(api, { text: "SELECTED_NEW_REPLY" }));
      });
      provider.listen(0, "127.0.0.1");
      await once(provider, "listening");
      t.after(async () => {
        provider.closeAllConnections();
        await new Promise((done) => provider.close(done));
      });
      const dashboard = await startDashboard({
        modelEndpoint: `http://127.0.0.1:${provider.address().port}`,
        model: "selected-fixture",
        defaultProject: false,
        config: { api, mainMaxTokens: 64 }
      });
      t.after(() => dashboard.stop());
      await mkdir(join(dashboard.root, "pi"), { recursive: true });
      await writeFile(
        join(dashboard.root, "pi/settings.json"),
        JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } })
      );
      const created = await fetch(`${dashboard.base}/api/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ taskId: "selected-task", goal: "Imported Task" })
      });
      assert.equal(created.status, 201);
      const directory = join(dashboard.workspaceRoot, "selected-task/sessions/main/pi");
      const create = async (text) => {
        const session = SessionManager.create(await realpath(dashboard.workspaceRoot), directory);
        session.appendMessage({ role: "user", content: text, timestamp: Date.now() - 1000 });
        await writeFile(
          session.getSessionFile(),
          [session.getHeader(), ...session.getEntries()].map(JSON.stringify).join("\n") + "\n"
        );
        return session.getSessionFile();
      };
      const selected = await create("IMPORTED_SELECTED_PREFIX");
      await selectMainSession(dashboard.workspaceRoot, "selected-task", selected);
      const rejected = await create("ABANDONED_MUST_NOT_APPEAR");
      const source = await readFile(rejected, "utf8");
      assert.equal(requests.length, 0);
      const run = async (prompt) => {
        const response = await fetch(`${dashboard.base}/api/tasks/selected-task/run`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt, body: prompt })
        });
        assert.equal(response.status, 202, await response.text());
        for (let i = 0; i < 500; i++) {
          const detail = await (await fetch(`${dashboard.base}/api/tasks/selected-task`)).json();
          if (!detail.runtime.active) {
            assert.equal(detail.task.status, "completed", JSON.stringify(detail));
            return;
          }
          await delay(50);
        }
        assert.fail("Selected Main run did not settle");
      };
      await run("FIRST_NEW_REQUEST");
      await dashboard.restart();
      await run("AFTER_RESTART_REQUEST");
      assert.equal(requests.length, 2);
      for (const request of requests) {
        const context = JSON.stringify(request.input ?? request.messages);
        assert.match(context, /IMPORTED_SELECTED_PREFIX/);
        assert.doesNotMatch(context, /ABANDONED_MUST_NOT_APPEAR/);
        assert.ok(request.tools?.length > 0);
      }
      assert.match(JSON.stringify(requests[1].input ?? requests[1].messages), /FIRST_NEW_REQUEST/);
      assert.equal(
        (await readMainSessionSelection(dashboard.workspaceRoot, "selected-task")).sessionFile,
        selected
      );
      assert.equal(await readFile(rejected, "utf8"), source);
      await assert.rejects(
        readFile(join(dashboard.workspaceRoot, "selected-task/sessions/main/versions.json")),
        { code: "ENOENT" }
      );
    }
  );
}
