import { test, expect } from "@playwright/test";
import { startDashboard } from "../test/dashboard-fixture.mjs";

test("deleted Codex import unlocks in the assembled app and reimports only through a new prepare", async ({
  page
}) => {
  const dashboard = await startDashboard({ modelEndpoint: "http://127.0.0.1:1/v1" });
  let deleted = false;
  const preparations = [],
    commits = [],
    errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.route("**/api/session-import/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      const body = route.request().method() === "POST" ? route.request().postDataJSON() : undefined;
      let data;
      if (path.endsWith("discover"))
        data = {
          sessions: [
            {
              sourceId: "source-current",
              title: "可重导的历史会话",
              cwd: "/fixture/source",
              status: "supported"
            }
          ],
          roots: []
        };
      else if (path.endsWith("preview")) data = { status: "supported", sourceHandle: "source-handle" };
      else if (path.endsWith("prepare")) {
        preparations.push(body);
        data = { importId: `operation-${preparations.length}` };
      } else if (path.endsWith("commit")) {
        commits.push(path);
        data = { state: "committed", taskId: preparations.length === 1 ? "old-task" : "replacement-task" };
      } else if (path.endsWith("status"))
        data = deleted
          ? { state: "missing", taskId: "old-task", error: "Committed imported Task is missing" }
          : { state: "committed", taskId: "old-task" };
      else throw new Error(`Unexpected fixture request ${path}`);
      await route.fulfill({ json: data });
    });
    await page.goto(dashboard.base);
    await page.locator("#session-import-open").click();
    const panel = page.locator("[data-import-list]");
    await expect(panel).toContainText("可重导的历史会话");
    const destination = page.locator("[data-import-project]");
    await destination.selectOption("");
    await page.locator("[data-import-session-check]").check();
    await page.locator("[data-import-start]").click();
    await expect(page.locator("[data-import-status]")).toHaveText("1 个已导入 · 0 个失败或受阻");
    await expect(panel.getByRole("button", { name: "打开并续接" })).toBeVisible();
    await page.locator("[data-import-close]").click();
    deleted = true;
    await page.locator("#session-import-open").click();
    await expect(page.locator(".session-import-state")).toHaveText("可重新导入");
    await expect(panel).toContainText("之前导入的会话已删除，请刷新后重新导入");
    await expect(panel.getByRole("button", { name: "打开并续接" })).toHaveCount(0);
    await expect(page.locator("[data-import-session-check]")).toBeEnabled();
    await expect(destination).toHaveValue("");
    await page.locator("[data-import-session-check]").check();
    await page.locator("[data-import-start]").click();
    await expect(page.locator("[data-import-status]")).toHaveText("1 个已导入 · 0 个失败或受阻");
    expect(preparations).toHaveLength(2);
    expect(
      preparations.every((body) => body.projectId === undefined && body.projectAssignment === undefined)
    ).toBe(true);
    expect(commits).toEqual([
      "/api/session-import/operation-1/commit",
      "/api/session-import/operation-2/commit"
    ]);
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("an import attempt rejected by an old committed journal is never counted as success and stays retryable", async ({
  page
}) => {
  const dashboard = await startDashboard({ modelEndpoint: "http://127.0.0.1:1/v1" });
  const calls = [],
    errors = [];
  let prepares = 0;
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.route("**/api/session-import/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      calls.push(path);
      let data;
      if (path.endsWith("discover"))
        data = {
          sessions: [{ sourceId: "deleted-source", title: "已删除后再次选择的会话", status: "supported" }],
          roots: []
        };
      else if (path.endsWith("preview")) data = { status: "supported", sourceHandle: "trusted-handle" };
      else if (path.endsWith("prepare"))
        data = { importId: ++prepares === 1 ? "old-operation" : "new-operation" };
      else if (path === "/api/session-import/old-operation/commit") {
        await route.fulfill({ status: 400, json: { error: "Committed imported Task is missing" } });
        return;
      } else if (path.endsWith("status")) data = { state: "committed", taskId: "deleted-task" };
      else if (path === "/api/session-import/new-operation/commit")
        data = { state: "committed", taskId: "replacement-task" };
      else throw new Error(`Unexpected fixture request ${path}`);
      await route.fulfill({ json: data });
    });
    await page.goto(dashboard.base);
    await page.locator("#session-import-open").click();
    await expect(page.locator("[data-import-list]")).toContainText("已删除后再次选择的会话");
    await page.locator("[data-import-session-check]").check();
    await page.locator("[data-import-start]").click();
    await expect(page.locator("[data-import-status]")).toHaveText("0 个已导入 · 1 个失败或受阻");
    await expect(page.locator(".session-import-state")).toHaveText("可重新导入");
    await expect(page.locator("[data-import-list]")).toContainText("之前导入的会话已删除，请刷新后重新导入");
    await expect(page.locator("[data-import-list]").getByRole("button", { name: "打开并续接" })).toHaveCount(
      0
    );
    await expect(page.locator("[data-import-session-check]")).toBeEnabled();
    await expect(page.locator("[data-import-start]")).toBeEnabled();
    await page.locator("[data-import-start]").click();
    await expect(page.locator("[data-import-status]")).toHaveText("1 个已导入 · 0 个失败或受阻");
    expect(prepares).toBe(2);
    expect(calls.filter((path) => path.endsWith("commit"))).toEqual([
      "/api/session-import/old-operation/commit",
      "/api/session-import/new-operation/commit"
    ]);
    expect(calls.filter((path) => path.endsWith("preview"))).toHaveLength(2);
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});
