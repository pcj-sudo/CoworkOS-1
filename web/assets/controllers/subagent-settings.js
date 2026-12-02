import { agentBackendIcon } from "../agent-backend.js";
import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";

const stateLabels = {
  ready: "可用",
  "not-configured": "未配置",
  "not-installed": "未安装",
  "sign-in-required": "需登录",
  unavailable: "检查失败"
};
const resumeCookie = "atria-agent-setup";
const agentTitles = { "claude-code": "接入 Claude Code", hermes: "接入 Hermes" };
const actionNames = {
  "claude-code": ["配置 Claude Code", "管理 Claude Code"],
  hermes: ["配置 Hermes", "管理 Hermes"]
};

export function installSubagentSettings({ request, openModelSettings, showTeam }) {
  const catalog = document.querySelector("#team-backends");
  const list = catalog.querySelector("ul");
  const status = catalog.querySelector("[data-team-backend-status]");
  const refresh = catalog.querySelector("[data-refresh-backends]");
  const panel = document.createElement("section");
  panel.id = "team-agent-setup";
  panel.className = "team-agent-setup";
  panel.hidden = true;
  panel.setAttribute("aria-labelledby", "team-agent-setup-title");
  panel.innerHTML = ui`<header><h4 id="team-agent-setup-title" tabindex="-1"></h4><button class="team-backend-action" type="button" data-close aria-label="收起接入引导" title="收起接入引导">${icon("close")}</button></header>
    <ol class="team-agent-setup-steps" aria-label="配置步骤"><li>安装 CLI</li><li>选择连接</li><li>验证接入</li></ol>
    <p data-connection-current hidden></p>
    <label class="team-agent-connection" hidden>连接方式<select data-connection></select></label>
    <h5 data-step-title></h5><p data-step-detail></p><p data-setup-error role="alert" hidden></p>
    <footer><button type="button" class="app-button is-secondary" data-disable hidden>停用接入</button><button type="button" class="app-button is-secondary" data-secondary hidden></button><button type="button" class="app-button is-primary" data-primary></button></footer>`;
  catalog.append(panel);
  const label = panel.querySelector("h4");
  const steps = [...panel.querySelectorAll("ol li")];
  const title = panel.querySelector("[data-step-title]");
  const detail = panel.querySelector("[data-step-detail]");
  const error = panel.querySelector("[data-setup-error]");
  const primary = panel.querySelector("[data-primary]");
  const secondary = panel.querySelector("[data-secondary]");
  const disable = panel.querySelector("[data-disable]");
  const selector = panel.querySelector("[data-connection]");
  const connectionLabel = selector.parentElement;
  const current = panel.querySelector("[data-connection-current]");
  const rows = new Map();
  let snapshot, loading, working, poll, guideId;
  let choice = "";
  let advance, auxiliary;
  let revision = 0;

  const currentSetup = () => (guideId === "hermes" ? snapshot?.hermesSetup : snapshot?.claudeSetup);
  const savedChoice = (setup) => {
    if (setup?.mode === "model") return setup.profileId ? `profile:${setup.profileId}` : "main";
    return setup?.mode === "native" && guideId === "claude-code" ? "native" : "";
  };

  function paintCatalog() {
    for (const backend of snapshot?.backends || []) {
      let row = rows.get(backend.id);
      if (!row) {
        row = document.createElement("li");
        row.dataset.backendId = backend.id;
        row.innerHTML = `<span class="team-backend-name">${agentBackendIcon({ backendId: backend.id })}<span></span></span><span class="team-backend-state"></span><button class="team-backend-action" type="button" hidden></button>`;
        row.querySelector("button").addEventListener("click", () => {
          if (!Object.hasOwn(agentTitles, backend.id)) void openModelSettings();
          else if (guideId === backend.id) closeGuide();
          else openGuide(backend.id);
        });
        rows.set(backend.id, row);
        list.append(row);
      }
      row.dataset.state = backend.state;
      row.querySelector(".team-backend-name > span:last-child").textContent = backend.name;
      const setup =
        backend.id === "claude-code"
          ? snapshot.claudeSetup
          : backend.id === "hermes"
            ? snapshot.hermesSetup
            : undefined;
      const label =
        setup?.mode === "disabled"
          ? "已停用"
          : Object.hasOwn(stateLabels, backend.state)
            ? stateLabels[backend.state]
            : "暂不可用";
      const connection =
        backend.id === "hermes" && snapshot.hermesSetup?.mode === "model"
          ? snapshot.hermesSetup.profileId
            ? "model-profile"
            : "cowork-model"
          : backend.connection;
      const connectionName =
        connection === "cowork-model" ? "跟随主智能体" : connection === "model-profile" ? "独立模型" : "";
      row.querySelector(".team-backend-state").textContent =
        connectionName && backend.state === "ready" ? `${ui(label)} · ${ui(connectionName)}` : ui(label);
      const button = row.querySelector("button");
      button.hidden = !(
        (backend.id === "claude-code" && snapshot.claudeSetup) ||
        (backend.id === "hermes" &&
          setup &&
          setup.mode !== "external" &&
          window.bookmanDesktop?.configureSubagent) ||
        (backend.id === "pi" && backend.state === "not-configured")
      );
      const manage = backend.state === "ready" || ["model", "native"].includes(setup?.mode);
      button.textContent = ui(manage ? "管理" : "配置");
      button.setAttribute("aria-label", ui(actionNames[backend.id]?.[Number(manage)] ?? "管理模型连接"));
      if (Object.hasOwn(agentTitles, backend.id)) {
        button.setAttribute("aria-controls", panel.id);
        button.setAttribute("aria-expanded", String(guideId === backend.id));
      }
    }
  }

  function setError(message = "") {
    error.textContent = message;
    error.hidden = !message;
  }

  function openGuide(id, initialChoice) {
    guideId = id;
    choice = initialChoice ?? savedChoice(currentSetup());
    setError();
    panel.hidden = false;
    label.textContent = ui(agentTitles[id]);
    paintCatalog();
    paintGuide();
    panel.scrollIntoView({ block: "nearest" });
    label.focus({ preventScroll: true });
    void load();
  }

  function closeGuide() {
    const trigger = rows.get(guideId)?.querySelector("button");
    panel.hidden = true;
    guideId = undefined;
    paintCatalog();
    trigger?.focus({ preventScroll: true });
  }

  function resumeAfterReload(id, initialChoice) {
    const value = initialChoice ? `${id}:${encodeURIComponent(initialChoice)}` : id;
    document.cookie = `${resumeCookie}=${value}; Path=/; SameSite=Strict; Max-Age=120`;
  }

  function editModel(addProfile) {
    const id = guideId;
    void openModelSettings({
      addProfile,
      afterSave: (profileId) => {
        const initialChoice = addProfile && profileId ? `profile:${profileId}` : "";
        if (window.bookmanDesktop) resumeAfterReload(id, initialChoice);
        else openGuide(id, initialChoice);
      }
    });
  }

  function installActions(setup) {
    if (guideId === "hermes") {
      if (setup.canInstall)
        return [
          "安装 Hermes",
          "CoworkOS 将通过 uv 安装 Hermes 和所需的 Python 环境。",
          "安装 Hermes",
          () => change("install"),
          "重新检测",
          load
        ];
      return [
        "安装 Hermes",
        "先安装 uv，再回到这里重新检测。",
        "打开 uv 安装指南",
        () => window.open("https://docs.astral.sh/uv/getting-started/installation/", "_blank", "noopener"),
        "重新检测",
        load
      ];
    }
    if (setup.canInstall)
      return [
        "安装 Claude Code",
        "CoworkOS 将从 Anthropic 的官方发布源下载 CLI。",
        "安装 Claude Code",
        () => change("install"),
        "重新检测",
        load
      ];
    return [
      "安装 Claude Code",
      "安装 CLI 后回到这里重新检测。",
      "打开官方安装指南",
      () => window.open("https://code.claude.com/docs/en/setup", "_blank", "noopener"),
      "重新检测",
      load
    ];
  }

  function guideContent(setup, step, ready, profile) {
    if (!setup) return ["正在读取接入状态…", "", "重新检查", load];
    if (setup.mode === "external") return ["", "由启动环境提供的 Hermes 连接。"];
    if (step === 0) return installActions(setup);
    const addLabel = setup.modelConfigured ? "新增模型连接" : "打开模型设置";
    const addConnection = () => editModel(setup.modelConfigured);
    if (choice === "native")
      return [
        "",
        ready && setup.mode === "native" ? "" : "在终端运行 claude auth login 后重新检测。",
        setup.mode === "native" ? "重新检测" : "切换到 CLI 登录",
        setup.mode === "native" ? load : () => change("native"),
        addLabel,
        addConnection
      ];
    const valid = Boolean(profile || (choice === "main" && setup.modelConfigured));
    return [
      "",
      valid && guideId === "claude-code" ? "所选网关需支持 Anthropic Messages。" : "",
      valid ? (ready && choice === savedChoice(setup) ? "重新测试连接" : "测试并启用") : undefined,
      valid ? () => change("reuse", profile?.id) : undefined,
      addLabel,
      addConnection
    ];
  }

  function paintSelector(setup, profiles) {
    selector.replaceChildren(new Option(ui("请选择连接"), ""));
    if (setup.modelConfigured) selector.add(new Option(`${ui("跟随主智能体")} · ${setup.model}`, "main"));
    if (profiles.length) {
      const independent = document.createElement("optgroup");
      independent.label = ui("独立模型");
      for (const { id, name, model } of profiles)
        independent.append(new Option(`${name} · ${model}`, `profile:${id}`));
      selector.append(independent);
    }
    if (guideId === "claude-code") selector.add(new Option(ui("CLI 登录"), "native"));
    if (![...selector.options].some(({ value }) => value === choice))
      selector.add(new Option(ui("找不到所选模型连接"), choice));
    selector.value = choice;
  }

  function paintGuide() {
    if (panel.hidden) return;
    const setup = currentSetup();
    const ready = snapshot?.backends.some(({ id, state }) => id === guideId && state === "ready");
    const profiles = snapshot?.modelProfiles ?? [];
    const profile = profiles.find(({ id }) => `profile:${id}` === choice);
    const active = ["model", "native", "external"].includes(setup?.mode);
    const step = !setup?.installed ? 0 : choice && (choice !== "main" || setup.modelConfigured) ? 2 : 1;
    steps[0].parentElement.hidden = active;
    steps.forEach((item, index) => {
      item.dataset.done = String(index < step);
      if (index === step) item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
    });
    current.hidden = !active || setup.mode === "external";
    if (setup?.mode === "model") {
      const saved = profiles.find(({ id }) => id === setup.profileId);
      const description = setup.profileId
        ? saved
          ? `${saved.name} · ${saved.model}`
          : ui("找不到所选模型连接")
        : [ui("跟随主智能体"), setup.model].filter(Boolean).join(" · ");
      current.textContent = ui`当前： ${description}`;
    } else if (setup?.mode === "native") {
      current.textContent = ui`当前： ${ui(guideId === "hermes" ? "Hermes 自有配置" : "CLI 登录")}`;
    }
    connectionLabel.hidden = !setup?.installed || setup.mode === "external";
    if (!connectionLabel.hidden) paintSelector(setup, profiles);
    const operation = working?.id === guideId ? working.action : setup?.operation;
    const [heading, description, actionLabel, action, extraLabel, extraAction] = guideContent(
      setup,
      step,
      ready,
      profile
    );
    title.textContent = ui(heading);
    title.hidden = !heading;
    detail.textContent = description ? ui(description) : "";
    detail.hidden = !description;
    primary.hidden = !operation && !actionLabel;
    primary.textContent = operation
      ? ui(operation === "install" ? "正在安装…" : "请稍候…")
      : actionLabel
        ? ui(actionLabel)
        : "";
    primary.disabled = Boolean(working || operation || (!setup && loading));
    secondary.hidden = !extraLabel;
    secondary.disabled = Boolean(working || operation);
    secondary.textContent = extraLabel ? ui(extraLabel) : "";
    disable.hidden = !active || setup.mode === "external";
    disable.disabled = Boolean(working || operation);
    selector.disabled = Boolean(working || operation);
    advance = action;
    auxiliary = extraAction;
  }

  function apply(result) {
    snapshot = result;
    status.hidden = true;
    paintCatalog();
    paintGuide();
    clearTimeout(poll);
    if ((snapshot.claudeSetup?.operation || snapshot.hermesSetup?.operation) && !working)
      poll = setTimeout(() => void load(), 2000);
  }

  async function load() {
    if (loading || working) return;
    const current = revision;
    loading = true;
    refresh.disabled = true;
    status.hidden = Boolean(snapshot);
    status.textContent = ui("检查中…");
    try {
      const result = await request("/api/subagent-backends");
      if (current === revision) apply(result);
    } catch {
      if (current !== revision) return;
      status.hidden = false;
      status.textContent = ui("无法读取子智能体状态");
    } finally {
      loading = false;
      refresh.disabled = Boolean(working);
      paintGuide();
    }
  }

  async function change(action, profileId) {
    if (working) return;
    const id = guideId;
    working = { id, action };
    revision++;
    setError();
    paintGuide();
    refresh.disabled = true;
    try {
      if (window.bookmanDesktop?.configureSubagent && action !== "install") {
        resumeAfterReload(id);
        await window.bookmanDesktop.configureSubagent({ id, action, profileId });
      } else {
        if (action === "disable") choice = "";
        apply(
          await request(`/api/subagent-backends/${id}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action, profileId })
          })
        );
      }
    } catch (failure) {
      document.cookie = `${resumeCookie}=; Path=/; SameSite=Strict; Max-Age=0`;
      if (guideId === id)
        setError(
          ui(
            failure.message?.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") ||
              "子智能体配置失败，请重试。"
          )
        );
    } finally {
      working = undefined;
      refresh.disabled = Boolean(loading);
      paintGuide();
    }
  }

  refresh.addEventListener("click", () => void load());
  panel.querySelector("[data-close]").addEventListener("click", closeGuide);
  primary.addEventListener("click", () => advance?.());
  secondary.addEventListener("click", () => auxiliary?.());
  disable.addEventListener("click", () => void change("disable"));
  selector.addEventListener("change", () => {
    choice = selector.value;
    setError();
    paintGuide();
  });
  let visible = !document.body.classList.contains("output-collapsed");
  const visibility = new MutationObserver(() => {
    const next = !document.body.classList.contains("output-collapsed");
    if (next && !visible) void load();
    visible = next;
  });
  visibility.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  window.addEventListener(
    "pagehide",
    () => {
      clearTimeout(poll);
      visibility.disconnect();
    },
    { once: true }
  );
  const resume = (document.cookie ?? "")
    .split(";")
    .map((item) => item.trim())
    .find((entry) => entry.startsWith(`${resumeCookie}=`))
    ?.slice(resumeCookie.length + 1);
  const [resuming, initialChoice] = resume?.split(":", 2) ?? [];
  if (Object.hasOwn(agentTitles, resuming)) {
    document.cookie = `${resumeCookie}=; Path=/; SameSite=Strict; Max-Age=0`;
    showTeam();
    let restored;
    try {
      restored = initialChoice ? decodeURIComponent(initialChoice) : undefined;
    } catch {
      /* Ignore old values. */
    }
    void load().then(() => {
      if (!guideId && snapshot) openGuide(resuming, restored);
    });
  } else if (visible) void load();
  return { refresh: load };
}
