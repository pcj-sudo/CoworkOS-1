import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

// Exercise native keyboard/checkbox behavior against the real browser modules, without model calls.
async function setup(page) {
  await page.route("http://creation.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<main id="composer"></main><div id="estimate"></div>'
      });
    if (
      !/^\/assets\/(controllers\/(task-creation-options|task-estimate-controller)|ui\/language)\.js$/.test(
        path
      )
    )
      return route.abort();
    await route.fulfill({
      contentType: "text/javascript",
      body: await readFile(new URL(`../web${path}`, import.meta.url), "utf8")
    });
  });
  await page.goto("http://creation.test/");
  await page.evaluate(async () => {
    const { createTaskCreationOptions, assertTaskCreationReady } =
      await import("/assets/controllers/task-creation-options.js");
    const { createTaskEstimateController } = await import("/assets/controllers/task-estimate-controller.js");
    window.options = createTaskCreationOptions({ storage: localStorage });
    window.assertReady = assertTaskCreationReady;
    window.sources = {
      projectId: "p1",
      taskId: null,
      draftKey: "new",
      parentTaskId: "t1",
      tasks: [
        { taskId: "t1", projectId: "p1", title: "研究" },
        { taskId: "t2", projectId: "p1", title: "评测" },
        { taskId: "foreign", projectId: "p2", title: "其他项目" }
      ]
    };
    window.options.mount(document.querySelector("#composer"));
    window.options.updateSources(window.sources);
    window.clock = 100000;
    window.estimate = createTaskEstimateController({ now: () => window.clock });
    document.querySelector("#estimate").innerHTML =
      '<span class="task-run-estimate" data-task-estimate="t1"></span><span class="task-run-estimate" data-task-estimate="t2"></span>';
  });
}

test("advanced options support keyboard, independent checkboxes and project-scoped drafts", async ({
  page
}) => {
  await setup(page);
  expect(await page.evaluate(() => window.options.getOptions())).toBeUndefined();
  await page.locator("summary").focus();
  await page.keyboard.press("Enter");
  const fork = page.getByRole("checkbox", { name: "Fork 工作区" });
  const context = page.getByRole("checkbox", { name: "集成已有上下文" });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  await expect(fork).toBeChecked();
  expect(await page.evaluate(() => window.options.getOptions())).toEqual({
    parentTaskId: "t1",
    workspaceFork: true
  });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  await expect(context).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "其他项目" })).toHaveCount(0);
  await page.getByRole("checkbox", { name: "研究", exact: true }).check();
  await page.getByRole("checkbox", { name: "评测", exact: true }).check();
  await page.getByRole("textbox", { name: "补充描述" }).fill("沿用研究背景");
  await fork.uncheck();
  const expected = { context: { sourceTaskIds: ["t1", "t2"], description: "沿用研究背景" } };
  expect(await page.evaluate(() => window.options.getOptions())).toEqual(expected);
  await page.evaluate(() =>
    window.options.updateSources({ ...window.sources, projectId: "p2", parentTaskId: "foreign" })
  );
  expect(await page.evaluate(() => window.options.getOptions())).toBeUndefined();
  await page.evaluate(() => window.options.updateSources(window.sources));
  expect(await page.evaluate(() => window.options.getOptions())).toEqual(expected);
});

test("late creation cleanup only resets its own draft and busy state; readiness fails closed", async ({
  page
}) => {
  await setup(page);
  await page.locator("summary").click();
  await page.getByRole("checkbox", { name: "Fork 工作区" }).check();
  await page.evaluate(() => {
    window.originIdentity = window.options.captureIdentity();
    window.options.setBusy(true, window.originIdentity);
  });
  await expect(page.getByRole("checkbox", { name: "Fork 工作区" })).toBeDisabled();
  await page.evaluate(() =>
    window.options.updateSources({ ...window.sources, projectId: "p2", parentTaskId: "foreign" })
  );
  await page.locator("summary").click();
  await page.getByRole("checkbox", { name: "Fork 工作区" }).check();
  await page.evaluate(() => {
    window.options.reset(window.originIdentity);
    window.options.setBusy(false, window.originIdentity);
  });
  expect(await page.evaluate(() => window.options.getOptions())).toEqual({
    parentTaskId: "foreign",
    workspaceFork: true
  });
  const states = await page.evaluate(() =>
    [undefined, "preparing", "failed", "ready"].map((status) => {
      try {
        window.assertReady(
          { contextPreparation: status ? { status } : undefined },
          { context: { sourceTaskIds: ["t1"] } }
        );
        return "ready";
      } catch {
        return "blocked";
      }
    })
  );
  expect(states).toEqual(["blocked", "blocked", "blocked", "ready"]);
});

test("sidebar estimates update every running row locally without selection", async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    window.rows = [
      {
        taskId: "t1",
        activeRunId: "r1",
        status: "running",
        runEstimate: { runId: "r1", startedAt: 100000, correctedSeconds: 30, state: "ready" }
      },
      {
        taskId: "t2",
        activeRunId: "r2",
        status: "running",
        runEstimate: { runId: "r2", startedAt: 100000, correctedSeconds: 180, state: "ready" }
      }
    ];
    window.syncEstimates = () => window.estimate.sync(document.querySelector("#estimate"), window.rows);
    window.syncEstimates();
  });
  await expect(page.locator("[data-task-estimate=t1]")).toHaveText("约剩 1 分钟");
  await expect(page.locator("[data-task-estimate=t2]")).toHaveText("约剩 3 分钟");
  for (const [offset, text] of [
    [30000, "约剩 0 分钟"],
    [31000, "超<1分 / 估1分"],
    [89000, "超<1分 / 估1分"],
    [90000, "超1分 / 估1分"]
  ]) {
    await page.evaluate((delta) => {
      window.clock = 100000 + delta;
      window.estimate.tick();
    }, offset);
    await expect(page.locator("[data-task-estimate=t1]")).toHaveText(text);
  }
  await expect(page.locator("[data-task-estimate=t1]")).toHaveText("超1分 / 估1分");
  await expect(page.locator("[data-task-estimate=t2]")).toHaveText("约剩 2 分钟");
  await page.evaluate(() => {
    window.rows[0].runEstimate.runId = "old";
    window.syncEstimates();
  });
  await expect(page.locator("[data-task-estimate=t1]")).toHaveText("估算中");
  await page.evaluate(() => {
    window.rows[0].status = "completed";
    window.rows[1].status = "waiting";
    window.syncEstimates();
  });
  await expect(page.locator("[data-task-estimate=t1]")).toBeHidden();
  await expect(page.locator("[data-task-estimate=t2]")).toBeHidden();
  await page.evaluate(() => window.estimate.destroy());
});
