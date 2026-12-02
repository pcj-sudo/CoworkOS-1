import { ui } from "../ui/language.js";
import { createModal } from "../ui/modal.js";
import { escapeHtml as esc } from "../workbench/html.js";

/** Discover local sessions, import selected history, and inspect canonical reports. */
export function createSessionImportController({
  api,
  getContext,
  refresh,
  openTask,
  trigger,
  onImportStart = () => {}
}) {
  let panel,
    dialog,
    rows = [],
    busy = false,
    discovering = false,
    discoveryVersion = 0,
    cancelled = false,
    activeImport;
  const post = (path, body = {}) =>
    api(`/api/session-import/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  const find = (selector) => panel.querySelector(selector);
  const value = (selector) => find(selector).value;
  const statusText = (status) =>
    ({
      waiting: ui("待选择"),
      "choose-version": ui("请选择版本"),
      unknown: ui("待导入"),
      previewing: ui("正在预览"),
      ready: ui("可导入"),
      preparing: ui("正在准备"),
      committing: ui("正在保存"),
      committed: ui("已导入"),
      failed: ui("失败"),
      missing: ui("可重新导入"),
      cancelled: ui("已取消"),
      blocked: ui("暂不支持此存储格式")
    })[status] || status;
  function sourceReason(reason) {
    const labels = {
      "Unrecognized Codex history mode": ui("此会话使用尚未识别的历史格式"),
      "Paginated history requires full lineage and context validation":
        ui("导入时会检查分页历史及关联片段是否完整"),
      "Ordinal-bearing history requires full lineage and context validation":
        ui("导入时会校验历史记录顺序与完整性"),
      "Legacy JSONL header detected; full preview validation required": ui("导入时会检查完整历史是否可用"),
      "Shared or paginated history requires the verified S2 resolver":
        ui("此会话使用共享或分页历史，暂不支持导入"),
      "Ordinal-bearing history requires the verified S2 resolver": ui("此会话使用新版历史存储，暂不支持导入"),
      "Unrecognized or incomplete Codex session header; preview required":
        ui("导入时会检查此会话的格式与完整性"),
      "Session metadata could not be read; refresh discovery": ui("无法读取会话信息，请刷新重试")
    };
    return labels[reason] || reason || "";
  }
  function blockerText(entry) {
    if (typeof entry === "string") return entry;
    const labels = {
      rollback: ui("此会话包含历史回退，暂不支持导入"),
      "legacy-compaction": ui("此会话经过旧版压缩，缺少可还原的完整历史"),
      "paginated-history": ui("此会话使用分页历史，暂不支持导入"),
      "inherited-history": ui("此会话依赖其他会话历史，暂不支持导入"),
      "unverified-self-contained": ui("无法确认此会话历史是否完整"),
      "missing-session-meta": ui("缺少会话身份信息"),
      "invalid-session-meta": ui("会话信息格式不完整"),
      "ambiguous-session-meta": ui("会话身份信息存在冲突"),
      "no-model-history": ui("未找到可导入的对话历史"),
      "compaction-sidecar": ui("此会话的压缩历史包含尚不支持的信息"),
      "unknown-required-event": ui("此会话包含尚不支持的历史事件"),
      "unknown-required-record": ui("此会话包含尚不支持的历史记录"),
      "unknown-model-item": ui("此会话包含尚不支持的消息类型"),
      "unknown-envelope-metadata": ui("此会话包含尚不支持的历史信息")
    };
    return labels[entry.code] || entry.message || entry.detail || entry.code || ui("会话格式校验未通过");
  }
  let destinationInitialized = false;
  const collapsedProjects = new Set();
  const projectKey = (row) => (row.sourceProject === null ? "" : (row.sourceProject?.id ?? row.cwd ?? ""));
  const projectPath = (row) =>
    row.sourceProject === null ? "" : row.sourceProject?.rootPath || row.cwd || "";
  const projectName = (row) =>
    row.sourceProject?.name ||
    (row.sourceProject === null ? "" : row.cwd?.split(/[\\/]/).filter(Boolean).at(-1)) ||
    ui("未关联项目");
  function visibleRows() {
    const query = value("[data-import-search]").trim().toLocaleLowerCase();
    return rows.filter(
      (row) =>
        !query ||
        [row.title, row.cwd, row.threadId, projectName(row), projectPath(row)].some((text) =>
          text?.toLocaleLowerCase().includes(query)
        )
    );
  }
  function paint() {
    const list = find("[data-import-list]");
    const scrollTop = list.scrollTop;
    list.replaceChildren();
    const visible = visibleRows();
    find("[data-import-empty]").hidden = discovering || visible.length > 0;
    find("[data-import-empty]").textContent = rows.length
      ? ui("没有匹配的会话")
      : ui("未发现 Codex 会话。请确认本机已保存 Codex 历史，然后刷新。");
    const groups = new Map();
    for (const row of visible) {
      const key = projectKey(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const orderedGroups = [...groups].sort(
      (a, b) => (a[1][0].sourceProject?.order ?? Infinity) - (b[1][0].sourceProject?.order ?? Infinity)
    );
    for (const [key, members] of orderedGroups) {
      const name = projectName(members[0]);
      const path = projectPath(members[0]);
      const group = document.createElement("li");
      group.className = "session-import-project";
      group.innerHTML = `<div class="session-import-project-heading"><input type="checkbox" data-import-group-check aria-label="${esc(`${ui("选择项目")} ${name}`)}"><button type="button" data-import-group-toggle aria-expanded="${!collapsedProjects.has(key)}"><span class="session-import-project-name" title="${esc(path)}">${esc(name)}</span><span class="session-import-project-count">${members.length} ${ui("个会话")}</span><span class="session-import-project-chevron" aria-hidden="true">⌄</span>${path ? `<span class="session-import-project-path">${esc(path)}</span>` : ""}</button></div><ul class="session-import-project-sessions"></ul>`;
      const children = group.querySelector("ul");
      children.hidden = collapsedProjects.has(key);
      group.querySelector("[data-import-group-toggle]").addEventListener("click", (event) => {
        event.preventDefault();
        if (collapsedProjects.has(key)) collapsedProjects.delete(key);
        else collapsedProjects.add(key);
        children.hidden = collapsedProjects.has(key);
        group
          .querySelector("[data-import-group-toggle]")
          .setAttribute("aria-expanded", String(!children.hidden));
      });
      const check = group.querySelector("[data-import-group-check]");
      const eligible = members.filter(selectable);
      check.addEventListener("change", () => {
        if (busy || discovering) return;
        for (const row of eligible) row.selected = check.checked;
        for (const input of children.querySelectorAll("[data-import-session-check]:not(:disabled)"))
          input.checked = check.checked;
        buttons();
      });
      group.updateSelection = () => {
        check.disabled = busy || discovering || !eligible.length;
        check.checked = eligible.length > 0 && eligible.every((row) => row.selected);
        check.indeterminate = eligible.some((row) => row.selected) && !check.checked;
        check.setAttribute("aria-checked", check.indeterminate ? "mixed" : String(check.checked));
      };
      list.append(group);
      for (const row of members) {
        const item = document.createElement("li");
        item.className = "session-import-row";
        item.innerHTML = `<label class="session-import-selection"><input data-import-session-check type="checkbox" ${row.selected ? "checked" : ""} ${busy || discovering || !selectable(row) ? "disabled" : ""}><span class="session-import-name">${esc(row.title || row.threadId || ui("未命名会话"))}</span></label><span class="session-import-state">${esc(statusText(row.status))}</span><div class="session-import-summary"></div><div class="session-import-row-actions"></div>`;
        item.querySelector("input").addEventListener("change", (event) => {
          row.selected = event.target.checked;
          buttons();
        });
        const summary = item.querySelector(".session-import-summary");
        summary.textContent =
          row.error ||
          (row.preview
            ? `${row.preview.recordCount ?? 0} ${ui("条记录")} · ${row.preview.bytes} ${ui("字节")}${row.preview.blockers?.length ? ` · ${row.preview.blockers.map(blockerText).join("；")}` : ""}`
            : [
                formatDate(row.updatedAt || row.createdAt),
                row.archived ? ui("已归档") : "",
                row.status === "blocked" || row.status === "unknown" ? row.reason : ""
              ]
                .filter(Boolean)
                .join(" · "));
        summary.title = row.preview?.blockers?.length
          ? row.preview.blockers
              .map((entry) =>
                typeof entry === "string"
                  ? entry
                  : [blockerText(entry), entry.detail || entry.message].filter(Boolean).join(" · ")
              )
              .join("\n")
          : row.reason || row.cwd || "";
        const actions = item.querySelector(".session-import-row-actions");
        if (row.versions?.length > 1 || row.status === "choose-version") {
          const history = document.createElement("details");
          history.className = "session-import-versions";
          history.open = Boolean(row.versionsOpen);
          history.innerHTML = `<summary>${esc(ui("历史版本"))} (${row.versions.length})</summary><select data-import-version aria-label="${esc(`${ui("选择版本")} · ${row.title || row.threadId || ui("未命名会话")}`)}"><option value="" disabled>${esc(ui("请选择版本"))}</option>${row.versions.map((version, index) => `<option value="${esc(version.sourceId)}">${esc([version.sourceId === row.currentSourceId ? ui("当前版本") : `${ui("历史版本")} ${index + 1}`, formatDate(version.updatedAt || version.createdAt), version.archived ? ui("已归档") : "", version.status === "unsupported-required-format" ? ui("暂不支持此存储格式") : ""].filter(Boolean).join(" · "))}</option>`).join("")}</select>`;
          history.addEventListener("toggle", () => {
            row.versionsOpen = history.open;
          });
          const versions = history.querySelector("select");
          versions.value = row.chosenSourceId || "";
          versions.disabled = busy || discovering || row.status === "committed";
          versions.addEventListener("change", () => {
            if (busy || discovering || row.status === "committed") return;
            const version = row.versions.find((candidate) => candidate.sourceId === versions.value);
            if (!version) return;
            applyVersion(row, version);
            row.explicitVersion = version.sourceId !== row.currentSourceId;
            row.selected = selectable(row);
            row.versionsOpen = true;
            row.preview = row.error = row.importId = row.taskId = undefined;
            paint();
          });
          actions.append(history);
        }
        if (row.importId) {
          const report = document.createElement("button");
          report.type = "button";
          report.textContent = ui("质量报告");
          report.addEventListener("click", () => void inspect(row));
          actions.append(report);
        }
        if (row.status === "committed" && row.taskId) {
          const open = document.createElement("button");
          open.type = "button";
          open.textContent = ui("打开并续接");
          open.title = ui("打开任务后，发送新消息才会运行模型");
          open.addEventListener("click", async () => {
            const version = discoveryVersion;
            const taskId = row.taskId,
              sourceId = row.chosenSourceId,
              importId = row.importId;
            const current = () =>
              !panel.hidden &&
              !discovering &&
              version === discoveryVersion &&
              rows.includes(row) &&
              row.status === "committed" &&
              row.taskId === taskId &&
              row.chosenSourceId === sourceId &&
              row.importId === importId;
            if (!current()) return;
            open.disabled = true;
            try {
              await refresh();
              if (!current()) return;
              await openTask(taskId);
              if (current()) dialog.close();
            } catch (error) {
              if (current()) find("[data-import-status]").textContent = error.message;
            } finally {
              open.disabled = false;
            }
          });
          actions.append(open);
        }
        children.append(item);
      }
    }
    list.scrollTop = scrollTop;
    buttons();
  }
  function formatDate(value) {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
  }
  const selectable = (row) =>
    Boolean(row.chosenSourceId) && row.status !== "blocked" && row.status !== "committed";
  const identity = (row) => row.logicalId || row.sourceId;
  function applyVersion(row, version) {
    row.chosenSourceId = version.sourceId;
    row.updatedAt = version.updatedAt;
    row.createdAt = version.createdAt;
    row.archived = version.archived;
    row.reason = sourceReason(version.reason);
    row.status =
      version.status === "unsupported-required-format"
        ? "blocked"
        : version.status === "supported"
          ? "waiting"
          : "unknown";
  }
  function applyImportResult(row, result, fallbackError = "") {
    const error =
      result.error?.message || (typeof result.error === "string" ? result.error : "") || fallbackError;
    const missing = result.state === "missing" || error === "Committed imported Task is missing";
    // A durable journal alone is not proof that the imported Task still exists.
    const committed = result.state === "committed" && result.taskId && !result.error && !missing;
    row.status = missing ? "missing" : result.state === "committed" && !committed ? "failed" : result.state;
    row.taskId = committed ? result.taskId : undefined;
    row.error = committed ? "" : missing ? ui("之前导入的会话已删除，请刷新后重新导入") : error;
  }
  function buttons() {
    for (const control of panel.querySelectorAll("[data-import-config] input, [data-import-config] select"))
      control.disabled = busy;
    find("[data-import-refresh]").disabled = busy || discovering;
    find("[data-import-archived]").disabled = busy || discovering;
    find("[data-import-select-all]").disabled = busy || discovering || !visibleRows().some(selectable);
    for (const group of panel.querySelectorAll(".session-import-project")) group.updateSelection();
    const selected = rows.filter((row) => row.selected && selectable(row)).length;
    find("[data-import-start]").disabled =
      busy || discovering || !selected || !value("[data-import-model]").trim();
    find("[data-import-start]").textContent = selected
      ? `${ui("导入所选会话")} (${selected})`
      : ui("导入所选会话");
    find("[data-import-cancel]").hidden = !busy;
    find("[data-import-cancel]").disabled = cancelled;
  }
  async function discover() {
    if (busy || discovering) return;
    const version = ++discoveryVersion;
    discovering = true;
    find("[data-import-status]").textContent = "";
    find("[data-import-discovery]").textContent = ui("正在搜索本机 Codex 会话…");
    paint();
    try {
      const result = await api(
        `/api/session-import/discover${find("[data-import-archived]").checked ? "?includeArchived=true" : ""}`
      );
      if (version !== discoveryVersion) return;
      const previous = new Map(rows.map((row) => [identity(row), row]));
      const discovered = await Promise.all(
        (result.sessions || []).map(async (session) => {
          const old = previous.get(identity(session));
          const versions = session.versions?.length ? session.versions : [session];
          const currentSourceId =
            session.currentSourceId ||
            (!session.selectionState || session.selectionState === "single" ? session.sourceId : undefined);
          const currentUnchanged = old?.currentSourceId === currentSourceId;
          const retained =
            old?.explicitVersion &&
            currentUnchanged &&
            versions.find((version) => version.sourceId === old.chosenSourceId);
          const candidate = retained || versions.find((version) => version.sourceId === currentSourceId);
          const row = {
            ...session,
            catalogArchived: Boolean(session.archived),
            versions,
            currentSourceId,
            selected: false,
            explicitVersion: Boolean(retained),
            versionsOpen: old?.versionsOpen || false,
            status: "choose-version"
          };
          if (candidate) applyVersion(row, candidate);
          if (old?.status === "committed" && old.importId && old.chosenSourceId === row.chosenSourceId) {
            row.importId = old.importId;
            try {
              const persisted = await api(`/api/session-import/${encodeURIComponent(old.importId)}/status`);
              applyImportResult(row, persisted);
            } catch (error) {
              row.status = "failed";
              row.error = error.message;
            }
          }
          row.selected =
            Boolean(old?.selected) &&
            currentUnchanged &&
            old.chosenSourceId === row.chosenSourceId &&
            selectable(row);
          return row;
        })
      );
      if (version !== discoveryVersion) return;
      rows = discovered;
      const details = find("[data-import-roots]");
      details.textContent = (result.roots || []).map((root) => `${root.path} · ${root.status}`).join("\n");
      find("[data-import-discovery]").textContent =
        `${ui("已发现")} ${rows.length} ${ui("个会话")}${["recovery", "mixed"].includes(result.catalogMode) ? ` (${ui("恢复列表")})` : ""}${result.truncated ? ` · ${ui("已达到本次扫描上限，部分会话或标题信息可能不完整")}` : ""}`;
    } catch (error) {
      find("[data-import-discovery]").textContent = `${ui("搜索失败，请刷新重试")} · ${error.message}`;
    } finally {
      if (version === discoveryVersion) {
        discovering = false;
        paint();
      }
    }
  }
  async function start() {
    if (busy || discovering) return;
    const selected = rows.filter((row) => row.selected && selectable(row));
    const model = value("[data-import-model]").trim();
    if (!selected.length || !model) return;
    if (selected.length > 100) {
      find("[data-import-status]").textContent = ui("每批最多导入 100 个会话");
      return;
    }
    const destination = {
      model,
      ...(value("[data-import-project]") === "source"
        ? { projectAssignment: "source" }
        : { projectId: value("[data-import-project]") || undefined }),
      api: value("[data-import-api]"),
      strategy: value("[data-import-policy]")
    };
    onImportStart();
    busy = true;
    cancelled = false;
    paint();
    try {
      for (const row of selected) {
        if (cancelled) {
          row.status = "cancelled";
          continue;
        }
        row.status = "previewing";
        row.error = "";
        row.importId = row.taskId = undefined;
        paint();
        try {
          row.preview = await post("preview", {
            sourceId: row.chosenSourceId,
            consent: true,
            ...(row.explicitVersion ? { explicitVersion: true } : {})
          });
          if (row.preview.blockers?.length || row.preview.status !== "supported") {
            row.status = "blocked";
            row.selected = false;
            paint();
            continue;
          }
          if (cancelled) {
            row.status = "cancelled";
            continue;
          }
          row.status = "preparing";
          paint();
          const prepared = await post("prepare", {
            ...destination,
            sourceHandle: row.preview.sourceHandle,
            revision: row.preview.revision,
            expectedWorkspaceRoot: row.preview.workspaceRoot
          });
          row.importId = prepared.importId;
          activeImport = row.importId;
          if (cancelled) {
            const result = await post(`${encodeURIComponent(row.importId)}/cancel`);
            applyImportResult(row, result);
          } else {
            row.status = "committing";
            paint();
            const result = await post(`${encodeURIComponent(row.importId)}/commit`);
            applyImportResult(row, result);
          }
        } catch (error) {
          row.status = "failed";
          row.taskId = undefined;
          row.error = error.message;
          if (row.importId) {
            try {
              const persisted = await api(`/api/session-import/${encodeURIComponent(row.importId)}/status`);
              applyImportResult(row, persisted, error.message);
            } catch {
              /* Retain the original failure; a retry can inspect the durable journal. */
            }
          }
        } finally {
          activeImport = undefined;
        }
        paint();
      }
      find("[data-import-status]").textContent =
        `${selected.filter((row) => row.status === "committed").length} ${ui("个已导入")} · ${selected.filter((row) => ["failed", "blocked", "missing"].includes(row.status)).length} ${ui("个失败或受阻")}${cancelled ? ` · ${ui("已停止剩余会话")}` : ""}`;
      await refresh();
    } catch (error) {
      find("[data-import-status]").textContent = error.message;
    } finally {
      busy = false;
      paint();
    }
  }
  async function cancel() {
    cancelled = true;
    buttons();
    find("[data-import-status]").textContent = ui("正在取消；已完成的任务会保留");
    const importId = activeImport;
    if (importId) {
      try {
        await post(`${encodeURIComponent(importId)}/cancel`);
      } catch (error) {
        find("[data-import-status]").textContent = error.message;
      }
    }
  }
  async function inspect(row) {
    const target = find("[data-import-report]");
    target.hidden = false;
    target.textContent = ui("正在读取报告");
    // Each detail request captures its row; a late response cannot replace a newer report.
    const marker = row.importId;
    target.dataset.importId = marker;
    try {
      const report = await api(`/api/session-import/${encodeURIComponent(marker)}/report`);
      if (target.dataset.importId !== marker) return;
      target.replaceChildren();
      const title = document.createElement("h3");
      title.textContent = ui("质量报告");
      target.append(title);
      const compile = report.manifest?.compile || {};
      const summary = document.createElement("dl");
      const entries = [
        [ui("导入状态"), statusText(report.journal?.state || "")],
        [ui("历史表示"), compile.strategy || ""],
        [ui("兼容性与来源提示"), compile.notices || []],
        [ui("已归档未内联 / 附件"), compile.archivedNotInline || []],
        [ui("合成记录"), compile.synthesized || []],
        [ui("表示变换 / 恢复点"), compile.transformations || []],
        [ui("运行状态"), ui("未恢复；导入不会执行历史工具")]
      ];
      for (const [name, content] of entries) {
        const term = document.createElement("dt");
        term.textContent = name;
        const description = document.createElement("dd");
        description.textContent = Array.isArray(content)
          ? content.length
            ? `${content.length} ${ui("项；展开完整质量清单查看")}`
            : ui("无报告项")
          : content;
        summary.append(term, description);
      }
      target.append(summary);
      const raw = document.createElement("details");
      const rawTitle = document.createElement("summary");
      rawTitle.textContent = ui("完整质量清单");
      const manifest = document.createElement("pre");
      manifest.textContent = JSON.stringify(report.manifest ?? report.journal, null, 2);
      raw.append(rawTitle, manifest);
      target.append(raw);
      const history = document.createElement("details");
      const heading = document.createElement("summary");
      heading.textContent = `${ui("完整历史记录与工具详情")} (${report.recordCount ?? 0})`;
      history.append(heading);
      let offset = 0;
      let started = false;
      const more = document.createElement("button");
      more.type = "button";
      more.textContent = ui("加载更多");
      more.hidden = true;
      const loading = document.createElement("p");
      loading.hidden = true;
      history.append(loading, more);
      async function loadRecords() {
        more.disabled = true;
        loading.hidden = false;
        loading.textContent = ui("正在读取完整记录");
        try {
          const detail = await api(
            `/api/session-import/${encodeURIComponent(marker)}/detail${offset ? `?offset=${offset}` : ""}`
          );
          if (target.dataset.importId !== marker) return;
          const records = Array.isArray(detail.records) ? detail.records : [];
          loading.hidden = true;
          for (const [index, record] of records.entries()) {
            const card = document.createElement("details");
            const label = document.createElement("summary");
            const kind = record.kind || record.type || record.role || ui("记录");
            label.textContent = `${record.recordId || record.id || offset + index + 1} · ${kind}${record.raw?.name ? ` · ${record.raw.name}` : ""}${record.raw?.call_id ? ` · ${record.raw.call_id}` : ""}`;
            card.append(label);
            card.addEventListener("toggle", () => {
              const full = card.querySelector("pre");
              if (card.open && !full) {
                const body = document.createElement("pre");
                body.textContent = JSON.stringify(record, null, 2);
                card.append(body);
              } else if (!card.open) full?.remove();
            });
            history.insertBefore(card, loading);
          }
          more.hidden = !Number.isSafeInteger(detail.nextOffset) || detail.nextOffset <= offset;
          if (!more.hidden) offset = detail.nextOffset;
        } catch (error) {
          loading.textContent = error.message;
          more.hidden = false;
        } finally {
          more.disabled = false;
        }
      }
      more.addEventListener("click", loadRecords);
      history.addEventListener("toggle", () => {
        if (!history.open || started) return;
        started = true;
        void loadRecords();
      });
      target.append(history);
    } catch (error) {
      if (target.dataset.importId === marker) target.textContent = error.message;
    }
  }
  function mount() {
    panel = document.createElement("div");
    panel.className = "modal-backdrop";
    panel.hidden = true;
    panel.innerHTML = `<section class="modal-card session-import-card" role="dialog" aria-modal="true" aria-labelledby="session-import-title">
      <header class="session-import-heading"><h2 id="session-import-title">${ui("导入 Codex 会话")}</h2><button type="button" data-import-close aria-label="${ui("关闭")}">×</button></header>
      <form data-import-form><div class="session-import-browser">
        <div class="session-import-toolbar"><label class="session-import-field session-import-search"><input type="search" aria-label="${ui("搜索会话标题或项目")}" data-import-search placeholder="${ui("搜索会话标题或项目")}"></label><button type="button" data-import-refresh>${ui("刷新")}</button><button type="button" data-import-select-all>${ui("全选结果")}</button></div>
        <label class="session-import-archived"><input type="checkbox" data-import-archived> ${ui("显示已归档")}</label>
        <p role="status" aria-live="polite" class="session-import-workspace" data-import-discovery></p>
        <p class="session-import-empty" data-import-empty hidden></p>
        <ul class="session-import-list" data-import-list></ul>
        <details class="session-import-locations"><summary>${ui("搜索位置")}</summary><pre data-import-roots></pre></details>
      </div><div data-import-config>
        <div class="session-import-targets"><label class="session-import-field">${ui("导入到")}<select data-import-project></select></label><label class="session-import-field">${ui("续接模型")}<input data-import-model list="session-import-models" required><datalist id="session-import-models"></datalist></label></div>
        <p class="session-import-workspace" data-import-workspace></p>
        <details class="session-import-quality"><summary>${ui("兼容性选项")}</summary><div class="session-import-targets"><label class="session-import-field">${ui("目标协议")}<select data-import-api><option value="openai-responses">OpenAI Responses</option><option value="openai-completions">OpenAI Completions</option></select></label><label class="session-import-field">${ui("工具历史")}<select data-import-policy><option value="auto">${ui("自动 N/T（未验证原生保真时使用 T）")}</option><option value="T">${ui("T：完整结构化转录")}</option></select></label></div></details>
      </div><p class="session-import-notice">${ui("点击导入即同意读取所选会话，并将完整来源档案保存在当前工作区。导入不会运行工具或模型；发送新消息续接时，历史内容将发送给所选模型服务。")}</p>
      <div class="session-import-actions"><button type="button" class="modal-primary" data-import-start disabled>${ui("导入所选会话")}</button><button type="button" data-import-cancel hidden>${ui("取消剩余")}</button></div></form>
      <p role="status" aria-live="polite" data-import-status></p><section class="session-import-report" data-import-report hidden></section>
    </section>`;
    document.body.append(panel);
    dialog = createModal(panel, find("[data-import-close]"));
    find("[data-import-form]").addEventListener("submit", (event) => event.preventDefault());
    find("[data-import-start]").addEventListener("click", () => void start());
    find("[data-import-refresh]").addEventListener("click", () => void discover());
    find("[data-import-search]").addEventListener("input", paint);
    find("[data-import-archived]").addEventListener("change", () => {
      if (busy || discovering) return;
      // Drop hidden logical threads immediately, including if the new request fails.
      // A historical version's archive bit does not change its logical thread's visibility.
      if (!find("[data-import-archived]").checked) rows = rows.filter((row) => !row.catalogArchived);
      void discover();
    });
    find("[data-import-select-all]").addEventListener("click", () => {
      const visible = visibleRows().filter(selectable);
      const select = visible.some((row) => !row.selected);
      for (const row of visible) row.selected = select;
      paint();
    });
    find("[data-import-cancel]").addEventListener("click", () => void cancel());
    find("[data-import-config]").addEventListener("input", buttons);
  }
  function open() {
    if (!panel) mount();
    if (!busy) {
      const context = getContext();
      const select = find("[data-import-project]");
      const previous = select.value;
      select.innerHTML = `<option value="source">${ui("保留来源项目")}</option><option value="">${ui("当前工作区")}</option>${(context.projects || []).map((project) => `<option value="${esc(project.projectId)}">${esc(project.projectName)}</option>`).join("")}`;
      select.value = destinationInitialized ? previous : "source";
      destinationInitialized = true;
      if (!value("[data-import-model]")) find("[data-import-model]").value = context.model || "";
      find("#session-import-models").innerHTML = (context.models || [])
        .map((model) => `<option value="${esc(typeof model === "string" ? model : model.id)}"></option>`)
        .join("");
      find("[data-import-workspace]").textContent = ui("保存到当前工作区");
      find("[data-import-workspace]").title = context.workspaceRoot || "";
      buttons();
    }
    dialog.open();
    if (!busy) void discover();
  }
  trigger?.addEventListener("click", open);
  return { open };
}
