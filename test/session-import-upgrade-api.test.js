import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import { readFile, writeFile, realpath, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { startDashboard } from "./dashboard-fixture.mjs";
import { readMainSessionSelection } from "../dist/src/runtime/main-session-selection.js";
import { beginProjectExecution } from "../dist/src/workspace/project-execution.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function fixture(t) {
  let modelCalls = 0;
  const model = createServer((_request, response) => {
    modelCalls++;
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Upgrade must never call a model" }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(async () => {
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    assert.equal(modelCalls, 0, "inspection, validation, admission and upgrade never call a model");
  });
  // The standard fixture launches the real CLI -> createDashboardApplication with
  // isolated home/config/index/workspace and only this loopback fake connection.
  const dashboard = await startDashboard({
    defaultProject: false,
    modelEndpoint: `http://127.0.0.1:${model.address().port}/v1`,
    env: { OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", GEMINI_API_KEY: "" }
  });
  t.after(() => dashboard.stop());
  const call = async (path, body, method = body === undefined ? "GET" : "POST", headers = {}) => {
    // Node fetch normalizes Host to the URL authority; use the raw transport for
    // this security assertion so the malicious Host actually reaches the server.
    if (headers.host)
      return new Promise((resolve, reject) => {
        const request = httpRequest(
          dashboard.base + path,
          {
            method,
            headers: { "content-type": "application/json", ...headers }
          },
          (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => {
              text += chunk;
            });
            response.on("end", () => {
              let payload;
              try {
                payload = JSON.parse(text);
              } catch {
                payload = text;
              }
              resolve({ status: response.statusCode, payload });
            });
            response.on("error", reject);
          }
        );
        request.on("error", reject);
        request.end(body === undefined ? undefined : JSON.stringify(body));
      });
    const response = await fetch(dashboard.base + path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
    return { status: response.status, payload };
  };
  const sourcePath = join(await realpath(dashboard.root), "upgrade-source.jsonl");
  const source =
    [
      { type: "session_meta", payload: { id: "upgrade-api-thread", cwd: "/historical/only" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "完整原文 <literal> 用户问题" }]
        }
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Original recorded answer" }]
        }
      }
    ]
      .map(JSON.stringify)
      .join("\n") + "\n";
  await writeFile(sourcePath, source);
  const preview = await call("/api/session-import/preview", {
    sourcePath,
    scope: { kind: "file", path: sourcePath },
    selfContained: true,
    consent: true
  });
  assert.equal(preview.status, 200, JSON.stringify(preview));
  const prepared = await call("/api/session-import/prepare", {
    sourceHandle: preview.payload.sourceHandle,
    revision: preview.payload.revision,
    expectedWorkspaceRoot: preview.payload.workspaceRoot,
    api: "openai-responses",
    strategy: "T",
    model: "browser-fixture"
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared));
  const committed = await call(`/api/session-import/${prepared.payload.importId}/commit`, {});
  assert.equal(committed.status, 200, JSON.stringify(committed));
  const taskId = committed.payload.taskId;
  const taskRoot = join(dashboard.workspaceRoot, taskId);
  const manifestPath = join(taskRoot, "imports/codex/manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  // Text-only v1 and v2 compile identically. Mark this isolated imported fixture
  // as the legacy generation, without changing native entries or their hashes.
  manifest.compile.compilerVersion = "codex-pi-nt-v1";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const manager = SessionManager.open(manifest.coldSession.sessionFile);
  manager.appendThinkingLevelChange("high");
  manager.appendMessage({ role: "user", content: "latest failed request 原样", timestamp: 42 });
  const watched = [
    manifestPath,
    sourcePath,
    manifest.coldSession.sessionFile,
    join(taskRoot, "imports/codex/source.jsonl"),
    join(taskRoot, "imports/codex/records.json")
  ];
  const hashes = () => Promise.all(watched.map(async (path) => hash(await readFile(path))));
  const before = await hashes();
  const endpoint = `/api/tasks/${taskId}/import-upgrade`;
  const inspected = await call(endpoint);
  assert.equal(inspected.status, 200, JSON.stringify(inspected));
  const request = { ...inspected.payload, requestId: "api-upgrade-fixture" };
  return { ...dashboard, call, taskId, taskRoot, endpoint, request, watched, hashes, before, manifest };
}

test("import-upgrade HTTP inspects exact hashes, publishes one same-Task branch and retries without a Run", async (t) => {
  const f = await fixture(t);
  assert.equal(f.request.expectedSessionFile, f.manifest.coldSession.sessionFile);
  assert.equal(f.request.expectedSessionSha256, f.before[2]);
  assert.equal(f.request.expectedManifestSha256, f.before[0]);
  assert.deepEqual(await f.hashes(), f.before, "GET inspection writes nothing");
  const upgraded = await f.call(f.endpoint, f.request);
  assert.equal(upgraded.status, 200, JSON.stringify(upgraded));
  assert.equal(upgraded.payload.compilerVersion, "codex-pi-nt-v2");
  assert.notEqual(upgraded.payload.sessionFile, f.request.expectedSessionFile);
  assert.equal(
    (await readMainSessionSelection(f.workspaceRoot, f.taskId)).sessionFile,
    upgraded.payload.sessionFile
  );
  assert.deepEqual(await f.hashes(), f.before, "published upgrade preserves every original file");
  const context = SessionManager.open(upgraded.payload.sessionFile).buildSessionContext();
  assert.equal(context.messages.at(-1).content, "latest failed request 原样");
  assert.equal(context.thinkingLevel, "high");
  const current = await f.call(f.endpoint);
  assert.equal(current.status, 200, JSON.stringify(current));
  assert.equal(current.payload.expectedSessionFile, upgraded.payload.sessionFile);
  assert.equal(current.payload.expectedSessionSha256, hash(await readFile(upgraded.payload.sessionFile)));
  assert.equal(current.payload.expectedManifestSha256, f.before[0]);
  // Replay the SAME request identity and capture, not a fresh operation with
  // stale hashes. Reinspection above separately verifies the current branch hash.
  const retry = await f.call(f.endpoint, f.request);
  assert.equal(retry.status, 200, JSON.stringify(retry));
  assert.equal(retry.payload.sessionFile, upgraded.payload.sessionFile);
  assert.equal(retry.payload.reused, true);
  assert.deepEqual(await readdir(join(f.taskRoot, "runs")), [], "upgrade does not auto-send or create a Run");
});

test("import-upgrade HTTP rejects unsafe bodies, other methods and foreign origins before mutation", async (t) => {
  const f = await fixture(t);
  for (const body of [
    null,
    [],
    {},
    { ...f.request, workspaceRoot: "/unsafe" },
    { ...f.request, expectedSessionFile: null },
    { ...f.request, expectedSessionSha256: 7 },
    { ...f.request, expectedManifestSha256: undefined },
    { ...f.request, requestId: "bad" }
  ]) {
    const response = await f.call(f.endpoint, body);
    assert.equal(response.status, 400, JSON.stringify({ body, response }));
  }
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const response = await f.call(f.endpoint, f.request, method);
    assert.ok([404, 405].includes(response.status), JSON.stringify({ method, response }));
  }
  for (const headers of [
    { origin: "https://attacker.invalid" },
    { host: "attacker.invalid" },
    { "sec-fetch-site": "cross-site" }
  ]) {
    assert.equal((await f.call(f.endpoint, f.request, "POST", headers)).status, 403, JSON.stringify(headers));
    assert.equal((await f.call(f.endpoint, undefined, "GET", headers)).status, 403, JSON.stringify(headers));
  }
  assert.deepEqual(await f.hashes(), f.before);
  assert.equal(
    (await readMainSessionSelection(f.workspaceRoot, f.taskId)).sessionFile,
    f.request.expectedSessionFile
  );
  assert.deepEqual(await readdir(join(f.taskRoot, "runs")), []);
});

test("import-upgrade HTTP honors live execution admission and retains its owner and source", async (t) => {
  const f = await fixture(t);
  const lease = await beginProjectExecution(f.workspaceRoot, f.taskId);
  try {
    const leasePath = join(f.taskRoot, "agents/main/project-execution.json");
    const owner = await readFile(leasePath, "utf8");
    const rejected = await f.call(f.endpoint, f.request);
    assert.equal(rejected.status, 409, JSON.stringify(rejected));
    assert.equal(await readFile(leasePath, "utf8"), owner, "admission does not stop or steal the live owner");
    assert.deepEqual(await f.hashes(), f.before);
    assert.equal(
      (await readMainSessionSelection(f.workspaceRoot, f.taskId)).sessionFile,
      f.request.expectedSessionFile
    );
  } finally {
    await lease.release();
  }
  const store = new LocalWorkspaceStore(f.workspaceRoot);
  await store.transitionTask(f.taskId, "running", { runId: "fixture-running" });
  assert.equal((await f.call(f.endpoint, f.request)).status, 409);
  assert.deepEqual(await f.hashes(), f.before);
});
