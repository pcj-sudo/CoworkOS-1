import { ui } from "../ui/language.js";

const emptyDraft = () => ({ fork: false, context: false, sourceTaskIds: [], description: "", open: false });
const identityKey = ({ projectId = null, taskId = null, draftKey = null } = {}) =>
  JSON.stringify([projectId, draftKey ?? taskId]);

/** Advanced creation options belong to the originating project and composer draft, never navigation. */
export function createTaskCreationOptions({ storage, onChange = () => {} } = {}) {
  const drafts = new Map();
  const busy = new Set();
  let source = {},
    sourceSignature,
    root;
  const key = () => identityKey(source);
  function draft(id = key()) {
    if (!drafts.has(id)) {
      let saved;
      try {
        saved = JSON.parse(storage?.getItem(`cowork.taskCreation:${id}`) || "null");
      } catch {
        /* Storage is optional. */
      }
      drafts.set(id, {
        fork: saved?.fork === true,
        context: saved?.context === true,
        description: typeof saved?.description === "string" ? saved.description : "",
        open: saved?.open === true,
        sourceTaskIds: Array.isArray(saved?.sourceTaskIds)
          ? saved.sourceTaskIds.filter((v) => typeof v === "string")
          : []
      });
    }
    return drafts.get(id);
  }
  function save() {
    try {
      storage?.setItem(`cowork.taskCreation:${key()}`, JSON.stringify(draft()));
    } catch {
      /* Keep the in-memory draft. */
    }
    onChange();
  }
  function mount(container) {
    if (root) root.remove();
    root = document.createElement("details");
    root.className = "task-creation-options";
    const summary = document.createElement("summary");
    summary.textContent = ui("高级选项");
    root.append(summary);
    const fieldset = document.createElement("fieldset");
    fieldset.className = "task-creation-fields";
    root.append(fieldset);
    summary.addEventListener("click", (event) => {
      event.preventDefault();
      draft().open = !draft().open;
      save();
      render();
    });
    container.append(root);
    render();
    return root;
  }
  function checkbox(container, name, text, checked, change) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.name = name;
    input.checked = checked;
    input.addEventListener("change", () => {
      change(input.checked);
      save();
      render();
    });
    label.append(input, document.createTextNode(text));
    container.append(label);
    return input;
  }
  function render() {
    if (!root) return;
    const focusName = root.contains(document.activeElement) ? document.activeElement.name : null;
    const value = draft();
    root.hidden = source.visible === false;
    root.open = value.open;
    root.setAttribute("aria-busy", String(busy.has(key())));
    const fields = root.querySelector("fieldset");
    fields.replaceChildren();
    fields.disabled = busy.has(key());
    const fork = checkbox(fields, "workspaceFork", ui("Fork 工作区"), value.fork, (v) => {
      value.fork = v;
    });
    fork.disabled = !source.parentTaskId;
    checkbox(fields, "integrateContext", ui("集成已有上下文"), value.context, (v) => {
      value.context = v;
    });
    if (!value.context) {
      for (const input of fields.querySelectorAll("input")) if (input.name === focusName) input.focus();
      return;
    }
    const list = document.createElement("div");
    list.className = "task-context-sources";
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", ui("来源会话"));
    fields.append(list);
    for (const task of source.tasks || []) {
      if (task.projectId !== source.projectId) continue;
      checkbox(
        list,
        `source:${task.taskId}`,
        task.title || task.goal || task.taskId,
        value.sourceTaskIds.includes(task.taskId),
        (selected) => {
          value.sourceTaskIds = selected
            ? [...new Set([...value.sourceTaskIds, task.taskId])]
            : value.sourceTaskIds.filter((id) => id !== task.taskId);
        }
      );
    }
    const label = document.createElement("label");
    label.textContent = ui("补充描述");
    const description = document.createElement("textarea");
    description.name = "contextDescription";
    description.rows = 2;
    description.maxLength = 4000;
    description.value = value.description;
    description.addEventListener("input", () => {
      value.description = description.value;
      save();
    });
    label.append(description);
    fields.append(label);
    for (const input of fields.querySelectorAll("input, textarea"))
      if (input.name === focusName) input.focus();
  }
  function getOptions() {
    const value = draft();
    if (!value.fork && !value.context) return undefined;
    const advanced = {};
    if (value.fork) {
      if (!source.parentTaskId) throw new Error(ui("请选择要 Fork 的会话"));
      advanced.parentTaskId = source.parentTaskId;
      advanced.workspaceFork = true;
    }
    if (value.context) {
      const available = new Set(
        (source.tasks || []).filter((task) => task.projectId === source.projectId).map((task) => task.taskId)
      );
      if (!value.sourceTaskIds.length || value.sourceTaskIds.some((id) => !available.has(id)))
        throw new Error(ui("请选择当前项目内的来源会话"));
      advanced.context = {
        sourceTaskIds: [...value.sourceTaskIds],
        ...(value.description.trim() ? { description: value.description.trim() } : {})
      };
    }
    return advanced;
  }
  return {
    mount,
    updateSources(next) {
      const signature = JSON.stringify([
        identityKey(next),
        next.parentTaskId,
        next.visible,
        (next.tasks || [])
          .filter((task) => task.projectId === next.projectId)
          .map((task) => [task.taskId, task.title, task.goal])
      ]);
      source = { ...next };
      // Catalog polling must not replace the description field under the user's cursor.
      if (signature !== sourceSignature) {
        sourceSignature = signature;
        render();
      }
    },
    captureIdentity: key,
    getOptions,
    reset(id = key()) {
      drafts.set(id, emptyDraft());
      try {
        storage?.removeItem(`cowork.taskCreation:${id}`);
      } catch {
        /* Storage is optional. */
      }
      if (id === key()) render();
    },
    setBusy(value, id = key()) {
      if (value) busy.add(id);
      else busy.delete(id);
      if (id === key()) render();
    },
    destroy() {
      root?.remove();
      root = undefined;
    }
  };
}

/** Do not launch the main run while context preparation is unfinished or failed. */
export function assertTaskCreationReady(task, advanced) {
  if (!advanced) return;
  const preparation = task.contextPreparation;
  if (preparation?.status !== "ready" || (advanced.workspaceFork && !task.executionWorkspaceRoot))
    throw new Error(preparation?.error || ui("上下文尚未准备完成，请稍后重试"));
  if (task.status === "failed") throw new Error(ui("任务创建失败，草稿已保留"));
}
