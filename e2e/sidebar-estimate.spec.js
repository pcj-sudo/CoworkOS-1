import { test, expect } from "@playwright/test";
import { startDashboard } from "../test/dashboard-fixture.mjs";

// Real App boot and navigation; only list/detail model state is supplied by this fixture.
test("sidebar shows every running task estimate without opening those tasks or repainting the rows", async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const dashboard = await startDashboard({ modelEndpoint: "http://127.0.0.1:1/v1" });
  const errors = [],
    details = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let phase = "running";
  const startedAt = Date.now();
  const ids = ["selected", "parallel", "overdue", "estimating", "unavailable", "old-run", "idle"];
  try {
    for (const id of ids) {
      const response = await page.request.post(`${dashboard.base}/api/tasks`, {
        data: { taskId: id, goal: `${id} 工作` }
      });
      expect(response.ok()).toBe(true);
    }
    const decorate = (task) => {
      if (!ids.includes(task.taskId)) return task;
      const id = task.taskId;
      const status =
        phase === "settled"
          ? id === "parallel"
            ? "cancelled"
            : id === "overdue"
              ? "waiting"
              : "completed"
          : id === "idle"
            ? "created"
            : "running";
      return {
        ...task,
        status,
        activeRunId: `run-${id}`,
        runEstimate: {
          runId: id === "old-run" ? "past-run" : `run-${id}`,
          queryId: `query-${id}`,
          startedAt: id === "overdue" ? startedAt - 180000 : startedAt,
          correctedSeconds: id === "parallel" ? 180 : id === "overdue" ? 60 : 30,
          state: id === "estimating" ? "estimating" : id === "unavailable" ? "unavailable" : "ready"
        }
      };
    };
    await page.route("**/api/tasks", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const data = await response.json();
      data.tasks = data.tasks.map(decorate);
      data.projects = data.projects?.map((project) => ({ ...project, tasks: project.tasks.map(decorate) }));
      await route.fulfill({ response, json: data });
    });
    await page.route(/\/api\/tasks\/[^/]+(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const id = new URL(route.request().url()).pathname.split("/").at(-1);
      details.push(id);
      const response = await route.fetch();
      const data = await response.json();
      data.task = decorate(data.task);
      await route.fulfill({ response, json: data });
    });
    await page.addInitScript((time) => {
      window.etaNow = time;
      Date.now = () => window.etaNow;
    }, startedAt);
    await page.goto(`${dashboard.base}/?task=selected`);
    const estimate = (id) => page.locator(`[data-task-estimate="${id}"]`);
    await expect(estimate("selected")).toHaveText("约剩 1 分钟");
    await expect(estimate("parallel")).toHaveText("约剩 3 分钟");
    await expect(estimate("overdue")).toHaveText("超2分 / 估1分");
    await expect(estimate("estimating")).toHaveText("估算中");
    await expect(estimate("unavailable")).toHaveText("暂不可用");
    await expect(estimate("old-run")).toHaveText("估算中");
    await expect(estimate("idle")).toBeHidden();
    expect(details.every((id) => id === "selected")).toBe(true);
    await expect(page.locator(".task-run-estimate")).toHaveCount(ids.length);
    expect(
      await page
        .locator(".task-run-estimate")
        .evaluateAll((nodes) => nodes.every((node) => Boolean(node.closest(".conversation-sidebar"))))
    ).toBe(true);
    await page.evaluate(() => {
      window.etaNode = document.querySelector('[data-task="parallel"]');
      window.etaNow += 90000;
      window.dispatchEvent(new Event("focus"));
    });
    await expect(estimate("parallel")).toHaveText("约剩 2 分钟");
    expect(
      await page.evaluate(() => window.etaNode === document.querySelector('[data-task="parallel"]'))
    ).toBe(true);
    await page.locator('[data-task="parallel"]').click();
    await expect(page.locator('[data-task="parallel"]')).toHaveClass(/active/);
    await expect(estimate("selected")).toBeVisible();
    await expect(estimate("parallel")).toBeVisible();
    // Real sidebar width; both title and trailing ETA retain a visible area.
    const layout = await estimate("parallel").evaluate((node) => ({
      width: node.getBoundingClientRect().width,
      parent: node.parentElement.getBoundingClientRect().width,
      sidebar: node.closest(".conversation-sidebar").getBoundingClientRect().width
    }));
    expect(layout.width).toBeGreaterThan(20);
    expect(layout.width).toBeLessThan(layout.parent);
    expect(layout.sidebar).toBeLessThanOrEqual(300);
    const handle = await page.locator('[aria-label="调整会话侧栏宽度"]').boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(280, handle.y + handle.height / 2);
    await page.mouse.up();
    await page.screenshot({ path: "e2e-sidebar-estimate.png", fullPage: true });
    await page.setViewportSize({ width: 560, height: 1000 });
    await page.getByRole("button", { name: "切换侧栏", exact: true }).click();
    await expect(estimate("parallel")).toBeVisible();
    await page.screenshot({ path: "e2e-sidebar-estimate-560.png", fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(() => localStorage.setItem("atria.language", "en"));
    await page.reload();
    await expect(estimate("parallel")).toHaveText("~ 3 min");
    await expect(estimate("overdue")).toHaveText("Over 2m / est. 1m");
    await expect(estimate("estimating")).toHaveText("Estimating");
    await expect(estimate("unavailable")).toHaveText("Unavailable");
    phase = "settled";
    await page.reload();
    for (const id of ids) await expect(estimate(id)).toBeHidden();
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});
