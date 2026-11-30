import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { createRendererRecovery } = require("../desktop/renderer-recovery.cjs");

function fixture() {
  const window = new EventEmitter();
  const timers = [];
  const failures = [];
  const recoveries = [];
  let closing = false;
  const recovery = createRendererRecovery({
    isClosing: () => closing,
    getWindow: () => window,
    recreateWindow: async (candidate) => recoveries.push(candidate),
    onFailure: (error) => failures.push(error),
    setTimeoutFn: (callback, delay) => timers.push({ callback, delay }),
    logger: { error() {} }
  });
  return { window, timers, failures, recoveries, recovery, setClosing: (value) => (closing = value) };
}

test("renderer crash schedules one recovery and ignores duplicate events", async () => {
  const f = fixture();
  f.recovery.handle(f.window, { reason: "crashed", exitCode: 5 });
  f.recovery.handle(f.window, { reason: "crashed", exitCode: 5 });
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].delay, 500);
  await f.timers[0].callback();
  assert.deepEqual(f.recoveries, [f.window]);
  assert.deepEqual(f.failures, []);
});

test("repeated crashes use bounded backoff until renderer becomes healthy", async () => {
  const f = fixture();
  for (const delay of [500, 1500, 4000]) {
    f.recovery.handle(f.window);
    const timer = f.timers.at(-1);
    assert.equal(timer.delay, delay);
    await timer.callback();
  }
  f.recovery.handle(f.window);
  assert.equal(f.failures.length, 1);
  f.recovery.markHealthy();
  f.recovery.handle(f.window);
  assert.equal(f.timers.at(-1).delay, 500);
});

test("renderer recovery is skipped when closing or window ownership changed", async () => {
  const f = fixture();
  f.setClosing(true);
  f.recovery.handle(f.window);
  assert.equal(f.timers.length, 0);
  f.setClosing(false);
  const otherWindow = new EventEmitter();
  f.recovery.handle(otherWindow);
  assert.equal(f.timers.length, 0);
});
