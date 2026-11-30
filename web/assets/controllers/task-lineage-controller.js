import { ui } from "../ui/language.js";
import { createModal } from "../ui/modal.js";
import { escapeHtml as esc } from "../workbench/html.js";

/** Read-only title lineage. Each request belongs to one task and one open panel. */
export function createTaskLineageController({ api, getSelectedTaskId }) {
  let panel,
    modal,
    entry,
    epoch = 0,
    taskId = null,
    disposed = false;
  function ensurePanel() {
    if (panel) return;
    panel = document.createElement("div");
    panel.className = "modal-backdrop app-dialog-backdrop task-lineage-backdrop";
    panel.hidden = true;
    panel.innerHTML = ui`<section class="modal-card app-dialog task-lineage-dialog" role="dialog" aria-modal="true" aria-labelledby="task-lineage-heading"><header><h2 id="task-lineage-heading">标题脉络</h2><button type="button" class="app-button is-secondary" data-lineage-close aria-label="关闭标题脉络">关闭</button></header><div data-lineage-content aria-live="polite"></div></section>`;
    document.body.appendChild(panel);
    modal = createModal(panel, panel.querySelector("[data-lineage-close]"), {
      onClose: () => {
        epoch++;
      }
    });
  }
  const date = (value) => {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? String(value || "") : parsed.toLocaleString();
  };
  function markup(data) {
    const events = [];
    for (const branch of data.branches || []) {
      for (const item of branch.entries || [])
        events.push({ ...item, taskId: branch.taskId, at: item.effectiveAt });
      if (branch.fork) events.push({ fork: branch.fork, taskId: branch.taskId, at: branch.fork.createdAt });
    }
    events.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
    return (
      (data.incomplete ? ui`<p role="status">部分历史不可用</p>` : "") +
      (events.length
        ? `<ol class="task-lineage-timeline">${events
            .map((item) =>
              item.fork
                ? ui`<li class="task-lineage-fork" data-lineage-task="${esc(item.taskId)}"><time datetime="${esc(item.at || "")}">${esc(date(item.at))}</time><strong>工作区分支</strong><span>${esc(item.fork.parentTaskId)} → ${esc(item.taskId)}</span><span>${esc(item.fork.atEntryId || "")}</span></li>`
                : `<li data-lineage-task="${esc(item.taskId)}" data-lineage-entry="${esc(item.id)}"><time datetime="${esc(item.at || "")}">${esc(date(item.at))}</time><strong>${esc(item.title)}</strong><span>${esc(item.taskId)}</span></li>`
            )
            .join("")}</ol>`
        : ui`<p role="status">暂无标题历史</p>`)
    );
  }
  async function open(id = getSelectedTaskId()) {
    if (!id || disposed) return;
    ensurePanel();
    taskId = id;
    const requestEpoch = ++epoch;
    const content = panel.querySelector("[data-lineage-content]");
    content.innerHTML = ui`<p role="status">正在加载…</p>`;
    modal.open();
    const current = () =>
      !disposed && requestEpoch === epoch && !panel.hidden && taskId === id && getSelectedTaskId() === id;
    try {
      const data = await api(`/api/tasks/${encodeURIComponent(id)}/title-history`);
      if (current()) content.innerHTML = markup(data);
    } catch (error) {
      if (current()) {
        content.innerHTML = ui`<p role="alert">无法加载标题历史：${esc(error.message || "请稍后重试")}</p><button type="button" class="app-button is-secondary" data-lineage-retry>重试</button>`;
        content.querySelector("[data-lineage-retry]")?.addEventListener("click", () => void open(id));
      }
    }
  }
  function sync(id = getSelectedTaskId()) {
    if (entry) entry.hidden = !id;
    if (taskId && taskId !== id) {
      epoch++;
      modal?.close({ restoreFocus: false });
      taskId = null;
    }
  }
  return {
    open,
    sync,
    mount(titleElement) {
      entry?.remove();
      entry = document.createElement("button");
      entry.type = "button";
      entry.className = "task-lineage-entry";
      entry.setAttribute("aria-label", ui("标题脉络"));
      entry.title = ui("标题脉络");
      entry.textContent = "↶";
      titleElement.insertAdjacentElement("afterend", entry);
      entry.addEventListener("click", () => void open());
      sync();
    },
    destroy() {
      disposed = true;
      epoch++;
      modal?.close({ restoreFocus: false });
      panel?.remove();
      entry?.remove();
    }
  };
}
