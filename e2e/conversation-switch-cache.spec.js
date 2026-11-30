import { test, expect } from "@playwright/test";
import { startDashboard } from "../test/dashboard-fixture.mjs";

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const select = (page, id) => page.locator(`.conversation-item[data-task="${id}"]`).click();

test("continuous soft SSE refreshes cannot starve a slow detail first frame", async ({ page }) => {
  const dashboard = await startDashboard({ modelEndpoint: "http://127.0.0.1:1/v1" });
  try {
    await page.request.post(`${dashboard.base}/api/tasks`, {
      data: { taskId: "soft-task", goal: "soft-task" }
    });
    const base = await (await page.request.get(`${dashboard.base}/api/tasks/soft-task`)).json();
    await page.addInitScript(() => {
      window.EventSource = class {
        constructor() {
          this.sequence = 0;
          this.timer = setInterval(
            () =>
              this.onmessage?.({
                data: JSON.stringify({ type: "task.updated", eventId: `soft-${this.sequence++}` })
              }),
            150
          );
        }
        close() {
          clearInterval(this.timer);
        }
      };
    });
    let reads = 0;
    await page.route("**/api/tasks/soft-task", async (route) => {
      const read = ++reads;
      await new Promise((resolve) => setTimeout(resolve, 600));
      await route.fulfill({
        json: {
          ...base,
          task: { ...base.task, status: "running", activeRunId: "soft-run" },
          runtime: { active: true },
          messages: [{ role: "user", content: read > 1 ? "SOFT_REFRESH_VISIBLE" : "FIRST_FRAME", id: "one" }]
        }
      });
    });
    await page.goto(dashboard.base);
    await expect(page.locator('#conversation [role="status"][aria-busy="true"]')).toBeVisible();
    await expect(page.locator("#conversation .starter-prompts")).toHaveCount(0);
    await expect(page.locator("#conversation")).toContainText("FIRST_FRAME");
    await expect(page.locator("#conversation")).toContainText("SOFT_REFRESH_VISIBLE");
    expect(reads).toBeGreaterThan(1);
  } finally {
    await page.close();
    await dashboard.stop();
  }
});

test("slow A-B-A restores history immediately and rejects the previous navigation response", async ({
  page
}) => {
  const dashboard = await startDashboard({ modelEndpoint: "http://127.0.0.1:1/v1" });
  const stale = deferred(),
    fresh = deferred();
  let reads = 0;
  try {
    for (const taskId of ["task-a", "task-b"])
      await page.request.post(`${dashboard.base}/api/tasks`, { data: { taskId, goal: taskId } });
    const base = await (await page.request.get(`${dashboard.base}/api/tasks/task-a`)).json();
    await page.route("**/api/tasks/task-a", async (route) => {
      const read = ++reads;
      if (read === 2) await stale.promise;
      if (read >= 3) await fresh.promise;
      await route.fulfill({
        json: {
          ...base,
          messages: [
            { role: "user", content: read === 2 ? "STALE_NAVIGATION" : "CACHED_LONG_HISTORY", id: "one" }
          ]
        }
      });
    });
    await page.goto(dashboard.base);
    await select(page, "task-a");
    await expect(page.locator("#conversation")).toContainText("CACHED_LONG_HISTORY");
    // Leave and return, starting a slow refresh for A, then leave and return again.
    await select(page, "task-b");
    await select(page, "task-a");
    await expect.poll(() => reads).toBe(2);
    await select(page, "task-b");
    await select(page, "task-a");
    await expect.poll(() => reads).toBe(3);
    await expect(page.locator("#conversation")).toContainText("CACHED_LONG_HISTORY");
    await expect(page.locator("#conversation .welcome-empty")).toHaveCount(0);
    stale.resolve();
    await page.waitForTimeout(100);
    await expect(page.locator("#conversation")).not.toContainText("STALE_NAVIGATION");
    fresh.resolve();
    await expect(page.locator("#conversation")).toContainText("CACHED_LONG_HISTORY");
  } finally {
    stale.resolve();
    fresh.resolve();
    await dashboard.stop();
  }
});
