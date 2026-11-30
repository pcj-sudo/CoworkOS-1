import { test, expect } from "@playwright/test";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { readNativeChromeLayout } from "../scripts/desktop-smoke-layout.mjs";

test("native chrome geometry ignores hidden controls but retains visible collisions", async ({ page }) => {
  const dashboard = await startDashboard();
  try {
    await page.setViewportSize({ width: 752, height: 700 });
    await page.goto(dashboard.base);
    await expect(page.locator(".task-lineage-entry")).toHaveCount(1);
    await page.evaluate(() => {
      document.documentElement.dataset.desktopPlatform = "darwin";
      document.documentElement.dataset.desktopFullscreen = "false";
      const hiddenAncestor = document.createElement("div");
      hiddenAncestor.hidden = true;
      hiddenAncestor.innerHTML = '<button id="hidden-ancestor-control">Hidden</button>';
      document.querySelector(".app-topbar").append(hiddenAncestor);
    });
    await expect(page.locator(".task-lineage-entry")).toBeHidden();
    await expect(page.getByRole("button", { name: "切换侧栏", exact: true })).toBeVisible();
    await expect(page.locator(".app-topbar .window-controls > button:visible")).toHaveCount(3);
    await expect(page.locator("#output-pane-toggle")).toBeVisible();
    const layout = await page.evaluate(readNativeChromeLayout);
    expect(layout.paddingLeft).toBe("104px");
    expect(layout.buttons.find((button) => button.className === "task-lineage-entry").visible).toBe(false);
    expect(layout.buttons.find((button) => button.id === "hidden-ancestor-control").visible).toBe(false);
    const visible = layout.buttons.filter((button) => button.visible);
    expect(visible.length).toBeGreaterThanOrEqual(4);
    for (const button of visible) {
      expect(button.left).toBeGreaterThanOrEqual(104);
      expect(button.right).toBeLessThanOrEqual(layout.width);
      expect(button.bottom).toBeLessThanOrEqual(64);
    }
    await page.evaluate(() => {
      const collision = document.createElement("button");
      collision.id = "visible-collision";
      collision.style.cssText = "position:fixed;left:0;top:0;width:32px;height:32px";
      document.querySelector(".app-topbar").append(collision);
    });
    const collision = (await page.evaluate(readNativeChromeLayout)).buttons.find(
      (button) => button.id === "visible-collision"
    );
    expect(collision.visible).toBe(true);
    expect(collision.left).toBe(0);
  } finally {
    await dashboard.stop();
  }
});
