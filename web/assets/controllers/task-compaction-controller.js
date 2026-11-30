import { ui } from "../ui/language.js";
import { createModal } from "../ui/modal.js";

/** Explicit, lossy copy preparation; never starts or retries the original Main. */
export function createTaskCompactionController({ api, getSelectedTaskId, onCreated, showToast = () => {} }) {
  const operations = new Map();
  let panel,
    modal,
    active,
    disposed = false;
  function ensurePanel() {
    if (panel) return;
    panel = document.createElement("div");
    panel.className = "modal-backdrop app-dialog-backdrop";
    panel.hidden = true;
    panel.innerHTML = ui`<section class="modal-card app-dialog" role="dialog" aria-modal="true" aria-labelledby="task-compaction-heading"><header><h2 id="task-compaction-heading">创建压缩副本</h2></header><p>压缩可能遗漏细节。原会话和完整档案保留，不会被覆盖。工作文件夹仍与原会话共享。</p><p>会调用当前模型，产生额外费用。完成后在新会话继续，不执行原任务。</p><p data-compaction-status role="status" hidden></p><footer><button type="button" class="app-button is-secondary" data-compaction-cancel>取消</button><button type="button" class="app-button" data-compaction-confirm>确认创建压缩副本</button></footer></section>`;
    document.body.appendChild(panel);
    modal = createModal(panel, panel.querySelector("[data-compaction-cancel]"));
    panel.querySelector("[data-compaction-confirm]").addEventListener("click", () => void confirm());
  }
  function paint() {
    if (!panel || !active) return;
    const confirm = panel.querySelector("[data-compaction-confirm]");
    confirm.disabled = active.busy;
    confirm.textContent = active.busy
      ? ui("正在创建…")
      : active.error
        ? ui("重试创建压缩副本")
        : ui("确认创建压缩副本");
    panel.querySelector("[data-compaction-cancel]").textContent = active.busy ? ui("关闭") : ui("取消");
    const status = panel.querySelector("[data-compaction-status]");
    status.hidden = !active.busy && !active.error;
    status.textContent = active.error || (active.busy ? ui("正在创建压缩副本…") : "");
    status.setAttribute("role", active.error ? "alert" : "status");
  }
  async function confirm() {
    const operation = active;
    if (!operation || operation.busy || disposed || panel.hidden) return;
    // Confirmations belong to the source visible when opened, never a later selection.
    if (getSelectedTaskId() !== operation.sourceId) {
      sync();
      return;
    }
    operation.busy = true;
    operation.error = "";
    paint();
    const visible = () =>
      !disposed && active === operation && !panel.hidden && getSelectedTaskId() === operation.sourceId;
    try {
      const task = await api(`/api/tasks/${encodeURIComponent(operation.sourceId)}/compact-copy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ taskId: operation.taskId, requestId: operation.requestId, confirmLossy: true })
      });
      if (task?.taskId !== operation.taskId || task?.contextPreparation?.status !== "ready")
        throw new Error("not-ready");
      operations.delete(operation.sourceId);
      operation.busy = false;
      if (visible()) {
        modal.close();
        try {
          await onCreated?.(task, operation.sourceId);
        } catch {
          // Preparation succeeded; a navigation/list refresh failure must not retry paid work.
          if (!disposed) showToast(ui("压缩副本已创建，请从会话列表打开。"));
        }
      } else if (!disposed) showToast(ui("压缩副本已创建"));
    } catch {
      operation.busy = false;
      operation.error = ui("压缩副本尚未准备完成，请重试。原会话保持不变。");
      if (visible()) paint();
    }
  }
  function open(taskId = getSelectedTaskId()) {
    if (!taskId || disposed || getSelectedTaskId() !== taskId) return;
    ensurePanel();
    if (!operations.has(taskId))
      operations.set(taskId, {
        sourceId: taskId,
        taskId: `task-${crypto.randomUUID()}`,
        requestId: crypto.randomUUID(),
        busy: false,
        error: ""
      });
    active = operations.get(taskId);
    paint();
    modal.open();
  }
  function sync(taskId = getSelectedTaskId()) {
    if (active && active.sourceId !== taskId) {
      modal?.close({ restoreFocus: false });
      active = undefined;
    }
  }
  return {
    open,
    sync,
    destroy() {
      disposed = true;
      modal?.close({ restoreFocus: false });
      panel?.remove();
      operations.clear();
      active = undefined;
    }
  };
}
