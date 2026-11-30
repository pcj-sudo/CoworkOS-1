import test from "node:test";
import assert from "node:assert/strict";
import { runAuxiliaryModelRequest } from "../dist/src/runtime/auxiliary-model-request.js";

function setup(callback, extra = {}) {
  let calls = 0;
  const outcomes = [];
  const controller = new AbortController();
  const streams = { streamSimple: (...args) => callback(++calls, ...args) };
  const input = {
    streams,
    model: { id: "fake" },
    context: { messages: [] },
    options: {},
    signal: controller.signal,
    parse: (text) => {
      const n = Number(text);
      if (!Number.isFinite(n) || n <= 0) throw Error("private output");
      return n;
    },
    policy: { attemptTimeoutMs: 10, timeoutMs: 1000 },
    onOutcome: (o) => outcomes.push(o),
    ...extra
  };
  return { input, controller, outcomes, calls: () => calls };
}
const done = (text) => ({ type: "done", message: { stopReason: "stop", content: [{ type: "text", text }] } });

test("DSH-compatible defaults allow exactly three attempts including validation failures", async () => {
  const f = setup(async function* (attempt, _model, _context, options) {
    assert.equal(options.maxRetries, 0);
    if (attempt === 1) yield { type: "error", error: { errorMessage: "PRIVATE_KEY_AND_PROVIDER_BODY" } };
    else yield done(attempt === 2 ? "bad" : "42");
  });
  assert.equal(await runAuxiliaryModelRequest(f.input), 42);
  assert.equal(f.calls(), 3);
  assert.equal(f.outcomes.length, 1);
  assert.equal(f.outcomes[0].attempts, 3);
  assert.equal(f.outcomes[0].status, "succeeded");
  assert.ok(!JSON.stringify(f.outcomes).includes("PRIVATE"));
});

test("fresh attempt deadlines retry a stalled provider and settle within overall bound", async () => {
  const f = setup(async function* (attempt) {
    if (attempt === 1) await new Promise(() => {});
    else yield done("9");
  });
  assert.equal(await runAuxiliaryModelRequest(f.input), 9);
  assert.equal(f.calls(), 2);
});

test("overall deadline bounds providers which ignore abort", async () => {
  const f = setup(
    async function* () {
      await new Promise(() => {});
    },
    { policy: { attemptTimeoutMs: 1000, timeoutMs: 15 } }
  );
  await assert.rejects(runAuxiliaryModelRequest(f.input), /timeout/);
  assert.equal(f.calls(), 1);
  assert.equal(f.outcomes[0].reason, "timeout");
});

test("cancellation stops a stalled attempt immediately without retries", async () => {
  const f = setup(async function* () {
    await new Promise(() => {});
  });
  const result = runAuxiliaryModelRequest(f.input);
  f.controller.abort();
  await assert.rejects(result);
  assert.equal(f.calls(), 1);
  assert.equal(f.outcomes[0].status, "cancelled");
});

test("terminal failure records only a safe classification and bounded attempt count", async () => {
  const f = setup(async function* () {
    throw new Error("secret remote body");
  });
  await assert.rejects(runAuxiliaryModelRequest(f.input), /provider_error/);
  assert.equal(f.calls(), 3);
  assert.equal(f.outcomes[0].status, "failed");
  assert.ok(!JSON.stringify(f.outcomes).includes("secret"));
});

test("failed diagnostic callback cannot change a successful model outcome", async () => {
  const f = setup(
    async function* () {
      yield done("3");
    },
    {
      onOutcome: () => {
        throw Error("disk");
      }
    }
  );
  assert.equal(await runAuxiliaryModelRequest(f.input), 3);
});
