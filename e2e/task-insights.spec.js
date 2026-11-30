import { test, expect } from "@playwright/test";
import { startDashboard } from "../test/dashboard-fixture.mjs";

// Isolated controller fixture: no Task creation, model request, or user logs.
test("archive navigation remains read-only and title lineage is complete and keyboard accessible", async ({
  page
}) => {
  const dashboard = await startDashboard({ defaultProject: false });
  try {
    await page.route("**/insights-fixture", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<html><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/ui.css"></head><body><h1 id="title">当前标题</h1><button id="new-project">新建项目</button><button id="new-conversation">新建</button><span id="conversation-count"></span><span id="project-context"></span><div id="project-list"></div></body></html>'
      })
    );
    await page.goto(`${dashboard.base}/insights-fixture`);
    await page.evaluate(async () => {
      const { createProjectController } = await import("/assets/controllers/project-controller.js");
      const { createTaskLineageController } = await import("/assets/controllers/task-lineage-controller.js");
      const state = { tasks: [], projects: [], selected: null, collapsedProjects: new Set() };
      const calls = [];
      const lineage = createTaskLineageController({
        getSelectedTaskId: () => state.selected,
        api: async (path) => {
          calls.push(path);
          return {
            branches: [
              {
                taskId: "archived",
                fork: { parentTaskId: "parent", atEntryId: "cut", createdAt: "2026-01-01" },
                entries: Array.from({ length: 60 }, (_, i) => ({
                  id: String(i),
                  title: `标题 ${i}`,
                  effectiveAt: new Date(Date.UTC(2026, 0, 2 + i)).toISOString()
                }))
              }
            ]
          };
        }
      });
      lineage.mount(document.querySelector("#title"));
      const controller = createProjectController({
        state,
        $: (selector) => document.querySelector(selector),
        api: async (path) => {
          calls.push(path);
          return {};
        },
        showToast() {},
        beginConversation: () => {
          throw new Error("must not start a draft");
        },
        selectConversation: (id) => {
          state.selected = id;
          lineage.sync();
        },
        conversationTitle: (task) => task.title,
        stateText: (status) => status,
        openTaskMenu() {},
        taskMenuOpen: () => false,
        getNavigationIdentity: () => state.selected
      });
      controller.accept({
        projects: [{ projectId: "p", projectName: "项目", activity: { state: "active" } }],
        tasks: [
          { taskId: "faded", projectId: "p", title: "淡出", activity: { state: "faded" } },
          { taskId: "active", projectId: "p", title: "活跃", activity: { state: "active" } },
          {
            taskId: "archived",
            projectId: "p",
            title: "归档",
            activity: { state: "archived", archivedAt: "2026-01-01" }
          }
        ]
      });
      controller.render();
      window.insightsFixture = { state, calls, controller, lineage };
    });
    await expect(page.locator("[data-task]")).toHaveText(["活跃", "淡出"]);
    await expect(page.locator('[data-task="archived"]')).toHaveCount(0);
    await page.getByRole("button", { name: "已归档", exact: true }).click();
    await expect(page.locator("[data-task]")).toHaveText(["归档"]);
    await page.locator('[data-task="archived"]').click();
    await page.getByRole("button", { name: "标题脉络", exact: true }).click();
    await expect(page.locator(".task-lineage-timeline li")).toHaveCount(61);
    await expect(page.locator(".task-lineage-timeline li").first()).toContainText("工作区分支");
    await expect(page.locator(".task-lineage-timeline li").last()).toContainText("标题 59");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(page.getByRole("button", { name: "标题脉络", exact: true })).toBeFocused();
    expect(await page.evaluate(() => window.insightsFixture.calls)).toEqual([
      "/api/tasks/archived/title-history"
    ]);
    expect(
      await page.evaluate(
        () => window.insightsFixture.state.tasks.find((task) => task.taskId === "archived").activity.state
      )
    ).toBe("archived");
  } finally {
    await dashboard.stop();
  }
});
