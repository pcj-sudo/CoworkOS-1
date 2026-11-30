import { ui } from "../ui/language.js";

/** One local clock for all visible running rows; never fetches or opens a conversation. */
export function createTaskEstimateController({ now = Date.now, intervalMs = 1000 } = {}) {
  let rows = [],
    timer,
    disposed = false;
  function stop() {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }
  function tick() {
    let needsClock = false;
    for (const { node, task } of rows) {
      const running = task?.status === "running" && Boolean(task.activeRunId);
      let text = "",
        description = "";
      if (running) {
        const estimate = task.runEstimate;
        const current = estimate?.runId === task.activeRunId && !estimate.outcome && estimate.endedAt == null;
        if (task.runEstimateError || (current && estimate.state === "unavailable")) {
          text = ui("暂不可用");
          description = ui("本轮预计剩余时间暂不可用");
        } else if (!current || estimate.state === "estimating" || estimate.state === "superseded") {
          text = ui("估算中");
          description = ui("正在估算本轮剩余时间");
        } else if (
          estimate.state === "ready" &&
          Number.isFinite(estimate.startedAt) &&
          Number.isFinite(estimate.correctedSeconds) &&
          estimate.correctedSeconds > 0
        ) {
          needsClock = true;
          const remaining = estimate.correctedSeconds - Math.max(0, now() - estimate.startedAt) / 1000;
          const original = Math.ceil(estimate.correctedSeconds / 60);
          if (remaining >= 0) {
            const minutes = Math.ceil(remaining / 60);
            text = ui`约剩 ${minutes} 分钟`;
            description = ui`本轮预计剩余 ${minutes} 分钟`;
          } else {
            const overdue = -remaining < 60 ? "<1" : Math.floor(-remaining / 60);
            text = ui`超${overdue}分 / 估${original}分`;
            const explained = overdue === "<1" ? ui("不足 1") : overdue;
            description = ui`本轮已超出预计时间 ${explained} 分钟，原预计 ${original} 分钟；任务尚未完成`;
          }
        } else {
          text = ui("暂不可用");
          description = ui("本轮预计剩余时间暂不可用");
        }
      }
      node.hidden = !text;
      if (node.textContent !== text) node.textContent = text;
      if (node.title !== description) node.title = description;
      node.setAttribute("aria-label", description);
      node.setAttribute("aria-live", "off");
    }
    if (!needsClock) stop();
    return needsClock;
  }
  const focus = () => {
    if (!disposed) tick();
  };
  globalThis.window?.addEventListener("focus", focus);
  return {
    sync(container, tasks) {
      if (disposed) return;
      const byId = new Map(tasks.map((task) => [task.taskId, task]));
      rows = [...container.querySelectorAll("[data-task-estimate]")].map((node) => ({
        node,
        task: byId.get(node.dataset.taskEstimate)
      }));
      stop();
      if (tick()) {
        timer = setInterval(tick, intervalMs);
        timer?.unref?.();
      }
    },
    tick,
    destroy() {
      disposed = true;
      stop();
      globalThis.window?.removeEventListener("focus", focus);
      rows = [];
    }
  };
}
