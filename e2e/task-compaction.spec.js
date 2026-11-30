import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { startDashboard } from "../test/dashboard-fixture.mjs";

const budgetError =
  "Imported context budget preflight refused continuation (1970000 conservative input units; 239616 available).";
async function fixture(page) {
  const dashboard = await startDashboard({ modelEndpoint: "http://127.0.0.1:1/v1" });
  const errors = [],
    calls = [];
  let runs = 0;
  page.on("pageerror", (error) => errors.push(error.message));
  for (const taskId of ["source", "other"]) {
    const response = await page.request.post(`${dashboard.base}/api/tasks`, {
      data: { taskId, goal: taskId === "source" ? "原始导入研究" : "其他工作" }
    });
    expect(response.ok()).toBe(true);
  }
  await page.route("**/api/tasks/source", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch(),
      data = await response.json();
    data.task = { ...data.task, status: "failed", lastError: budgetError };
    await route.fulfill({ response, json: data });
  });
  await page.route("**/run", async (route) => {
    runs++;
    await route.fulfill({ status: 500, json: { error: "No Main may run" } });
  });
  const createReady = async (body) => {
    const response = await page.request.post(`${dashboard.base}/api/tasks`, {
      data: { taskId: body.taskId, goal: "压缩副本研究" }
    });
    expect(response.ok()).toBe(true);
    return {
      ...(await response.json()),
      contextPreparation: { status: "ready", contextId: "prepared-copy" }
    };
  };
  return { dashboard, errors, calls, createReady, runs: () => runs };
}

test("explicit copy requires confirmation, preserves original, and retries one identity until ready", async ({
  page
}) => {
  const f = await fixture(page);
  try {
    await page.route("**/compact-copy", async (route) => {
      const body = route.request().postDataJSON();
      f.calls.push({ source: route.request().url(), body });
      if (f.calls.length === 1) return route.fulfill({ status: 503, json: { error: "network unavailable" } });
      if (f.calls.length === 2)
        return route.fulfill({
          status: 201,
          json: { taskId: body.taskId, contextPreparation: { status: "failed" } }
        });
      await route.fulfill({ status: 201, json: await f.createReady(body) });
    });
    await page.goto(`${f.dashboard.base}/?task=source`);
    const action = page.locator("[data-compact-copy]");
    await expect(action).toHaveCount(1);
    await expect(page.locator("[data-retry-request]")).toHaveCount(0);
    expect(f.calls).toHaveLength(0);
    await action.click();
    const dialog = page.getByRole("dialog", { name: "创建压缩副本", exact: true });
    await expect(dialog).toContainText("可能遗漏细节");
    await expect(dialog).toContainText("原会话和完整档案保留");
    await expect(dialog).toContainText("会调用当前模型，产生额外费用");
    await expect(dialog).toContainText("完成后在新会话继续，不执行原任务");
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(f.calls).toHaveLength(0);
    await action.click();
    await dialog.getByRole("button", { name: "确认创建压缩副本", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("原会话保持不变");
    await dialog.getByRole("button", { name: "重试创建压缩副本", exact: true }).click();
    await expect.poll(() => f.calls.length).toBe(2);
    await expect(dialog).toBeVisible();
    await expect(page.locator('[data-task="source"]')).toHaveClass(/active/);
    await dialog.getByRole("button", { name: "重试创建压缩副本", exact: true }).click();
    await expect.poll(() => f.calls.length).toBe(3);
    await expect(dialog).toBeHidden();
    const body = f.calls[0].body;
    expect(body.confirmLossy).toBe(true);
    expect(body.taskId).toMatch(/^task-/);
    expect(body.requestId).toBeTruthy();
    expect(f.calls.map((call) => call.body)).toEqual([body, body, body]);
    expect(f.calls.every((call) => call.source.endsWith("/api/tasks/source/compact-copy"))).toBe(true);
    await expect(page.locator(`[data-task="${body.taskId}"]`)).toHaveClass(/active/);
    const original = await (await page.request.get(`${f.dashboard.base}/api/tasks/source`)).json();
    expect(original.task.goal).toBe("原始导入研究");
    expect(original.task.activeRunId).toBeUndefined();
    expect(f.runs()).toBe(0);
    expect(f.errors).toEqual([]);
  } finally {
    await f.dashboard.stop();
  }
});

test("late copy completion never takes navigation from another source", async ({ page }) => {
  const f = await fixture(page);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  try {
    await page.route("**/compact-copy", async (route) => {
      const body = route.request().postDataJSON();
      f.calls.push(body);
      await gate;
      await route.fulfill({ status: 201, json: await f.createReady(body) });
    });
    await page.goto(`${f.dashboard.base}/?task=source`);
    await page.locator("[data-compact-copy]").click();
    const dialog = page.getByRole("dialog", { name: "创建压缩副本", exact: true });
    await dialog.getByRole("button", { name: "确认创建压缩副本", exact: true }).click();
    await expect.poll(() => f.calls.length).toBe(1);
    await expect(dialog.getByRole("button", { name: "正在创建…", exact: true })).toBeDisabled();
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await page.locator('[data-task="other"]').click();
    await expect(page.locator('[data-task="other"]')).toHaveClass(/active/);
    release();
    await expect(page.locator("#toast")).toContainText("压缩副本已创建");
    await expect(page.locator('[data-task="other"]')).toHaveClass(/active/);
    expect(f.runs()).toBe(0);
    expect(f.errors).toEqual([]);
  } finally {
    release();
    await f.dashboard.stop();
  }
});

test("a failing navigation port never reports successful paid preparation as a retryable failure", async ({
  page
}) => {
  await page.route("http://127.0.0.1:32123/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: "<main></main>" });
    if (!path.startsWith("/assets/")) return route.abort();
    return route.fulfill({
      contentType: "text/javascript",
      body: await readFile(new URL(`../web${path}`, import.meta.url), "utf8")
    });
  });
  await page.goto("http://127.0.0.1:32123/");
  await page.evaluate(async () => {
    const { createTaskCompactionController } =
      await import("/assets/controllers/task-compaction-controller.js");
    window.preparations = 0;
    window.compactionToast = "";
    window.compaction = createTaskCompactionController({
      getSelectedTaskId: () => "source",
      api: async (_path, options) => {
        window.preparations++;
        return { taskId: JSON.parse(options.body).taskId, contextPreparation: { status: "ready" } };
      },
      onCreated: async () => {
        throw new Error("list refresh unavailable");
      },
      showToast: (message) => {
        window.compactionToast = message;
      }
    });
    window.compaction.open("source");
  });
  const dialog = page.getByRole("dialog", { name: "创建压缩副本", exact: true });
  await dialog.getByRole("button", { name: "确认创建压缩副本", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => window.preparations)).toBe(1);
  expect(await page.evaluate(() => window.compactionToast)).toBe("压缩副本已创建，请从会话列表打开。");
  await page.evaluate(() => window.compaction.destroy());
});
