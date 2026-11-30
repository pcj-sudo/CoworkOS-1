import { test, expect } from "@playwright/test";
import { startDashboard } from "../test/dashboard-fixture.mjs";

for (const status of ["preparing", "failed", "ready"]) {
  test(`real composer captures advanced options and gates ${status} context`, async ({ page }) => {
    const dashboard = await startDashboard({ modelEndpoint: "http://127.0.0.1:1/v1" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let body;
    const requests = [];
    let runs = 0;
    try {
      const seed = await page.request.post(`${dashboard.base}/api/tasks`, {
        data: { taskId: "source", goal: "来源研究" }
      });
      expect(seed.ok()).toBe(true);
      const task = await seed.json();
      await page.route("**/api/tasks", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        body = route.request().postDataJSON();
        requests.push(body);
        await gate;
        await route.fulfill({
          status: 201,
          json: {
            ...task,
            taskId: body.taskId,
            goal: body.goal,
            status: "created",
            contextPreparation: { status },
            ...(status === "ready" ? { executionWorkspaceRoot: `${dashboard.root}/fork-workspace` } : {})
          }
        });
      });
      await page.route("**/run", async (route) => {
        runs++;
        await route.fulfill({ status: 202, json: { runId: "fixture-run" } });
      });
      await page.goto(`${dashboard.base}/?task=source`);
      await expect(page.locator('.conversation-item[data-task="source"]')).toHaveClass(/active/);
      await page.locator("#new-conversation").click();
      await page.locator(".task-creation-options summary").click();
      await page.getByRole("checkbox", { name: "Fork 工作区" }).check();
      await page.getByRole("checkbox", { name: "集成已有上下文" }).check();
      await page.getByRole("checkbox", { name: "来源研究", exact: true }).check();
      await page.getByRole("textbox", { name: "补充描述" }).fill("沿用背景");
      await page.locator("#composer-input").fill("继续实验");
      await page.locator("#send-button").click();
      await expect.poll(() => body).toBeTruthy();
      expect(body.advanced).toEqual({
        parentTaskId: "source",
        workspaceFork: true,
        context: { sourceTaskIds: ["source"], description: "沿用背景" }
      });
      await expect(page.locator("#send-button")).toBeDisabled();
      await expect(page.getByRole("checkbox", { name: "Fork 工作区" })).toBeDisabled();
      release();
      if (status === "ready") await expect.poll(() => runs).toBe(1);
      else {
        await expect(page.locator("#send-button")).toBeEnabled();
        expect(runs).toBe(0);
        await expect(page.locator("#composer-input")).toHaveValue("继续实验");
        await expect(page.getByRole("checkbox", { name: "集成已有上下文" })).toBeChecked();
        await page.locator("#send-button").click();
        await expect.poll(() => requests.length).toBe(2);
        expect(requests[1].requestId).toBe(requests[0].requestId);
        expect(requests[1].taskId).toBe(requests[0].taskId);
        expect(requests[0].requestId).toBeTruthy();
        await expect(page.locator("#send-button")).toBeEnabled();
      }
      expect(errors).toEqual([]);
    } finally {
      release();
      await dashboard.stop();
    }
  });
}

for (const preparation of [undefined, { status: "ready" }]) {
  test(`fork-only creation refuses legacy backend response ${preparation ? "without independent workspace" : "without preparation metadata"}`, async ({
    page
  }) => {
    const dashboard = await startDashboard({ modelEndpoint: "http://127.0.0.1:1/v1" });
    let body;
    let runs = 0;
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      const seed = await page.request.post(`${dashboard.base}/api/tasks`, {
        data: { taskId: "fork-source", goal: "来源工作区" }
      });
      expect(seed.ok()).toBe(true);
      const source = await seed.json();
      await page.route("**/api/tasks", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        body = route.request().postDataJSON();
        // Older backends can accept the request but silently ignore advanced options.
        const task = { ...source, taskId: body.taskId, goal: body.goal, status: "created" };
        delete task.executionWorkspaceRoot;
        delete task.contextPreparation;
        if (preparation) task.contextPreparation = preparation;
        await route.fulfill({ status: 201, json: task });
      });
      await page.route("**/run", async (route) => {
        runs++;
        await route.fulfill({ status: 202, json: { runId: "must-not-start" } });
      });
      await page.goto(`${dashboard.base}/?task=fork-source`);
      await expect(page.locator('.conversation-item[data-task="fork-source"]')).toHaveClass(/active/);
      await page.locator("#new-conversation").click();
      await page.locator(".task-creation-options summary").click();
      await page.getByRole("checkbox", { name: "Fork 工作区" }).check();
      await expect(page.getByRole("checkbox", { name: "集成已有上下文" })).not.toBeChecked();
      await page.locator("#composer-input").fill("仅在独立分支运行");
      await page.locator("#send-button").click();
      await expect.poll(() => body).toBeTruthy();
      expect(body.advanced).toEqual({ parentTaskId: "fork-source", workspaceFork: true });
      await expect(page.locator("#send-button")).toBeEnabled();
      await expect(page.locator("#toast")).toContainText("上下文尚未准备完成");
      expect(runs).toBe(0);
      await expect(page.locator("#composer-input")).toHaveValue("仅在独立分支运行");
      await expect(page.getByRole("checkbox", { name: "Fork 工作区" })).toBeChecked();
      expect(errors).toEqual([]);
    } finally {
      await dashboard.stop();
    }
  });
}
