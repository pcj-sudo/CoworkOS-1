import { expect, test } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture, protocolStream } from "../test/model-protocol-fixture.mjs";
import { nativeCliFixture } from "../test/native-cli-fixture.mjs";

test("the team panel shows available backends before a task and tracks delegated members separately", async ({
  page
}) => {
  test.skip(process.platform === "win32", "Native CLI fixture uses an executable script");
  const directory = await mkdtemp(join(tmpdir(), "cowork-subagents-ui-"));
  const codex = await nativeCliFixture(directory, "codex");
  const claude = await nativeCliFixture(directory, "claude-code", false);
  const model = await modelProtocolFixture("openai-completions", ({ messages }) => {
    const history = JSON.stringify(messages);
    if (history.includes("Codex fixture completed the task.")) return { text: "Codex 子任务已回传" };
    if (history.includes('"name":"list_subagent_backends"') && history.includes("Local native coding agent"))
      return {
        name: "call_subagent",
        arguments: { backendId: "codex", mode: "sync", task: "核对原生 CLI 接入" }
      };
    return { name: "list_subagent_backends", arguments: {} };
  });
  let dashboard;
  try {
    dashboard = await startDashboard({ modelEndpoint: model.baseUrl, env: { ...codex.env, ...claude.env } });
    await page.goto(dashboard.base);
    await page.getByRole("button", { name: "切换任务面板", exact: true }).click();
    const team = page.getByRole("region", { name: "智能体团队" });
    const types = team.getByRole("list", { name: "子智能体类型" });
    const members = team.getByRole("group", { name: "会话成员" });
    await expect(team.locator("#team-heading + #team-backends").getByRole("list")).toBeVisible();
    const galaxy = members.getByRole("group", { name: "智能体星系，点击星体查看执行轨迹" });
    await expect(galaxy).toBeVisible();
    await galaxy.getByRole("button", { name: /执行轨迹/ }).click();
    await expect(members.locator("#team-trace-details")).toBeVisible();
    await expect(types.locator('[data-backend-id="pi"]')).toHaveText(/CoworkOS Pi.*可用/);
    await expect(types.locator('[data-backend-id="hermes"]')).toHaveText(/Hermes Agent.*未配置/);
    await expect(types.locator('[data-backend-id="codex"]')).toHaveText(/Codex.*可用/);
    await expect(types.locator('[data-backend-id="claude-code"]')).toHaveText(/Claude Code.*需登录/);
    await expect(galaxy.locator(".galaxy-star-satellite")).toHaveCount(0);
    await claude.signIn();
    await team.getByRole("button", { name: "刷新智能体状态" }).click();
    await expect(types.locator('[data-backend-id="claude-code"]')).toHaveText(/Claude Code.*可用/);
    await page.locator("#composer-input").fill("请交给 Codex 核对接入");
    await page.locator("#composer-input").press("Enter");
    await expect(page.locator("#conversation")).toContainText("Codex 子任务已回传", { timeout: 35_000 });
    await expect(members.locator(".member-chip").filter({ hasText: "Codex" })).toHaveCount(1);
    await expect(types.locator('[data-backend-id="codex"]')).toHaveText(/Codex.*可用/);
  } finally {
    await dashboard?.stop();
    await model.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Claude Code can choose, verify and change its model independently of Main", async ({ page }) => {
  test.skip(process.platform === "win32", "Native CLI fixture uses an executable script");
  const directory = await mkdtemp(join(tmpdir(), "cowork-claude-guide-"));
  const claude = await nativeCliFixture(directory, "claude-code", false, "claude-fixture");
  const probes = [];
  let canUseMessages = false;
  let canUseIndependent = false;
  const provider = createServer(async (req, res) => {
    if (req.url === "/v1/models" || req.url === "/claude/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":[{"id":"dev-fixture"}]}');
      return;
    }
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    if (req.url === "/v1/messages" || req.url === "/claude/v1/messages") {
      probes.push({ body, auth: req.headers.authorization, url: req.url });
      if (!(req.url === "/v1/messages" ? canUseMessages : canUseIndependent)) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    }
    if (req.url === "/v1/responses") {
      if (body.model !== "dev-fixture") return res.writeHead(400).end();
      const history = JSON.stringify(body.input);
      const reply = history.includes("Claude Code fixture completed the task.")
        ? { text: "Claude Code 子任务已回传" }
        : {
            name: "call_subagent",
            arguments: { backendId: "claude-code", mode: "sync", task: "核对 Dev 连接" }
          };
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(protocolStream("openai-responses", reply));
    }
    res.writeHead(404).end();
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  let dashboard;
  try {
    dashboard = await startDashboard({ env: { COWORK_SUBAGENT_SETUP: "1", ...claude.env } });
    await page.goto(dashboard.base);
    await page.getByRole("button", { name: "切换任务面板", exact: true }).click();
    const team = page.getByRole("region", { name: "智能体团队" });
    await team.getByRole("button", { name: "配置 Claude Code" }).click();
    const guide = team.getByRole("region", { name: "接入 Claude Code" });
    const connection = guide.getByRole("combobox", { name: "连接方式" });
    const row = team.locator('[data-backend-id="claude-code"]');
    await expect(guide).toBeVisible();
    await expect(team.getByRole("button", { name: "配置 Claude Code" })).toHaveAttribute(
      "aria-expanded",
      "true"
    );
    await expect(guide.locator('[aria-current="step"]')).toHaveText("选择连接");
    await expect(connection).toHaveValue("");
    await guide.getByRole("button", { name: "打开模型设置" }).click();
    const settings = page.getByRole("dialog", { name: "连接模型" });
    await settings.locator('[name="profileName"]').fill("引导验收");
    await settings.locator('[name="baseUrl"]').fill(`http://127.0.0.1:${provider.address().port}/v1`);
    await settings.locator('[name="model"]').fill("dev-fixture");
    await settings.locator('[name="apiKey"]').fill("guide-fixture-key");
    await settings.getByRole("button", { name: "保存连接", exact: true }).click();
    await expect(guide.locator('[aria-current="step"]')).toHaveText("选择连接");
    await expect(connection).toHaveValue("");
    await connection.selectOption("main");
    await expect(guide.locator('[aria-current="step"]')).toHaveText("验证接入");
    await guide.getByRole("button", { name: "测试并启用" }).click();
    await expect(guide.getByRole("alert")).toContainText("未通过 Anthropic Messages 测试");
    await expect(team.locator('[data-backend-id="claude-code"]')).toHaveAttribute(
      "data-state",
      "sign-in-required"
    );
    canUseMessages = true;
    await guide.getByRole("button", { name: "测试并启用" }).click();
    await expect(row).toHaveText(/可用 · 跟随主智能体/);
    await guide.getByRole("button", { name: "收起接入引导" }).click();
    await team.getByRole("button", { name: "管理 Claude Code" }).click();
    await expect(guide.getByRole("button", { name: "重新测试连接" })).toBeVisible();
    await expect(connection).toHaveValue("main");
    await guide.getByRole("button", { name: "新增模型连接" }).click();
    await expect(settings.locator('[name="baseUrl"]')).toHaveValue("");
    await expect(settings.getByRole("button", { name: "保存并启用" })).toBeHidden();
    await settings.locator('[name="profileName"]').fill("Claude 独立连接");
    await settings.locator('[name="baseUrl"]').fill(`http://127.0.0.1:${provider.address().port}/claude/v1`);
    await settings.locator('[name="model"]').fill("claude-fixture");
    await settings.locator('[name="apiKey"]').fill("independent-fixture-key");
    await settings.getByRole("button", { name: "保存连接", exact: true }).click();
    await expect(connection).toHaveValue(/^profile:/);
    await guide.getByRole("button", { name: "测试并启用" }).click();
    await expect(guide.getByRole("alert")).toContainText("未通过 Anthropic Messages 测试");
    await expect(row).toHaveText(/可用 · 跟随主智能体/);
    canUseIndependent = true;
    await guide.getByRole("button", { name: "测试并启用" }).click();
    await expect(row).toHaveText(/可用 · 独立模型/);
    await expect(guide.getByText(/当前： Claude 独立连接 · claude-fixture/)).toBeVisible();
    expect(probes.map(({ body, auth, url }) => [url, body.model, body.messages[0].content, auth])).toEqual([
      ["/v1/messages", "dev-fixture", "Reply OK.", "Bearer guide-fixture-key"],
      ["/v1/messages", "dev-fixture", "Reply OK.", "Bearer guide-fixture-key"],
      ["/claude/v1/messages", "claude-fixture", "Reply OK.", "Bearer independent-fixture-key"],
      ["/claude/v1/messages", "claude-fixture", "Reply OK.", "Bearer independent-fixture-key"]
    ]);
    await guide.getByRole("button", { name: "收起接入引导" }).click();
    await page.locator("#composer-input").fill("请用 Claude Code 核对连接");
    await page.locator("#composer-input").press("Enter");
    await expect(page.locator("#conversation")).toContainText("Claude Code 子任务已回传", {
      timeout: 30_000
    });
    await expect(team.locator(".member-chip").filter({ hasText: "Claude Code" })).toHaveCount(1);
    await claude.signIn();
    await team.getByRole("button", { name: "管理 Claude Code" }).click();
    await expect(connection).toHaveValue(/^profile:/);
    await guide.getByRole("button", { name: "停用接入" }).click();
    await expect(row).toHaveAttribute("data-state", "not-configured");
    await team.getByRole("button", { name: "刷新智能体状态" }).click();
    await expect(row).toHaveAttribute("data-state", "not-configured");
    await connection.selectOption("native");
    await guide.getByRole("button", { name: "切换到 CLI 登录" }).click();
    await expect(row).toHaveAttribute("data-state", "ready");
  } finally {
    await dashboard?.stop();
    provider.closeAllConnections();
    await new Promise((done) => provider.close(done));
    await rm(directory, { recursive: true, force: true });
  }
});
