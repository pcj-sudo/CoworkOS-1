import {
  createTaskCreationOptions,
  assertTaskCreationReady
} from "./assets/controllers/task-creation-options.js";
import { createTaskLineageController } from "./assets/controllers/task-lineage-controller.js";
import { createTaskCompactionController } from "./assets/controllers/task-compaction-controller.js";
import { createSessionImportController } from "./assets/controllers/session-import-controller.js";
import { ui, localizeShell } from "./assets/ui/language.js";
import { installLanguageSettings } from "./assets/controllers/language-settings.js";
import { createCoalescedRead } from "./assets/controllers/coalesced-read.js";
import { createTaskViewCache, detailViewSignature } from "./assets/controllers/task-view-cache.js";
import { eventsAfterSnapshot } from "./assets/controllers/runtime-cursor.js";
import { createGoalController } from "./assets/controllers/goal-controller.js";
import { createWatchController } from "./assets/controllers/watch-controller.js";
import { createMessageEditController } from "./assets/controllers/message-edit.js";
import { createComposerClipboard } from "./assets/controllers/composer-clipboard.js";
import { createComposerSession } from "./assets/controllers/composer-session.js";
import { createComposerLayout } from "./assets/controllers/composer-layout.js";
import { createVoiceInput } from "./assets/controllers/voice-input.js";
import { createFileUpload, uploadedFileIds } from "./assets/controllers/file-upload.js";
import { installAttachmentPreview } from "./assets/controllers/attachment-preview.js";
import { composePrompt } from "./assets/attachments.js";
import { requestErrorMessage } from "./assets/request-error.js";
import { renderMessageQueue } from "./assets/message-queue.js";
import { createSidebarLayout } from "./assets/sidebar-layout.js";
import { icon } from "./assets/ui/icons.js";
import { createMenu } from "./assets/ui/menu.js";
import { createModal } from "./assets/ui/modal.js";
import { createVisiblePoll } from "./assets/ui/visible-poll.js";
import { installDesktopSettings } from "./assets/controllers/desktop-settings.js";
import { installSubagentSettings } from "./assets/controllers/subagent-settings.js";
import { installComponentSettings } from "./assets/controllers/component-settings.js";
import { installScienceSettings } from "./assets/controllers/science-settings.js";
import { installUserMemorySettings } from "./assets/controllers/user-memory-settings.js";
import { installComponentPreparation } from "./assets/controllers/component-preparation.js";
import { installDesktopUpdates } from "./assets/controllers/desktop-updates.js";
import { presentToolCall } from "./assets/tool-presentation.js";
import { assistantDisplayContent, normalizeReasoningDisplay } from "./assets/activity.js";
import { createWorkbenchController } from "./assets/controllers/workbench-controller.js";
import { createArtifactController } from "./assets/controllers/artifact-controller.js";
import { createConversationView } from "./assets/controllers/conversation-view.js";
import { createConversationLayout } from "./assets/controllers/conversation-layout.js";
import { createConnectionController } from "./assets/controllers/connection-controller.js";
import { createProjectExperienceController } from "./assets/controllers/project-experience.js";
import { createProjectController } from "./assets/controllers/project-controller.js";
import { createConversationMenu } from "./assets/controllers/conversation-menu.js";
import { createConversationOperations } from "./assets/controllers/conversation-operations.js";
import { createConversationReadState, conversationTaskId } from "./assets/conversation-actions.js";
import { renderMarkdown } from "./assets/markdown.js";
import { mergeRuntimeEvents } from "./assets/conversation.js";
import { agentName, galaxyMembers, isWorking } from "./assets/agent-room.js";
import {
  agentBackend,
  agentBackendIcon,
  agentMemberLabel,
  agentObservationSummary
} from "./assets/agent-backend.js";
import { createAgentGalaxy } from "./assets/agent-galaxy.js";
import {
  renderRunOverview,
  runElapsed,
  formatRunDuration,
  withAgentBackends
} from "./assets/run-overview.js";
import { createHumanQuestions } from "./assets/human-questions.js";
import { installComputerUse } from "./assets/controllers/computer-use.js";
import { formatArtifactSize, artifactParentPath, invalidateArtifactCache } from "./assets/artifacts.js";

localizeShell(document.body);

const trajectoryCache = new Map();
const trajectoryRequests = new Set();

const state = {
  online: true,
  modelConfigured: undefined,
  tasks: [],
  projects: [],
  collapsedProjects: new Set(),
  models: [],
  defaultModel: null,
  model: null,
  modelByTask: new Map(),
  thinkingLevel: null,
  thinkingLevelByTask: new Map(),
  selected: null,
  detail: null,
  selectedAgent: null,
  previewPath: null,
  artifactDrawerOpen: false,
  openFiles: [],
  artifactCache: new Map(),
  viewerTaskId: null,
  localMessages: [],
  submittingTaskId: null,
  composingNew: false,
  attachments: [],
  workspacePath: null,
  workspaceRoot: null,
  workspaceLabel: null,
  executionHistoryOpen: new Map()
};
const sending = new Map();
let attachmentReadVersion = 0;
let readingAttachments = false;
let fileUpload;
const creatingTasks = new Map();
const stoppingTasks = new Set();
const stopEpochs = new Map();
const promotingMessages = new Set();
let detailRequestSequence = 0;
let listRequestSequence = 0;
let latestListRead;
const catalogReads = createCoalescedRead((_key, options) => refreshState(options));
const taskViews = createTaskViewCache();
const detailReads = createCoalescedRead((navigation, options) =>
  readDetail(navigation.taskId, { ...options, navigation })
);
let renderedDetailSignature;
let renderedEmpty = false;
const navigationHistory = [];
let navigationIndex = -1;

const $ = (selector) => document.querySelector(selector);
createComposerLayout($("#composer-input"));
createSidebarLayout($(".app-layout"), $(".conversation-sidebar"), $("#sidebar-divider"), {
  sidebarToggle: $(ui('.window-nav[aria-label="切换侧栏"]')),
  outputPane: $(".agent-pane"),
  outputToggle: $("#output-pane-toggle")
});
let draftStorage;
try {
  draftStorage = window.localStorage;
} catch {
  /* storage may be disabled */
}
const creationParents = new Map();
const creationRequests = new Map();
function advancedCreationRequest(identity, signature) {
  const storageKey = `cowork.taskCreationRequest:${identity}`;
  let record = creationRequests.get(identity);
  try {
    record ||= JSON.parse(draftStorage?.getItem(storageKey) || "null");
  } catch {
    /* Optional persistence. */
  }
  if (record?.signature !== signature || typeof record?.taskId !== "string")
    record = { signature, taskId: `task-${crypto.randomUUID()}` };
  creationRequests.set(identity, record);
  try {
    draftStorage?.setItem(storageKey, JSON.stringify(record));
  } catch {
    /* Retain in memory. */
  }
  return record.taskId;
}
function readCreationParent(key) {
  try {
    return draftStorage?.getItem(`cowork.taskCreationParent:${key}`) || undefined;
  } catch {
    return undefined;
  }
}
const creationDraftGenerations = new Map();
function creationDraftKey() {
  const key = composerSession.currentKey;
  const generation = composerSession.currentDraftIdentity;
  if (!creationDraftGenerations.has(key)) creationDraftGenerations.set(key, generation);
  return creationDraftGenerations.get(key) === generation ? key : `${key}:draft:${generation}`;
}
const creationOptions = createTaskCreationOptions({ storage: draftStorage });
creationOptions.mount($("#task-creation-options"));
const taskLineage = createTaskLineageController({ api, getSelectedTaskId: () => state.selected });
taskLineage.mount($("#topbar-task"));
function syncTaskInsights() {
  taskLineage.sync();
  taskCompaction.sync();
  creationOptions.updateSources({
    projectId: state.selectedProjectId ?? null,
    taskId: state.selected,
    draftKey: creationDraftKey(),
    parentTaskId: creationParents.get(creationDraftKey()) || readCreationParent(creationDraftKey()),
    tasks: state.tasks,
    visible: !state.selected
  });
}
const conversationReadState = createConversationReadState(draftStorage);
let initialConversationTaskId = conversationTaskId(location.href);
let linkedConversationNavigation;
let lastReadSelection;

// The last model a person picked stays as the default for the next new
// conversation, so switching once is enough instead of re-picking each time.
const PREFERRED_MODEL_KEY = "atria.model.preferred";
const PREFERRED_THINKING_LEVEL_KEY = "atria.reasoning.preferred";
function readPreferredModel() {
  try {
    return (draftStorage && draftStorage.getItem(PREFERRED_MODEL_KEY)) || "";
  } catch {
    return "";
  }
}
function writePreferredModel(model) {
  try {
    if (!draftStorage) return;
    if (model) draftStorage.setItem(PREFERRED_MODEL_KEY, model);
    else draftStorage.removeItem(PREFERRED_MODEL_KEY);
  } catch {
    /* storage may be disabled */
  }
}
function readPreferredThinkingLevel() {
  try {
    const value = draftStorage?.getItem(PREFERRED_THINKING_LEVEL_KEY) || "";
    return value === "off" || ["minimal", "low", "medium", "high", "xhigh", "max"].includes(value)
      ? value
      : null;
  } catch {
    return null;
  }
}
function writePreferredThinkingLevel(level) {
  try {
    if (!draftStorage) return;
    if (level) draftStorage.setItem(PREFERRED_THINKING_LEVEL_KEY, level);
    else draftStorage.removeItem(PREFERRED_THINKING_LEVEL_KEY);
  } catch {
    /* storage may be disabled */
  }
}
const composerSession = createComposerSession({
  input: $("#composer-input"),
  storage: draftStorage,
  getAttachments: () => state.attachments,
  setAttachments: (files) => {
    fileUpload?.navigate();
    // Navigation retires a read belonging to the previous draft immediately.
    attachmentReadVersion += 1;
    readingAttachments = false;
    state.attachments = files;
    renderAttachments();
  },
  onError: showToast,
  onPersist: () => window.bookmanDesktop?.saveComposerDrafts?.()
});
const messageEdit = createMessageEditController({
  composerSession,
  input: $("#composer-input"),
  getState: () => state,
  isBusy: () =>
    Boolean(currentSubmission() || readingAttachments || workbenchController.connecting || isTaskStopping()),
  api,
  onError: showToast,
  onChange: () => {
    renderAll();
    updateSendButton();
  },
  onSubmit: () => submitMessageEdit(),
  onAccepted: async (taskId, run) => {
    if (state.selected === taskId) {
      state.localMessages = [];
      await loadDetail(taskId);
      connectEventStream(taskId);
    }
    await refresh();
  }
});
state.selected = initialConversationTaskId || composerSession.activeTask;
state.composingNew = !initialConversationTaskId && composerSession.hasNewDraft;
state.selectedProjectId = composerSession.activeProject;
window.addEventListener("pagehide", () => composerSession.save());
const humanQuestions = createHumanQuestions($("#human-questions"), {
  onError: showToast,
  submit: (taskId, requestId, answer) =>
    humanAction(taskId, `human/${encodeURIComponent(requestId)}/answer`, { answer }),
  resume: (taskId) => humanAction(taskId, "human/resume", {}),
  onVisibility: (visible) => {
    $(".composer").hidden = visible;
  }
});
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]
  );
const safeClass = (value) => String(value ?? "created").replace(/[^a-z0-9_-]/gi, "");
const statusLabel = {
  created: ui("已创建"),
  idle: ui("空闲中"),
  running: ui("工作中"),
  waiting: ui("等待中"),
  completed: ui("已完成"),
  failed: ui("失败"),
  cancelled: ui("已取消"),
  queued: ui("排队中"),
  leased: ui("工作中"),
  succeeded: ui("已完成"),
  timed_out: ui("超时"),
  recorded: ui("已记录"),
  interrupted: ui("已结束")
};
const stateText = (value) => statusLabel[value] || value || ui("未知");
const updateAgentGalaxy = createAgentGalaxy($("#agent-galaxy"), {
  onSelect: showAgentTrace,
  nameFor: agentName,
  stateFor: stateText,
  keyFor: agentKey
});

/**
 * The workbench, created only once a Task reports application state.
 *
 * A Task detail without an `applications` field means the feature is off, so
 * nothing here ever mounts and the conversation behaves exactly as before.
 */
/** The shared workspace that holds documents belonging to no conversation. */

const workbenchController = createWorkbenchController({
  state,
  $,
  showToast,
  createTask,
  beginNewConversation,
  loadDetail,
  openResourceInEditor: (...args) => artifacts.openResourceInEditor(...args),
  renderConversationList,
  renderEmpty,
  onViewChanged: paintTopbarContext,
  onShowTaskPanel: ({ focus = false } = {}) => {
    document.body.classList.remove("output-collapsed");
    renderAgentRoom();
    renderRightPanel();
    if (focus) $("#panel-heading")?.focus();
  },
  refreshProjects: () => readProjectCatalog(),
  updateSendButton,
  closeConnection: () => connection.close(),
  activateDraft: (taskId) => composerSession.activate(taskId, { projectId: state.selectedProjectId }),
  saveDraft: () => composerSession.save(),
  getNavigationContext: () => composerSession.currentToken,
  connectEventStream: (taskId) => connection.connect(taskId)
});
const computerUse = installComputerUse({
  api,
  showToast,
  getSelectedTaskId: () => state.selected,
  getTaskLabel: (taskId) =>
    conversationTitle(state.tasks.find((task) => task.taskId === taskId) || state.detail?.task)
});
const {
  api: applicationApi,
  refreshTabs,
  loadEditableKinds,
  enterConversation,
  activateConversationTab,
  ensureWorkbench,
  ensureAppsPanel,
  ensureBinding,
  syncBindingFromTabs
} = workbenchController;
const artifacts = createArtifactController({
  state,
  $,
  api,
  showToast,
  renderRightPanel,
  getWorkbench: () => workbenchController
});
const {
  fileBaseName,
  artifactSource,
  openArtifact,
  appDisplayName,
  openResourceInEditor,
  editArtifact,
  closeArtifactDrawer,
  closeArtifact,
  ensureArtifactLoaded,
  renderArtifactDrawer,
  renderOutputActions,
  bindOutputActions,
  closeOutputMenu
} = artifacts;
const taskCompaction = createTaskCompactionController({
  api,
  getSelectedTaskId: () => state.selected,
  showToast,
  onCreated: async (task, sourceId) => {
    try {
      await refresh();
      if (state.selected === sourceId) selectConversation(task.taskId);
    } catch {
      // Creation is already committed; a list/navigation failure must not create another copy.
      showToast(ui("压缩副本已创建，请刷新列表查看"));
    }
  }
});
const conversationView = createConversationView({
  state,
  $,
  bindStarterPrompts,
  textContent,
  openArtifact,
  openSettings: () => modelSettings.open(),
  retry: (taskId) => void retryFailedRequest(taskId),
  compactCopy: (taskId) => taskCompaction.open(taskId),
  messageEdit,
  edit: (taskId, target) => messageEdit.begin(taskId, target)
});
const { renderConversation } = conversationView;
const connection = createConnectionController({
  state,
  renderConversation,
  loadDetail,
  getWorkbench: () => workbenchController.host,
  readApplicationRevisions: (signal, ids) => applicationApi.listApplicationRevisions(signal, ids),
  refreshWorkbench: () => refreshTabs()
});
const connectEventStream = (taskId) => connection.connect(taskId);

const workspaceDisplayName = (value) => {
  const raw = String(value || "");
  if (/^\/+\s*$/.test(raw)) return "/";
  if (/^[A-Za-z]:[\\/]+$/.test(raw)) return raw.slice(0, 2) + "\\";
  const normalized = raw.replace(/[\\/]+$/, "");
  if (!normalized) return ui("选择文件夹");
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || normalized;
};
const projectExperienceController = createProjectExperienceController({ api, showToast });
const projectController = createProjectController({
  openProjectExperience: (project) => projectExperienceController.open(project),
  state,
  $,
  api,
  storage: draftStorage,
  showToast,
  beginConversation: (projectId) => beginNewConversation(projectId),
  onSelectionChanged: (project) => {
    if (!state.selected) composerSession.activate(null, { projectId: project.projectId });
  },
  getApplicationWorkspaces: () =>
    (workbenchController.host?.openTabs || [])
      .filter((tab) => tab.kind === "application")
      .map((tab) => tab.workspaceRoot),
  isContextVisible: () => !$("#conversation-pane").hidden,
  isTaskVisible: (task) =>
    task.monitoring?.scope !== "background" || task.pinned || task.taskId === state.selected,
  isUnread: (taskId) => conversationReadState.isUnread(taskId),
  selectConversation,
  conversationTitle,
  stateText,
  taskMenuOpen: () => sessionMenu.isOpen,
  openTaskMenu: (node, taskId, last) => {
    sessionMenu.open(node, taskId, { last });
  },
  onRendered: () => {
    if (!sessionMenu.isOpen) return;
    if (sessionMenu.trigger === $("#session-menu-button")) {
      if (sessionMenu.context !== currentSessionMenuContext()) return sessionMenu.close();
      return sessionMenu.rebind(sessionMenu.trigger);
    }
    const trigger = $("#project-list").querySelector(
      `[data-session-menu="${CSS.escape(sessionMenu.taskId)}"]`
    );
    if (trigger) sessionMenu.rebind(trigger);
    else sessionMenu.close();
  },
  getNavigationIdentity: () =>
    JSON.stringify([
      state.selected,
      state.selectedProjectId,
      composerSession.currentToken,
      workbenchController.host?.navigationToken
    ]),
  onUpdated: () => void refresh()
});
function conversationTitle(task) {
  return task?.title || truncate(String(task?.goal || task?.taskId || ui("新的对话")).split("\n")[0], 48);
}
async function updateConversation(patch, taskId = state.selected) {
  if (!taskId) return;
  const navigation = composerSession.currentToken;
  await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch)
  });
  if (patch.archived && state.selected === taskId && composerSession.currentToken === navigation)
    beginNewConversation();
  await refresh();
}
async function removeConversation(taskId = state.selected) {
  if (!taskId) return;
  const navigation = composerSession.currentToken;
  await api(`/api/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" });
  if (state.selected === taskId && composerSession.currentToken === navigation) beginNewConversation();
  await refresh();
}
function renameConversation(task = state.detail?.task) {
  if (!task) return;
  const panel = document.createElement("div");
  panel.className = "modal-backdrop app-dialog-backdrop";
  panel.hidden = true;
  panel.innerHTML = ui`<section class="modal-card app-dialog" role="dialog" aria-modal="true" aria-labelledby="rename-conversation-title"><h2 id="rename-conversation-title">重命名会话</h2><form novalidate><label class="dialog-field">会话名称<input name="title" maxlength="100" required autocomplete="off" aria-describedby="rename-conversation-error" value="${esc(conversationTitle(task))}"></label><p class="dialog-error" role="alert" id="rename-conversation-error" hidden></p><div class="dialog-actions"><button class="app-button is-secondary" type="button" data-close>取消</button><button class="app-button is-primary" type="submit">保存</button></div></form></section>`;
  document.body.append(panel);
  const dialog = createModal(panel, panel.querySelector("[data-close]"), { onClose: () => panel.remove() });
  panel.querySelector("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = panel.querySelector("[type=submit]");
    const input = panel.querySelector("input");
    const errorMessage = panel.querySelector("[role=alert]");
    input.removeAttribute("aria-invalid");
    errorMessage.hidden = true;
    errorMessage.textContent = "";
    if (!input.value.trim()) {
      errorMessage.textContent = ui("请输入会话名称");
      errorMessage.hidden = false;
      input.setAttribute("aria-invalid", "true");
      input.focus();
      return;
    }
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      await updateConversation({ title: input.value.trim() }, task.taskId);
      dialog.close();
      panel.remove();
    } catch (error) {
      errorMessage.textContent = error.message;
      errorMessage.hidden = false;
    } finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  });
  dialog.open();
  panel.querySelector("input").select();
}
function openTaskActivity() {
  const panel = document.createElement("div");
  panel.className = "modal-backdrop app-dialog-backdrop";
  panel.hidden = true;
  const tasks = state.tasks
    .filter(
      (task) =>
        !task.archived &&
        (task.monitoring?.scope !== "background" || task.pinned || task.taskId === state.selected)
    )
    .slice(0, 12);
  panel.innerHTML = ui`<section class="modal-card app-dialog" role="dialog" aria-modal="true" aria-labelledby="activity-title"><h2 id="activity-title">最近会话</h2><div class="dialog-list">${tasks.length ? tasks.map((task) => `<button class="search-result" data-activity-task="${esc(task.taskId)}"><span>${esc(conversationTitle(task))}</span><small>${esc(stateText(task.status))}</small></button>`).join("") : ui('<p class="dialog-help">暂无会话</p>')}</div><div class="dialog-actions"><button class="app-button is-secondary" type="button" data-close>关闭</button></div></section>`;
  document.body.append(panel);
  const dialog = createModal(panel, panel.querySelector("[data-close]"), { onClose: () => panel.remove() });
  panel.querySelectorAll("[data-activity-task]").forEach((button) =>
    button.addEventListener("click", () => {
      dialog.close();
      panel.remove();
      void activateConversationTab(button.dataset.activityTask);
    })
  );
  dialog.open();
}

function setModelLabel(value) {
  const label = String(value || "").trim();
  if (!label) return;
  const name = $(".model-name");
  if (name) name.textContent = label;
  else $(".model-select").textContent = label;
  $("#model-select").title = ui`切换模型 · ${label}`;
}

const THINKING_LEVEL_LABELS = {
  off: ui("关闭"),
  minimal: ui("最少"),
  low: ui("低"),
  medium: ui("中"),
  high: ui("高"),
  xhigh: ui("极高"),
  max: ui("最大")
};
function setThinkingLabel(value) {
  const selected = value || null;
  const label = selected ? THINKING_LEVEL_LABELS[selected] || selected : ui("自动");
  const name = $(".reasoning-name");
  if (name) name.textContent = label;
  const button = $("#reasoning-select");
  if (!button) return;
  button.title = ui`设置推理强度 · ${label}`;
  button.setAttribute("aria-label", ui`推理强度：${label}`);
}

function defaultThinkingLevelForNewConversation() {
  return readPreferredThinkingLevel() || "high";
}

// A new conversation inherits the last picked model when it is still offered
// by the current connection; otherwise it falls back to the configured default.
function defaultModelForNewConversation() {
  const preferred = readPreferredModel();
  if (preferred && (!state.models.length || state.models.includes(preferred))) return preferred;
  return state.defaultModel;
}

function syncModelConnection(model, profileId) {
  if (state.connectionProfileId !== profileId || state.defaultModel !== model) {
    state.connectionProfileId = profileId;
    state.modelByTask.clear();
    state.thinkingLevelByTask.clear();
    state.model = model;
    state.thinkingLevel = defaultThinkingLevelForNewConversation();
  }
  state.defaultModel = model;
  state.model ||= model;
  setModelLabel(state.model);
  setThinkingLabel(state.thinkingLevel);
}

async function loadModels() {
  try {
    const data = await api("/api/models");
    state.modelConfigured = data.configured;
    updateSendButton();
    state.models = Array.isArray(data.models)
      ? data.models.filter((model) => typeof model === "string" && model.trim())
      : [];
    const defaultModel =
      typeof data.current === "string" && data.current.trim()
        ? data.current.trim()
        : state.models[0] || "glm-5.3";
    syncModelConnection(defaultModel, data.connectionProfileId);
  } catch {
    state.models = state.model ? [state.model] : ["glm-5.3"];
    state.defaultModel ||= state.models[0];
    state.model ||= state.defaultModel;
    setModelLabel(state.model);
  }
}

async function api(path, options) {
  const response = await fetch(path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(
      ["main_retry_context_changed", "main_retry_snapshot_invalid"].includes(body.code)
        ? body.error
        : requestErrorMessage(
            typeof body.error === "object" ? body.error?.message : body.error || response.statusText
          )
    );
    error.status = response.status;
    if (["main_retry_context_changed", "main_retry_snapshot_invalid"].includes(body.code))
      error.code = body.code;
    throw error;
  }
  return body;
}

async function humanAction(taskId, action, body) {
  const result = await api(`/api/tasks/${encodeURIComponent(taskId)}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (state.selected === taskId) {
    await loadDetail(taskId);
    connectEventStream(taskId);
  }
  return result;
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("visible"), 2600);
}

function readProjectCatalog(requestSequence = ++listRequestSequence, isCurrent = () => true) {
  const request = api("/api/tasks").then((data) => {
    // All list readers share one ordering, including independent documents.
    // A superseded caller waits for the latest catalog instead of proceeding
    // with an old project identity while a newer request is still in flight.
    if (requestSequence !== listRequestSequence) return latestListRead;
    if (isCurrent()) projectController.accept(data);
    return data;
  });
  latestListRead = request;
  return request;
}

function refresh(options) {
  return catalogReads("catalog", options);
}

async function refreshState({ poll = false, isCurrent = () => true } = {}) {
  const requestSequence = ++listRequestSequence;
  try {
    const data = await readProjectCatalog(requestSequence, isCurrent);
    if (!isCurrent() || requestSequence !== listRequestSequence) return;
    if (typeof data.workspaceRoot === "string" && data.workspaceRoot.trim()) {
      state.workspaceRoot = data.currentWorkspaceRoot || data.workspaceRoot;
      if (!state.workspacePath) state.workspacePath = state.workspaceRoot;
      state.workspaceLabel = workspaceDisplayName(state.workspacePath);
    }
    if (data.model) {
      // This local response arrives before provider model discovery. Establish
      // the active connection before historical task models can be cached.
      if (data.connectionProfileId) syncModelConnection(data.model, data.connectionProfileId);
      else {
        state.defaultModel = data.model;
        if (!state.model) state.model = data.model;
        if (!state.selected || !state.modelByTask.has(state.selected)) setModelLabel(state.model);
      }
    }
    state.online = true;
    $("#connection-state").hidden = true;
    $("#workspace-path").textContent = "Connected";
    $("#connection-state").textContent = "CoworkOS Desktop";
    const defaultTask = state.tasks.find((task) => !task.archived && task.monitoring?.scope !== "background");
    const linkedTaskId = initialConversationTaskId;
    initialConversationTaskId = null;
    if (linkedTaskId && !state.tasks.some((task) => task.taskId === linkedTaskId))
      showToast(ui("找不到链接中的会话，可能已被移除"));
    if (!state.selected && defaultTask && !state.composingNew) state.selected = defaultTask.taskId;
    if (state.selected && !state.tasks.some((task) => task.taskId === state.selected))
      state.selected = defaultTask?.taskId || null;
    renderConversationList();
    if (state.selected) {
      const listed = state.tasks.find((task) => task.taskId === state.selected);
      const loaded = state.detail?.task;
      if (
        !poll ||
        loaded?.taskId !== state.selected ||
        listed?.version !== loaded?.version ||
        listed?.activeRunId !== loaded?.activeRunId ||
        listed?.status !== loaded?.status
      )
        await loadDetail(state.selected, { poll });
      connectEventStream(state.selected);
      if (linkedTaskId && state.selected === linkedTaskId && linkedConversationNavigation?.current())
        await activateConversationTab(linkedTaskId, linkedConversationNavigation);
    } else if (!poll || !renderedEmpty) renderEmpty();
    updateSendButton();
  } catch (error) {
    if (!isCurrent() || requestSequence !== listRequestSequence) return;
    state.online = false;
    $("#connection-state").hidden = false;
    $("#connection-state").textContent = ui("连接中断 · 正在重连");
    updateSendButton();
  }
}

function loadDetail(taskId, options) {
  if (state.selected !== taskId) return Promise.resolve();
  const navigation = taskViews.enter(taskId);
  if (state.selected === taskId) {
    composerSession.activate(taskId);
    if (state.detail?.task?.taskId !== taskId) {
      const task = state.tasks.find((item) => item.taskId === taskId) || { taskId };
      projectController.selectTask(task);
      taskViews.remember(state.detail, $("#conversation").scrollTop);
      const cached = taskViews.restore(taskId);
      state.detail = cached?.detail || { task, messages: [], loading: true };
      state.model =
        state.modelByTask.get(taskId) ||
        (state.connectionProfileId ? state.defaultModel : task.model) ||
        state.defaultModel ||
        state.model;
      setModelLabel(state.model);
      if (!state.thinkingLevelByTask.has(taskId))
        state.thinkingLevelByTask.set(taskId, defaultThinkingLevelForNewConversation());
      state.thinkingLevel = state.thinkingLevelByTask.get(taskId) ?? null;
      setThinkingLabel(state.thinkingLevel);
      renderAll();
      if (cached) $("#conversation").scrollTop = cached.scrollTop;
    }
  }
  return detailReads(navigation, options);
}

async function readDetail(taskId, { poll = false, isCurrent = () => true, navigation } = {}) {
  if (state.selected !== taskId || !taskViews.current(navigation)) return;
  const requestSequence = ++detailRequestSequence;
  try {
    const detail = await api(`/api/tasks/${encodeURIComponent(taskId)}`);
    if (
      !isCurrent() ||
      !taskViews.current(navigation) ||
      state.selected !== taskId ||
      requestSequence !== detailRequestSequence
    )
      return;
    if (state.viewerTaskId !== taskId) {
      state.viewerTaskId = taskId;
      state.openFiles = [];
      state.artifactCache.clear();
      state.previewPath = null;
      state.artifactDrawerOpen = false;
    }
    if (state.detail?.task?.taskId === taskId) {
      if (state.detail.conversationVersion === detail.conversationVersion)
        detail.runtimeEvents = mergeRuntimeEvents(
          detail.runtimeEvents,
          eventsAfterSnapshot(detail, state.detail.runtimeEvents)
        );
      else connection.close();
    }
    connection.remember(taskId, detail.runtimeEvents);
    state.detail = detail;
    const taskModel =
      (state.connectionProfileId ? state.defaultModel : detail.task?.model) ||
      detail.runtime?.model ||
      state.defaultModel;
    if (taskModel && !state.modelByTask.has(taskId)) state.modelByTask.set(taskId, taskModel);
    if (state.selected === taskId) {
      state.model = state.modelByTask.get(taskId) || taskModel || state.model;
      setModelLabel(state.model);
      if (!state.thinkingLevelByTask.has(taskId))
        state.thinkingLevelByTask.set(taskId, defaultThinkingLevelForNewConversation());
      state.thinkingLevel = state.thinkingLevelByTask.get(taskId) ?? null;
      setThinkingLabel(state.thinkingLevel);
    }
    state.workspacePath =
      detail.executionWorkspaceRoot ||
      detail.task?.executionWorkspaceRoot ||
      detail.storageRoot ||
      detail.task?.storageRoot ||
      state.workspaceRoot ||
      null;
    state.workspaceLabel = workspaceDisplayName(state.workspacePath);
    const savedUsers = (detail.messages || []).filter((message) => message.role === "user").length;
    const localCount = state.localMessages.length;
    state.localMessages = state.localMessages.filter(
      (message) =>
        message.taskId === taskId &&
        (message.interjected
          ? !(detail.messages || []).some((saved) => saved.id === message.id)
          : savedUsers <= message.savedUsers)
    );
    if (
      !poll ||
      state.localMessages.length !== localCount ||
      detailViewSignature(detail) !== renderedDetailSignature
    )
      renderAll();
  } catch (error) {
    if (
      isCurrent() &&
      taskViews.current(navigation) &&
      state.selected === taskId &&
      requestSequence === detailRequestSequence
    )
      showToast(ui`Task 加载失败：${error.message}`);
  }
}

function renderConversationList() {
  if (lastReadSelection !== state.selected) {
    if (state.selected) conversationReadState.setUnread(state.selected, false);
    lastReadSelection = state.selected;
  }
  if (state.projectsLoaded) {
    const url = new URL(location.href);
    if (state.selected) url.searchParams.set("task", state.selected);
    else url.searchParams.delete("task");
    if (url.href !== location.href) history.replaceState(null, "", url.href);
  }
  syncNavigationHistory();
  projectController.render();
  syncTaskInsights();
}

function selectConversation(taskId) {
  sessionMenu.close();
  conversationReadState.setUnread(taskId, false);
  document.body.classList.remove("sidebar-mobile-open");
  state.selected = taskId;
  state.composingNew = false;
  state.selectedAgent = null;
  state.previewPath = null;
  state.artifactDrawerOpen = false;
  state.openFiles = [];
  state.artifactCache.clear();
  state.viewerTaskId = null;
  state.localMessages = [];
  renderConversationList();
  void loadDetail(taskId);
  connectEventStream(taskId);
  void enterConversation(taskId);
}

const selectGoalTask = async (taskId) => {
  sessionMenu.close();
  document.body.classList.remove("sidebar-mobile-open");
  state.selected = taskId;
  state.composingNew = false;
  state.selectedAgent = null;
  state.viewerTaskId = null;
  state.localMessages = [];
  state.previewPath = null;
  state.artifactDrawerOpen = false;
  state.openFiles = [];
  state.artifactCache.clear();
  renderConversationList();
  const loading = loadDetail(taskId);
  connectEventStream(taskId);
  // loadDetail activates this task's composer synchronously. Reserve navigation
  // before yielding so an earlier tab's pending activation cannot select it back.
  const navigation = workbenchController.captureNavigation();
  await loading;
  if (state.selected !== taskId || !navigation.current()) return;
  await activateConversationTab(taskId, navigation);
};
createSessionImportController({
  api,
  getContext: () => ({
    projects: state.projects,
    projectId: projectController.currentProject()?.projectId,
    workspaceRoot: state.workspaceRoot,
    model: state.model || state.defaultModel,
    models: state.models
  }),
  refresh,
  onImportStart: () => {
    // Keep an empty composer empty until the user explicitly opens an imported Task.
    if (!state.selected) state.composingNew = true;
  },
  openTask: selectGoalTask,
  trigger: $("#session-import-open")
});

const watchView = createWatchController({ api, state, refresh, selectTask: selectGoalTask });
const goalView = createGoalController({
  api,
  state,
  refresh,
  watchView,
  selectTask: selectGoalTask,
  openRecentActivity: openTaskActivity
});

function renderAll() {
  syncTaskInsights();
  renderedEmpty = false;
  computerUse.syncTask();
  const detail = state.detail || {};
  const task = detail.task || {};
  const coordination = detail.coordination || { calls: [], pending: [], callbackPending: [] };
  const events = detail.events || [];
  const artifacts = detail.artifacts || [];
  const progress = detail.progress;
  $("#topbar-task").textContent = truncate(conversationTitle(task), 44);
  $("#agent-count").textContent = progress?.summary?.total ?? coordination.calls.length;
  if (detail.runtime?.model) setModelLabel(detail.runtime.model);
  updateSendButton();
  renderConversation(detail.messages || [], task);
  renderAgentRoom(coordination, task, progress);
  humanQuestions.update(detail);
  watchView.update(detail);
  goalView.update(detail);
  renderRightPanel();
  syncBindingFromTabs();
  renderedDetailSignature = detailViewSignature(detail);
}

function bindStarterPrompts() {
  $("#conversation")
    .querySelectorAll("[data-prompt]")
    .forEach((node) =>
      node.addEventListener("click", () => {
        $("#composer-input").value = node.dataset.prompt;
        composerSession.save();
        $("#composer-input").focus();
      })
    );
}

function renderAgentRoom(coordination = {}, task = {}, progress) {
  if (document.body.classList.contains("output-collapsed")) return;
  const detail = state.detail || { coordination, task, progress };
  const members = galaxyMembers(detail);
  if (!members.some((member) => agentKey(member) === state.selectedAgent)) state.selectedAgent = "main";
  const active = members.filter(isWorking).length;
  const queued = members.filter((member) => member.status === "queued" || member.status === "waiting").length;
  const humanPending = (detail.humanRequests || []).filter((request) => request.status === "pending").length;
  $("#team-caption-text").textContent = humanPending
    ? ui("等待你的回复")
    : active
      ? ui`${active} 位智能体工作中`
      : queued
        ? ui`${queued} 位智能体等待中`
        : ui("空闲中");
  $("#team-status-dot").classList.toggle("working", active > 0);
  $("#team-count-label").textContent = humanPending ? ui`${humanPending} 个问题待回答` : "";
  updateAgentGalaxy({ task: state.selected || "new", members, selected: state.selectedAgent });
  const chips = $("#team-members");
  const chipMarkup = members
    .map(
      (member) =>
        `<button class="member-chip ${agentKey(member) === state.selectedAgent ? "active" : ""}" aria-pressed="${agentKey(member) === state.selectedAgent}" data-agent="${esc(agentKey(member))}">${agentMemberLabel(member, agentName(member), member.__main ? ui("主智能体") : stateText(member.status))}</button>`
    )
    .join("");
  if (chips.innerHTML !== chipMarkup) {
    chips.innerHTML = chipMarkup;
    chips
      .querySelectorAll("[data-agent]")
      .forEach((node) => node.addEventListener("click", () => showAgentTrace(node.dataset.agent)));
  }
  renderFocus(members.find((member) => agentKey(member) === state.selectedAgent));
}

function showAgentTrace(agentKey) {
  state.selectedAgent = agentKey;
  $("#team-trace-details").open = true;
  renderAgentRoom();
  $("#team-trace-details").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function trajectoryKey(agent) {
  return `${state.selected || "new"}:${state.detail?.task?.activeRunId || "none"}:${agent?.agentId || "main"}`;
}

function renderFocus(agent) {
  if (!agent) return;
  const root = $("#agent-focus");
  const key = trajectoryKey(agent);
  if (root.dataset.member !== key) {
    root.dataset.member = key;
    root.innerHTML = '<div id="trace-identity"></div><div id="agent-trajectory"></div>';
  }
  const identity = `<div class="trace-heading"><div class="trace-title"><span class="trace-avatar">${agentBackendIcon(agent)}</span><div><strong>${esc(agentName(agent))}</strong><small>${esc(agent.__main ? ui("主智能体") : agentBackend(agent).name)}</small></div></div><span>${esc(stateText(agent.status))}</span></div><p class="trace-task">${esc(agent.task || ui("等待分派任务"))}</p>${agentObservationSummary(agent)}`;
  const identityRoot = $("#trace-identity");
  if (identityRoot.dataset.signature !== identity) {
    const opened = new Set(
      [...identityRoot.querySelectorAll("details[open]")].map((node) => node.dataset.nativeDetail)
    );
    identityRoot.innerHTML = identity;
    identityRoot.dataset.signature = identity;
    for (const node of identityRoot.querySelectorAll("details"))
      node.open = opened.has(node.dataset.nativeDetail);
  }
  if (!state.selected || !state.detail?.task?.activeRunId) {
    paintTrajectory({ entries: [], total: 0 });
    return;
  }
  const cached = trajectoryCache.get(key);
  if (cached) paintTrajectory(cached);
  else $("#agent-trajectory").innerHTML = ui('<div class="trace-empty">正在读取执行轨迹…</div>');
  if (!$("#team-trace-details").open || trajectoryRequests.has(key)) return;
  trajectoryRequests.add(key);
  const taskId = state.selected;
  api(`/api/tasks/${encodeURIComponent(taskId)}/agents/${encodeURIComponent(agent.agentId)}/trajectory`)
    .then((result) => {
      trajectoryCache.set(key, result);
      if (trajectoryCache.size > 30) trajectoryCache.delete(trajectoryCache.keys().next().value);
      if (root.dataset.member === key && trajectoryKey(agent) === key) paintTrajectory(result);
    })
    .catch((error) => {
      if (root.dataset.member === key && trajectoryKey(agent) === key && !cached)
        $("#agent-trajectory").innerHTML =
          ui`<div class="trace-empty">轨迹读取失败：${esc(error.message)}</div>`;
    })
    .finally(() => trajectoryRequests.delete(key));
}

function paintTrajectory(result) {
  const body = $("#agent-trajectory");
  if (!body) return;
  const signature = JSON.stringify(result);
  if (body.dataset.signature === signature) return;
  const opened = new Set([...body.querySelectorAll("details[open]")].map((node) => node.dataset.entry));
  body.dataset.signature = signature;
  const entries = result.entries || [];
  body.innerHTML = entries.length
    ? `${result.total > entries.length ? ui`<div class="trace-note">显示最近 ${entries.length} 条轨迹</div>` : ""}${entries
        .map((entry) => {
          const presentation =
            entry.kind === "tool"
              ? presentToolCall(
                  {
                    name: entry.title,
                    arguments: entry.text,
                    result: entry.result,
                    completed: entry.status !== "running",
                    failed: entry.status === "failed"
                  },
                  {
                    active: Boolean(state.detail?.runtime?.active),
                    workspaceRoot: state.detail?.storageRoot || state.detail?.workspaceRoot,
                    taskId: state.selected,
                    detail: state.detail
                  }
                )
              : undefined;
          const title = presentation?.title || entry.title;
          const time = entry.time ? shortDate(entry.time) : "";
          const cleanMessage =
            entry.kind === "message"
              ? assistantDisplayContent(entry.text)
                  .map((part) =>
                    part.type === "thinking" ? normalizeReasoningDisplay(part.thinking) : part.text || ""
                  )
                  .join("\n\n")
              : entry.text;
          const resultContext = /^(?:命令执行完成|已完成|调用成功)[。.!]?$/.test(
            presentation?.resultSummary || ""
          )
            ? ""
            : presentation?.resultSummary;
          const text = presentation
            ? [
                ...new Set(
                  [
                    presentation.subject,
                    presentation.summary,
                    presentation.failureReason || resultContext
                  ].filter(Boolean)
                )
              ].join(" · ")
            : cleanMessage;
          return `<div class="trace-entry ${safeClass(presentation?.status || entry.status)}"><span class="trace-marker"></span><details data-entry="${esc(entry.id)}" ${opened.has(entry.id) ? "open" : ""}><summary><strong>${esc(title)}</strong><time>${esc(time)}</time><em>${esc(presentation?.statusLabel || stateText(entry.status))}</em></summary>${entry.text ? `<pre>${esc(entry.text)}</pre>` : ""}${entry.result ? `<pre>${esc(entry.result)}</pre>` : ""}</details>${text ? (entry.kind === "message" ? `<div class="trace-preview markdown-body">${renderMarkdown(text, { preserveMath: true })}</div>` : `<p class="trace-preview">${esc(text)}</p>`) : ""}</div>`;
        })
        .join("")}`
    : ui(
        '<div class="trace-empty"><svg class="ui-icon"><use href="#i-activity"/></svg>还没有执行记录<br>开始任务后，工具调用和执行结果会出现在这里。</div>'
      );
}

function renderRightPanel() {
  const { artifacts = [] } = state.detail || {};
  const statistics = withAgentBackends(state.detail?.statistics, galaxyMembers(state.detail || {}));
  $("#workspace-view").classList.toggle("is-empty-task", !state.selected);
  $("#workspace-artifact-count").textContent =
    state.detail?.applications?.deliverables?.length ?? artifacts.length;
  const body = $("#detail-body");
  const outputList = $("#output-list");
  const artifactPaths = new Set(artifacts.map((artifact) => artifact.relativePath));
  invalidateArtifactCache(state.artifactCache, artifacts);
  state.openFiles = state.openFiles.filter((path) => artifactPaths.has(path));
  if (state.previewPath && !artifactPaths.has(state.previewPath))
    state.previewPath = state.openFiles.at(-1) || null;
  if (!state.previewPath) state.artifactDrawerOpen = false;
  if (document.body.classList.contains("output-collapsed")) {
    closeOutputMenu();
    renderArtifactDrawer();
    return;
  }
  if (outputList) {
    // The panel shows two kinds of thing: live resources, which carry a
    // revision and open in an editor, and published files, which are read-only
    // downloads. A resource keeps its own home on disk so the same document can
    // appear in more than one conversation, so this list comes from the
    // server's assembled view rather than one directory.
    const deliverables = state.detail?.applications?.deliverables;
    const rows =
      deliverables ??
      artifacts.map((artifact) => ({
        kind: "file",
        name: artifact.displayName || fileBaseName(artifact.relativePath),
        relativePath: artifact.relativePath,
        mimeType: artifact.mimeType,
        size: artifact.size,
        editable:
          Boolean(state.detail?.applications) && workbenchController.editableKinds.has(artifact.mimeType)
      }));
    outputList.innerHTML = rows.length
      ? rows
          .map((row) => {
            const open = row.relativePath ? state.openFiles.includes(row.relativePath) : false;
            const meta =
              row.kind === "resource"
                ? `<span>r${esc(row.revision)}</span><span>${esc(appDisplayName(row.appType))}</span>`
                : `<span>${esc(artifactParentPath(row.relativePath) || "artifacts/")}</span><span>${esc(formatArtifactSize(row.size))}</span>`;
            const download = renderOutputActions(row);
            const action =
              row.kind === "resource"
                ? ui`<span class="output-edit" role="button" tabindex="0" data-open-resource="${esc(row.resourceId)}" title="在编辑器中打开">打开</span>`
                : row.editable
                  ? ui`<span class="output-edit" role="button" tabindex="0" data-edit-artifact="${esc(row.relativePath)}" title="在应用中打开">打开</span>`
                  : "";
            // The row is a span, not a button: it carries a control of its own, and a
            // button inside a button is invalid HTML that browsers hoist out.
            return `<span class="output-row ${open ? "is-open" : ""} ${row.kind === "resource" ? "is-resource" : ""}" role="button" tabindex="0" ${row.relativePath ? `data-artifact="${esc(row.relativePath)}"` : `data-resource-row="${esc(row.resourceId)}"`} title="${esc(row.name)}"><span class="output-file"><svg class="ui-icon"><use href="#${esc(workbenchController.iconForDocument(row))}"/></svg></span><span class="output-copy"><strong>${esc(row.name)}</strong><small>${meta}</small></span><span class="output-actions">${action}${download}</span><span class="output-open-mark">${open ? "●" : ""}</span></span>`;
          })
          .join("")
      : ui(
          '<div class="output-empty"><span class="output-file"><svg class="ui-icon"><use href="#i-folder"/></svg></span><span>还没有产出物</span></div>'
        );
    bindOutputActions(outputList, rows);
    outputList.querySelectorAll("[data-artifact]").forEach((node) => {
      const open = (event) => {
        if (event.target.closest("[data-edit-artifact]")) return;
        openArtifact(node.dataset.artifact);
      };
      node.addEventListener("click", open);
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open(event);
        }
      });
    });
    outputList.querySelectorAll("[data-edit-artifact]").forEach((node) => {
      const edit = (event) => {
        event.stopPropagation();
        void editArtifact(node.dataset.editArtifact);
      };
      node.addEventListener("click", edit);
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          edit(event);
        }
      });
    });
    for (const selector of ["[data-open-resource]", "[data-resource-row]"]) {
      outputList.querySelectorAll(selector).forEach((node) => {
        const open = (event) => {
          if (event.target.closest("[data-output-download]")) return;
          event.stopPropagation();
          void openResourceInEditor(node.dataset.openResource || node.dataset.resourceRow);
        };
        node.addEventListener("click", open);
        node.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            open(event);
          }
        });
      });
    }
  }
  $("#run-statistics-status").textContent = statistics ? (statistics.active ? ui("实时") : "") : "";
  const { elapsedMs: _elapsed, observedAt: _observed, ...overview } = statistics || {};
  const signature = JSON.stringify([state.selected, overview]);
  if (body.dataset.signature !== signature) {
    const expanded =
      body.dataset.task === state.selected && Boolean(body.querySelector("[data-usage-breakdown][open]"));
    body.dataset.signature = signature;
    body.dataset.task = state.selected || "";
    body.innerHTML = renderRunOverview(statistics);
    if (expanded) body.querySelector("[data-usage-breakdown]")?.setAttribute("open", "");
    body
      .querySelectorAll("[data-usage-agent]")
      .forEach((node) => node.addEventListener("click", () => showAgentTrace(node.dataset.usageAgent)));
  }
  const timer = body.querySelector("[data-run-elapsed]");
  if (timer) timer.textContent = formatRunDuration(runElapsed(statistics));
  renderArtifactDrawer();
}

function renderEmpty() {
  syncTaskInsights();
  renderedEmpty = true;
  renderedDetailSignature = undefined;
  computerUse.syncTask();
  watchView.update(null);
  goalView.update(null);
  $("#topbar-task").textContent = ui("新任务");
  $("#conversation").innerHTML =
    ui`<div class="welcome-empty"><div class="welcome-symbol"><img src="/assets/atria-symbol.png" alt="" /></div><h2>有什么可以帮忙的？</h2><div class="starter-prompts"><button data-prompt="帮我梳理这个项目的结构"><span class="prompt-icon">${icon("folder")}</span>梳理项目结构 <span class="prompt-arrow">${icon("arrow")}</span></button><button data-prompt="检查最近的代码改动并运行测试"><span class="prompt-icon">${icon("check")}</span>检查代码改动 <span class="prompt-arrow">${icon("arrow")}</span></button><button data-prompt="研究这个主题并整理一份简报"><span class="prompt-icon">${icon("search")}</span>研究并整理简报 <span class="prompt-arrow">${icon("arrow")}</span></button><button data-prompt="根据我提供的材料制作一份可编辑的演示文稿，先与我确认目标读者和页数。"><span class="prompt-icon">${icon("apps")}</span>制作可编辑演示文稿 <span class="prompt-arrow">${icon("arrow")}</span></button></div></div>`;
  bindStarterPrompts();
  state.selectedAgent = null;
  renderAgentRoom({ calls: [] }, { status: "created" }, null);
  humanQuestions.update(null);
  $("#team-trace-details").open = false;
  renderRightPanel();
  paintTopbarContext();
}
function paintTopbarContext() {
  const application = workbenchController.host?.applicationTab;
  const editing = Boolean(application && $("#conversation-pane").hidden);
  const name = editing
    ? application.title || appDisplayName(application.appType)
    : state.selected
      ? conversationTitle(state.detail?.task || state.tasks.find((task) => task.taskId === state.selected))
      : ui("新任务");
  $("#topbar-task").textContent = truncate(name, 44);
  $("#topbar-task").title = name;
  $("#session-menu-button").hidden = editing;
  $("#session-menu-button").title = state.selected ? ui("会话菜单") : ui("会话菜单 · 发送消息后可管理会话");
  projectController.paintContext();
  if (
    sessionMenu.trigger === $("#session-menu-button") &&
    sessionMenu.context !== currentSessionMenuContext()
  )
    sessionMenu.close();
}
function textContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content || "");
  return content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("");
}
function shortDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? value
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
function agentKey(agent) {
  return agent?.callId || agent?.agentId || "agent";
}
function truncate(value, length) {
  const text = String(value ?? "");
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

function beginNewConversation(projectId, applicationWorkspace) {
  if (!state.projectsLoaded) return false;
  sessionMenu.close();
  const parentTask = state.selected
    ? state.tasks.find((task) => task.taskId === state.selected) || state.detail?.task
    : null;
  const project =
    typeof projectId === "string"
      ? projectController.select(projectId)
      : projectId === null
        ? undefined
        : projectController.projectForWorkspace(applicationWorkspace) || projectController.currentProject();
  if (project) projectController.select(project.projectId);
  else state.selectedProjectId = null;
  composerSession.activate(null, {
    projectId: project?.projectId,
    fresh:
      currentSubmission() &&
      state.selected === null &&
      composerSession.currentKey === `new:${encodeURIComponent(project?.projectId ?? "")}`
  });
  if (parentTask && parentTask.projectId === project?.projectId) {
    const key = creationDraftKey();
    creationParents.set(key, parentTask.taskId);
    try {
      draftStorage?.setItem(`cowork.taskCreationParent:${key}`, parentTask.taskId);
    } catch {
      /* Optional persistence. */
    }
  }
  document.body.classList.remove("sidebar-mobile-open");
  connection.close();
  taskViews.remember(state.detail, $("#conversation").scrollTop);
  taskViews.enter(null);
  state.selected = null;
  state.detail = null;
  state.composingNew = true;
  state.model = defaultModelForNewConversation();
  setModelLabel(state.model);
  state.thinkingLevel = defaultThinkingLevelForNewConversation();
  setThinkingLabel(state.thinkingLevel);
  state.localMessages = [];
  state.selectedAgent = null;
  state.previewPath = null;
  state.artifactDrawerOpen = false;
  state.openFiles = [];
  state.artifactCache.clear();
  state.viewerTaskId = null;
  state.workspacePath = state.workspaceRoot;
  state.workspaceLabel = state.workspaceRoot ? workspaceDisplayName(state.workspaceRoot) : null;
  renderConversationList();
  renderEmpty();
  updateSendButton();
  // A conversation is a tab from the moment it is asked for. Without one the
  // strip went on highlighting the previous conversation while the composer
  // was writing a new one, so the row and the pane disagreed about where the
  // person was — and an application tab covering the area made the click look
  // like it had done nothing at all.
  const host = ensureWorkbench();
  if (host) {
    host.openDraftConversation();
    $("#workbench").hidden = false;
    $("#conversation-pane").hidden = false;
    document.body.classList.remove("app-fullbleed");
    $("#composer-input").focus();
    return true;
  }
  void showConversationArea().then(() => $("#composer-input").focus());
  return true;
}

/**
 * Put the conversation back in front of whatever application is showing.
 *
 * The strip is global, so an editor from any task can be the active tab. A
 * request to work in the conversation therefore has to move the strip, not just
 * change which task is selected — the tab is what decides what fills the pane.
 */
async function showConversationArea() {
  const active = workbenchController.host?.activeTab;
  if (!active || active.kind === "conversation") return;
  // Prefer this task's own conversation tab; with no task selected there is
  // nothing to activate, so the application is simply set aside.
  const own =
    state.selected &&
    workbenchController.tabs.tabs.find((tab) => tab.kind === "conversation" && tab.taskId === state.selected);
  if (own) {
    await workbenchController.host?.activate(own.tabId);
    return;
  }
  const anyConversation = workbenchController.tabs.tabs.find((tab) => tab.kind === "conversation");
  if (anyConversation && !state.selected) {
    await workbenchController.host?.activate(anyConversation.tabId);
    return;
  }
  await workbenchController.host?.showConversation();
}

let taskSearchDialog;
function openTaskSearch() {
  let overlay = $("#task-search");
  if (overlay && !overlay.hidden) return taskSearchDialog.close();
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = "task-search";
    overlay.className = "search-overlay";
    overlay.hidden = true;
    overlay.innerHTML = ui`<section class="search-dialog" role="dialog" aria-modal="true" aria-label="搜索对话" aria-describedby="task-search-hint"><div class="search-dialog-head">${icon("search")}<input id="task-search-input" aria-label="搜索对话" placeholder="按名称或任务内容搜索…" autocomplete="off"/><button type="button" aria-label="关闭搜索">Esc</button></div><div id="task-search-results" aria-label="匹配的对话"></div><footer class="search-dialog-foot"><span id="task-search-hint">↑ ↓ 选择 · Enter 打开</span><span id="task-search-count" role="status"></span></footer></section>`;
    document.body.appendChild(overlay);
    taskSearchDialog = createModal(overlay, overlay.querySelector("button"));
    const input = overlay.querySelector("input");
    const results = overlay.querySelector("#task-search-results");
    const draw = () => {
      const query = input.value.trim().toLowerCase();
      const matches = state.tasks.filter((task) =>
        `${task.title || ""} ${task.goal || ""} ${task.taskId}`.toLowerCase().includes(query)
      );
      results.innerHTML = matches.length
        ? matches
            .slice(0, 12)
            .map(
              (task) =>
                `<button type="button" class="search-result" data-task="${esc(task.taskId)}" title="${esc(conversationTitle(task))}"><strong>${esc(conversationTitle(task))}${task.archived ? ui(" · 已归档") : ""}</strong><small>${esc(stateText(task.status))} · ${esc(shortDate(task.updatedAt))}</small></button>`
            )
            .join("")
        : ui('<div class="search-no-results">没有匹配的对话，试试其他关键词</div>');
      overlay.querySelector("#task-search-count").textContent =
        matches.length > 12 ? ui`显示前 12 项，共 ${matches.length} 项` : ui`${matches.length} 个对话`;
      results.querySelectorAll("[data-task]").forEach((node) =>
        node.addEventListener("click", () => {
          document.body.classList.remove("sidebar-mobile-open");
          taskSearchDialog.close();
          void activateConversationTab(node.dataset.task);
        })
      );
    };
    input.addEventListener("input", draw);
    overlay.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      const choices = [...results.querySelectorAll("[data-task]")];
      const index = choices.indexOf(document.activeElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const next =
          event.key === "ArrowDown"
            ? (index + 1) % choices.length
            : index <= 0
              ? choices.length - 1
              : index - 1;
        choices[next]?.focus();
      } else if (event.key === "Home" && index >= 0) {
        event.preventDefault();
        choices[0]?.focus();
      } else if (event.key === "End" && index >= 0) {
        event.preventDefault();
        choices.at(-1)?.focus();
      } else if (event.key === "Enter" && event.target === input) {
        event.preventDefault();
        choices[0]?.click();
      }
    });
    overlay.drawResults = draw;
  }
  overlay.querySelector("input").value = "";
  overlay.drawResults();
  taskSearchDialog.open();
}

function positionModelMenu(button = $("#model-select"), menu = $("#model-menu")) {
  if (!menu || !button || menu.hidden || !menu.offsetParent) return;
  const bounds = menu.offsetParent.getBoundingClientRect();
  const anchor = button.getBoundingClientRect();
  const maximum = Math.max(0, bounds.width - menu.getBoundingClientRect().width);
  menu.style.left = `${Math.min(maximum, Math.max(0, anchor.left - bounds.left))}px`;
}

function renderModelMenu() {
  const menu = $("#model-menu");
  const button = $("#model-select");
  if (!menu || !button) return;
  const models = state.models.length ? state.models : [state.model || state.defaultModel || "glm-5.3"];
  menu.innerHTML = ui`<div class="model-menu-title">选择模型</div>${models.map((model) => `<button type="button" class="model-option ${model === state.model ? "active" : ""}" data-model="${esc(model)}" role="option" aria-selected="${model === state.model}"><span class="model-option-check">${model === state.model ? icon("check") : ""}</span><span class="model-option-name">${esc(model)}</span></button>`).join("")}`;
  menu.hidden = false;
  positionModelMenu();
  button.setAttribute("aria-expanded", "true");
  menu.querySelector("button.active, button")?.focus();
  menu
    .querySelectorAll("[data-model]")
    .forEach((node) => node.addEventListener("click", () => chooseModel(node.dataset.model)));
}

function closeModelMenu() {
  const menu = $("#model-menu");
  const button = $("#model-select");
  if (!menu || !button) return;
  menu.hidden = true;
  button.setAttribute("aria-expanded", "false");
}

async function toggleModelMenu() {
  const menu = $("#model-menu");
  if (!menu) return;
  if (!menu.hidden) return closeModelMenu();
  if (!state.models.length) await loadModels();
  renderModelMenu();
}

function chooseModel(model) {
  const selected = String(model || "").trim();
  if (!selected) return;
  state.model = selected;
  if (state.selected) state.modelByTask.set(state.selected, selected);
  writePreferredModel(selected);
  setModelLabel(selected);
  closeModelMenu();
  showToast(ui`已切换模型：${selected}`);
}

function renderThinkingMenu() {
  const menu = $("#reasoning-menu");
  const button = $("#reasoning-select");
  if (!menu || !button) return;
  const options = [
    ["auto", ui("自动")],
    ["off", ui("关闭")],
    ["low", ui("低")],
    ["medium", ui("中")],
    ["high", ui("高")],
    ["xhigh", ui("极高")],
    ["max", ui("最大")]
  ];
  const selected = state.thinkingLevel || "auto";
  menu.innerHTML = ui`<div class="model-menu-title">推理强度</div>${options
    .map(
      ([value, label]) =>
        `<button type="button" class="model-option ${value === selected ? "active" : ""}" data-thinking-level="${value}" role="option" aria-selected="${value === selected}"><span class="model-option-check">${value === selected ? icon("check") : ""}</span><span class="model-option-name">${label}</span></button>`
    )
    .join("")}`;
  menu.hidden = false;
  positionModelMenu(button, menu);
  button.setAttribute("aria-expanded", "true");
  menu.querySelector("button.active, button")?.focus();
  menu
    .querySelectorAll("[data-thinking-level]")
    .forEach((node) => node.addEventListener("click", () => chooseThinkingLevel(node.dataset.thinkingLevel)));
}

function closeThinkingMenu() {
  const menu = $("#reasoning-menu");
  const button = $("#reasoning-select");
  if (!menu || !button) return;
  menu.hidden = true;
  button.setAttribute("aria-expanded", "false");
}

function toggleThinkingMenu() {
  const menu = $("#reasoning-menu");
  if (!menu) return;
  if (!menu.hidden) return closeThinkingMenu();
  renderThinkingMenu();
}

function chooseThinkingLevel(value) {
  const selected = value === "auto" ? null : String(value || "").trim();
  if (selected && !Object.hasOwn(THINKING_LEVEL_LABELS, selected)) return;
  state.thinkingLevel = selected;
  if (state.selected) state.thinkingLevelByTask.set(state.selected, selected);
  writePreferredThinkingLevel(selected);
  setThinkingLabel(selected);
  closeThinkingMenu();
}

function toggleSidebar() {
  if (workbenchController.toggleSidebarVisibility()) return;
  if (window.matchMedia("(max-width: 900px)").matches) {
    document.body.classList.toggle("sidebar-mobile-open");
    return;
  }
  document.body.classList.toggle("sidebar-collapsed");
}

async function toggleOutputPane() {
  if (await workbenchController.toggleWorkspace()) return;
  document.body.classList.toggle("output-collapsed");
  if (!document.body.classList.contains("output-collapsed")) {
    renderAgentRoom();
    renderRightPanel();
  }
}

function navigateTask(direction) {
  const nextIndex = navigationIndex + direction;
  if (nextIndex < 0 || nextIndex >= navigationHistory.length) return;
  sessionMenu.close();
  const taskId = navigationHistory[nextIndex];
  navigationIndex = nextIndex;
  if (!taskId) return beginNewConversation();
  state.selected = taskId;
  state.composingNew = false;
  state.localMessages = [];
  state.previewPath = null;
  state.artifactDrawerOpen = false;
  state.openFiles = [];
  state.artifactCache.clear();
  state.viewerTaskId = null;
  void enterConversation(taskId);
  renderConversationList();
  connectEventStream(state.selected);
  void loadDetail(state.selected);
}

function syncNavigationHistory() {
  const taskId = state.selected || null;
  if (navigationIndex < 0 || navigationHistory[navigationIndex] !== taskId) {
    navigationHistory.splice(navigationIndex + 1);
    navigationHistory.push(taskId);
    navigationIndex = navigationHistory.length - 1;
  }
  for (const [label, enabled] of [
    [ui("后退"), navigationIndex > 0],
    [ui("前进"), navigationIndex < navigationHistory.length - 1]
  ]) {
    const button = document.querySelector(`.window-nav[aria-label="${label}"]`);
    if (!button) continue;
    button.disabled = !enabled;
    button.classList.toggle("disabled", !enabled);
  }
}

function openProfileMenu() {
  profileDialog.open();
}

const voiceInput = createVoiceInput({
  button: $(".mic-button"),
  input: $("#composer-input"),
  Recognition: window.SpeechRecognition || window.webkitSpeechRecognition,
  nativeVoice: window.bookmanDesktop?.voiceInput,
  getContext: () => composerSession.currentToken,
  onChange: () => {
    composerSession.save();
    updateSendButton();
  },
  showToast
});
window.addEventListener("pagehide", () => voiceInput.cancel());

function renderAttachments() {
  const strip = $("#attachment-strip");
  if (!strip) return;
  strip.innerHTML = state.attachments
    .map(
      (file, index) =>
        ui`<span class="attachment-chip"><span class="attachment-chip-icon">${file.kind === "image" ? `<img src="/api/uploads/${encodeURIComponent(file.uploadId)}" alt="" />` : icon("paperclip")}</span>${file.uploadId ? ui`<button type="button" class="attachment-name" data-upload-preview="${esc(file.uploadId)}" title="预览 ${esc(file.name)}">${esc(file.name)}</button>` : `<span class="attachment-name">${esc(file.name)}</span>`} <small>${esc(formatArtifactSize(file.size ?? new TextEncoder().encode(file.text || "").length))} · ${file.uploadId ? ui("已添加") : ui("完整文本")}</small><button data-remove-attachment="${index}" aria-label="移除 ${esc(file.name)}">${icon("close")}</button></span>`
    )
    .join("");
  strip.hidden = state.attachments.length === 0;
  strip.querySelectorAll("[data-remove-attachment]").forEach((node) =>
    node.addEventListener("click", () => {
      state.attachments.splice(Number(node.dataset.removeAttachment), 1);
      renderAttachments();
      composerSession.save();
      updateSendButton();
    })
  );
}

function clearAttachments() {
  state.attachments = [];
  const input = $("#file-input");
  if (input) input.value = "";
  renderAttachments();
}

$("#team-trace-details").addEventListener("toggle", () => {
  if ($("#team-trace-details").open) renderAgentRoom();
});
createConversationLayout($("#conversation"));
async function stopTask(taskId = state.selected) {
  if (!taskId || isTaskStopping(taskId)) return;
  stopEpochs.set(taskId, (stopEpochs.get(taskId) || 0) + 1);
  stoppingTasks.add(taskId);
  updateSendButton();
  try {
    await api(`/api/tasks/${encodeURIComponent(taskId)}/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "cancel" })
    });
    await refresh();
    showToast(ui("任务已停止，已保存的内容保留"));
  } catch (error) {
    showToast(requestErrorMessage(error));
  } finally {
    stoppingTasks.delete(taskId);
    updateSendButton();
  }
}
$("#stop-button").addEventListener("click", () => void stopTask());
$("#send-button").addEventListener("click", () => void sendMessage());
$("#composer-input").addEventListener("input", updateSendButton);
$("#composer-input").addEventListener("keydown", (event) => {
  // Enter sends like a desktop chat client; Shift+Enter keeps the textarea multiline.
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void sendMessage();
  }
});
$("#new-conversation").addEventListener("click", beginNewConversation);
document.querySelector(ui('.window-nav[aria-label="切换侧栏"]'))?.addEventListener("click", toggleSidebar);
document
  .querySelector(ui('.window-nav[aria-label="后退"]'))
  ?.addEventListener("click", () => navigateTask(-1));
document
  .querySelector(ui('.window-nav[aria-label="前进"]'))
  ?.addEventListener("click", () => navigateTask(1));
$("#output-pane-toggle").addEventListener("click", toggleOutputPane);
document
  .querySelector(ui('.sidebar-icon[title="任务动态"]'))
  ?.addEventListener("click", () => goalView.open(null, "activity"));
document.querySelector(".nav-item")?.addEventListener("click", () => showToast(ui("当前已在工作台")));
$("#artifact-drawer-scrim")?.addEventListener("click", closeArtifactDrawer);
document.addEventListener("keydown", (event) => {
  const modifier = event.metaKey || event.ctrlKey;
  const modalOpen =
    document.querySelector('[role="dialog"]') &&
    [...document.querySelectorAll('[role="dialog"]')].some((node) => node.getClientRects().length);
  if (modifier && event.key.toLowerCase() === "p" && !event.isComposing && !modalOpen) {
    event.preventDefault();
    openTaskSearch();
  }
  if (modifier && event.key.toLowerCase() === "k" && !event.isComposing && !modalOpen) {
    event.preventDefault();
    beginNewConversation();
  }
  if (event.key === "Escape" && state.artifactDrawerOpen) closeArtifactDrawer();
});

$("#model-select").addEventListener("click", () => void toggleModelMenu());
$("#reasoning-select").addEventListener("click", toggleThinkingMenu);
document.addEventListener("click", (event) => {
  if (!event.target.closest("#model-select, #model-menu")) closeModelMenu();
  if (!event.target.closest("#reasoning-select, #reasoning-menu")) closeThinkingMenu();
});
$("#apps-nav")?.addEventListener("click", () => void ensureAppsPanel()?.toggle());
$("#app-bind-select")?.addEventListener("click", () => ensureBinding()?.toggle());
document.addEventListener("click", (event) => {
  if (!event.target.closest("#app-bind-select, #app-bind-menu")) workbenchController.binding?.close();
});
const sessionAction = createConversationOperations({
  api,
  readState: conversationReadState,
  onReadChange: () => renderConversationList(),
  titleFor: conversationTitle,
  rename: renameConversation,
  update: updateConversation,
  remove: removeConversation,
  stop: stopTask,
  showToast
});
const sessionMenu = createConversationMenu({
  trigger: $("#session-menu-button"),
  panel: $("#session-menu"),
  getTask: (taskId) => state.tasks.find((task) => task.taskId === taskId),
  getContext: currentSessionMenuContext,
  isTaskActive: (taskId, task) =>
    ["running", "waiting"].includes(task.status) ||
    (state.detail?.task?.taskId === taskId && state.detail?.runtime?.active),
  isTaskStopping,
  isUnread: (taskId) => conversationReadState.isUnread(taskId),
  onAction: (action, taskId, task) => void sessionAction(action, taskId, task)
});
function currentSessionMenuContext() {
  return JSON.stringify([
    state.selected,
    $("#conversation-pane").hidden ? workbenchController.host?.applicationTab?.tabId : null
  ]);
}
$("#session-menu-button").addEventListener("click", (event) =>
  sessionMenu.open(event.currentTarget, state.selected)
);
window.addEventListener("resize", () => sessionMenu.reposition());
$("#project-list").addEventListener("scroll", () => sessionMenu.reposition(), true);
window.addEventListener("storage", (event) => {
  if (event.key !== "atria.conversations.unread.v1" && event.key !== null) return;
  conversationReadState.reload();
  renderConversationList();
});
window.addEventListener("popstate", () => {
  const taskId = conversationTaskId(location.href);
  if (location.hash.startsWith("#goals") || !taskId || taskId === state.selected) return;
  if (state.tasks.some((task) => task.taskId === taskId)) selectConversation(taskId);
});
createMenu($("#model-select"), $("#model-menu"), { toggleOnClick: false, onClose: closeModelMenu });
createMenu($("#reasoning-select"), $("#reasoning-menu"), {
  toggleOnClick: false,
  onClose: closeThinkingMenu
});
window.addEventListener("resize", () => {
  positionModelMenu();
  positionModelMenu($("#reasoning-select"), $("#reasoning-menu"));
});
createMenu($("#app-bind-select"), $("#app-bind-menu"), {
  toggleOnClick: false,
  onClose: () => workbenchController.binding?.close()
});
$(".panel-add").addEventListener("click", () => void refresh());
const profileDialog = createModal($("#profile-modal"), $("#profile-close"));
const settingsOverview = {
  open: () => profileDialog.open(),
  close: () => {
    if ($("#profile-close").disabled) return false;
    profileDialog.close();
    return true;
  }
};
$("#user-menu-button").addEventListener("click", openProfileMenu);
document.querySelector(ui('.sidebar-icon[title="搜索"]'))?.addEventListener("click", openTaskSearch);
installAttachmentPreview();
fileUpload = createFileUpload({
  getContext: () => composerSession.currentToken,
  getFiles: () => state.attachments,
  setFiles: (files) => {
    state.attachments = files;
    renderAttachments();
    composerSession.save();
    updateSendButton();
  },
  onBusy: (busy) => {
    readingAttachments = busy;
    updateSendButton();
  },
  onError: showToast,
  onStatus: (status) => {
    const panel = $("#upload-status");
    panel.hidden = !status;
    panel.innerHTML = !status
      ? ""
      : status.failed
        ? ui`<span>${status.failed} 个文件未添加</span><button type="button" data-upload-retry>重试</button><button type="button" data-upload-cancel>关闭</button>`
        : ui`<span>${esc(status.name)} · ${status.progress}% (${status.index}/${status.total})</span><button type="button" data-upload-cancel>取消</button>`;
    panel
      .querySelector("[data-upload-retry]")
      ?.addEventListener("click", () => fileUpload.retry().catch((error) => showToast(error.message)));
    panel.querySelector("[data-upload-cancel]")?.addEventListener("click", () => fileUpload.cancel());
  }
});
async function addFiles(files) {
  try {
    await fileUpload.add(Array.from(files));
  } catch (error) {
    showToast(error.message);
  }
}
$(".attach-button").addEventListener("click", () => $("#file-input").click());
$("#file-input").addEventListener("change", (event) => {
  const files = Array.from(event.target.files || []);
  event.target.value = "";
  void addFiles(files);
});
createComposerClipboard({ input: $("#composer-input"), addFiles });
window.addEventListener("dragover", (event) => {
  if (Array.from(event.dataTransfer?.types || []).includes("Files")) event.preventDefault();
});
$(".composer").addEventListener("dragover", (event) => {
  if (Array.from(event.dataTransfer?.types || []).includes("Files")) {
    $(".composer").classList.add("is-file-drop");
    event.preventDefault();
  }
});
$(".composer").addEventListener("dragleave", (event) => {
  if (!$(".composer").contains(event.relatedTarget)) $(".composer").classList.remove("is-file-drop");
});
$(".composer").addEventListener("drop", (event) => {
  const files = event.dataTransfer?.files;
  if (files?.length) {
    event.preventDefault();
    event.stopPropagation();
    $(".composer").classList.remove("is-file-drop");
    void addFiles(files);
  }
});

window.addEventListener("drop", (event) => {
  if (event.dataTransfer?.files?.length) {
    event.preventDefault();
    showToast(ui("请将文件拖入对话输入区或应用编辑区；当前内容已保留。"));
  }
});

async function createTask(goal, workspaceRoot, submission, projectId) {
  const sourceKey = composerSession.currentKey;
  const sourceToken = composerSession.currentToken;
  const sourceNavigation = workbenchController.host?.navigationToken ?? 0;
  const sourceDraft = composerSession.snapshot();
  const sourceTask = state.selected;
  const sourceProject = projectId
    ? state.projects.find((project) => project.projectId === projectId)
    : workspaceRoot
      ? projectController.projectForWorkspace(workspaceRoot)
      : state.selectedProjectId === null
        ? undefined
        : projectController.currentProject();
  if (projectId && !sourceProject) throw new Error(ui("目标项目已不可用，请重新选择项目"));
  const creationKey = JSON.stringify([sourceProject?.projectId ?? null, sourceToken, sourceNavigation]);
  if (creatingTasks.has(creationKey)) return creatingTasks.get(creationKey);
  syncTaskInsights();
  const advanced = !sourceTask ? creationOptions.getOptions() : undefined;
  const optionsIdentity = creationOptions.captureIdentity();
  creationOptions.setBusy(true, optionsIdentity);
  composerSession.save();
  const creation = createTaskFromDraft(
    goal,
    sourceTask,
    sourceKey,
    sourceToken,
    sourceDraft,
    sourceNavigation,
    sourceProject?.projectId ?? null,
    submission,
    sourceProject ? undefined : workspaceRoot,
    advanced,
    advanced
      ? advancedCreationRequest(optionsIdentity, JSON.stringify([goal, sourceProject?.projectId, advanced]))
      : undefined
  );
  creatingTasks.set(creationKey, creation);
  try {
    const taskId = await creation;
    creationOptions.reset(optionsIdentity);
    creationRequests.delete(optionsIdentity);
    try {
      draftStorage?.removeItem(`cowork.taskCreationRequest:${optionsIdentity}`);
    } catch {
      /* Optional persistence. */
    }
    return taskId;
  } finally {
    creationOptions.setBusy(false, optionsIdentity);
    if (creatingTasks.get(creationKey) === creation) creatingTasks.delete(creationKey);
    composerSession.release(sourceToken);
  }
}

async function createTaskFromDraft(
  goal,
  sourceTask,
  sourceKey,
  sourceToken,
  sourceDraft,
  sourceNavigation,
  projectId,
  submission,
  temporaryWorkspaceRoot,
  advanced,
  requestId
) {
  const taskId = requestId || `task-${crypto.randomUUID()}`;
  const body = {
    taskId,
    goal,
    projectId,
    ...(temporaryWorkspaceRoot ? { temporaryWorkspaceRoot } : {}),
    ...(advanced ? { advanced, requestId } : {})
  };
  // A catalog poll may expose the committed Task before this POST returns.
  if (submission) associateSubmission(submission, taskId);
  const task = await api("/api/tasks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  assertTaskCreationReady(task, advanced);
  if (submission && task.taskId !== taskId) associateSubmission(submission, task.taskId);
  const foreground =
    state.selected === sourceTask &&
    (state.selectedProjectId ?? null) === projectId &&
    composerSession.currentToken === sourceToken &&
    (workbenchController.host?.navigationToken ?? 0) === sourceNavigation;
  composerSession.transfer(task.taskId, sourceKey, sourceToken, sourceDraft, { background: !foreground });
  if (!state.tasks.some((item) => item.taskId === task.taskId)) state.tasks.unshift(task);
  projectController.addTask(task);
  // The request owns its original draft; a late response must not undo navigation.
  if (!foreground || composerSession.currentKey !== task.taskId) {
    renderConversationList();
    return task.taskId;
  }
  state.selected = task.taskId;
  state.composingNew = false;
  state.detail = { task, messages: [] };
  state.localMessages = [];
  state.selectedAgent = null;
  state.previewPath = null;
  state.artifactDrawerOpen = false;
  state.openFiles = [];
  state.artifactCache.clear();
  state.viewerTaskId = task.taskId;
  // The draft became this conversation, so its placeholder tab gives way to the
  // real one rather than sitting beside it.
  workbenchController.host?.dropDraft();
  // A document from another conversation can still be in front when creation
  // came from its binding button. Leave that view before refreshing, or its
  // owner would select the old conversation while opening the new one's tab.
  void workbenchController.host?.showConversation();
  void enterConversation(task.taskId);
  state.workspacePath = task.executionWorkspaceRoot || task.storageRoot || state.workspaceRoot;
  renderConversationList();
  // Clear the previous conversation's application binding immediately. Reading
  // the global strip must not hold up this conversation's first message.
  workbenchController.syncBindingFromTabs();
  void refreshTabs();
  return task.taskId;
}

/** Send to the running task's steering or follow-up queue, preserving draft ownership. */
async function interject(taskId, text, delivery = "followUp") {
  const draft = submissionDraft();
  const stopEpoch = stopEpochs.get(taskId) || 0;
  const model = state.model || state.defaultModel || undefined;
  const savedUsers = (state.detail?.messages || []).filter((message) => message.role === "user").length;
  const submission = beginSubmission(taskId);
  updateSendButton();
  try {
    let result;
    try {
      result = await api(`/api/tasks/${encodeURIComponent(taskId)}/interject`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: text,
          delivery,
          attachmentIds: uploadedFileIds(JSON.parse(draft.attachments))
        })
      });
    } catch (error) {
      // A finished turn accepts the original complete message as a new run.
      // Neither navigation nor further typing may change its destination/input.
      if (error.status !== 409 || !/没有正在运行/.test(error.message)) throw error;
      // An explicit stop supersedes this request, even after cancellation settles.
      if (isTaskStopping(taskId) || (stopEpochs.get(taskId) || 0) !== stopEpoch) {
        showToast(ui("补充内容未发送，草稿已保留"));
        return;
      }
      await launchPrompt(taskId, text, {
        submission,
        model,
        thinkingLevel: state.thinkingLevel || undefined,
        resume: false,
        savedUsers,
        attachmentIds: uploadedFileIds(JSON.parse(draft.attachments))
      });
      clearSubmittedDraft(taskId, draft);
      await refresh();
      return;
    }
    clearSubmittedDraft(taskId, draft);
    if (state.selected === taskId) {
      state.localMessages = [
        ...state.localMessages,
        {
          role: "user",
          content: text,
          taskId,
          interjected: true,
          delivery,
          pending: delivery === "followUp",
          id: result.messageId,
          timestamp: Date.now()
        }
      ];
      renderAll();
    }
  } catch (error) {
    showToast(ui`补充失败：${requestErrorMessage(error)}`);
  } finally {
    finishSubmission(submission);
    updateSendButton();
  }
}

function currentSubmission() {
  return (
    (state.selected && sending.get(`task:${state.selected}`)) ||
    sending.get(`draft:${composerSession.currentDraftIdentity}`)
  );
}

function beginSubmission(taskId = state.selected) {
  const submission = { keys: new Set(), launching: false };
  const draftKey = `draft:${composerSession.currentDraftIdentity}`;
  submission.keys.add(draftKey);
  sending.set(draftKey, submission);
  if (taskId) associateSubmission(submission, taskId);
  return submission;
}

function associateSubmission(submission, taskId) {
  const key = `task:${taskId}`;
  submission.keys.add(key);
  sending.set(key, submission);
}

function finishSubmission(submission) {
  for (const key of submission.keys) if (sending.get(key) === submission) sending.delete(key);
}

function submissionDraft() {
  return {
    input: $("#composer-input").value,
    attachments: JSON.stringify(state.attachments),
    token: composerSession.currentToken,
    focusedSend: document.activeElement === $("#send-button")
  };
}

function clearSubmittedDraft(taskId, draft) {
  const input = $("#composer-input");
  if (
    state.selected === taskId &&
    composerSession.currentToken === draft.token &&
    input.value === draft.input &&
    JSON.stringify(state.attachments) === draft.attachments
  ) {
    input.value = "";
    clearAttachments();
    composerSession.save();
    if (
      draft.focusedSend &&
      document.activeElement === document.body &&
      input.getClientRects().length &&
      $("#human-questions").hidden
    )
      input.focus({ preventScroll: true });
  }
}

async function launchPrompt(
  taskId,
  prompt,
  { model, thinkingLevel, resume, retryRequestId, savedUsers, attachmentIds = [], submission, body }
) {
  if (submission) submission.launching = true;
  let optimisticMessage;
  if (state.selected === taskId && prompt) {
    optimisticMessage = { role: "user", content: prompt, taskId, savedUsers };
    state.localMessages = [...state.localMessages, optimisticMessage];
    state.submittingTaskId = taskId;
    renderAll();
  }
  try {
    const run = await api(`/api/tasks/${encodeURIComponent(taskId)}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt, body, resume, model, thinkingLevel, attachmentIds, retryRequestId })
    });
    if (run.model) {
      state.modelByTask.set(taskId, run.model);
      if (state.selected === taskId) {
        state.model = run.model;
        setModelLabel(run.model);
      }
    }
    if (state.selected === taskId) {
      const detail = state.detail?.task?.taskId === taskId ? state.detail : {};
      state.detail = {
        ...detail,
        task: { ...detail.task, taskId, activeRunId: run.runId, status: "running" },
        runtime: { ...detail.runtime, active: true }
      };
      renderAll();
      connectEventStream(taskId);
    }
    return run;
  } catch (error) {
    state.localMessages = state.localMessages.filter((message) => message !== optimisticMessage);
    throw error;
  }
}

function isTaskStopping(taskId = state.selected) {
  return Boolean(
    stoppingTasks.has(taskId) || (state.detail?.task?.taskId === taskId && state.detail?.runtime?.stopping)
  );
}

function updateSendButton() {
  messageEdit.sync();
  voiceInput.syncContext();
  const pendingSubmission = currentSubmission();
  const isSending = Boolean(pendingSubmission);
  state.submittingTaskId = pendingSubmission?.launching ? state.selected : null;
  // While working, new messages wait in the queue and can be promoted explicitly.
  const running = Boolean(state.detail?.task?.taskId === state.selected && state.detail?.runtime?.active);
  const stopping = isTaskStopping();
  const hasDraft = Boolean($("#composer-input").value.trim() || state.attachments.length);
  const showStop = stopping || (running && !hasDraft);
  renderMessageQueue($("#queued-messages"), {
    taskId: state.selected,
    messages:
      state.detail?.task?.taskId === state.selected
        ? [...(state.detail.messages || []), ...state.localMessages]
        : [],
    running,
    promoting: promotingMessages,
    disabled: !state.online || stopping,
    cancel: (taskId, messageId) => promoteQueuedMessage(taskId, messageId, "cancel"),
    promote: promoteQueuedMessage
  });
  const connecting = workbenchController.connecting;
  $("#send-button").hidden = showStop;
  $("#send-button").disabled = isSending || readingAttachments || connecting || stopping || !state.online;
  $("#stop-button").hidden = !showStop;
  $("#stop-button").disabled = stopping;
  $("#stop-button").setAttribute("aria-busy", String(stopping));
  $("#stop-button").setAttribute("aria-label", stopping ? ui("正在停止任务") : ui("停止任务"));
  $("#stop-button").title = stopping ? ui("正在停止任务…") : ui("停止任务");
  $("#model-setup-button").hidden = state.modelConfigured !== false;
  $("#send-button").title = connecting
    ? ui("正在关联文件…")
    : isSending
      ? ui("正在发送…")
      : readingAttachments
        ? ui("正在读取附件…")
        : running
          ? ui("排队发送（当前任务结束后处理）")
          : ui("发送（Enter）");
  $("#send-button").setAttribute("aria-label", running ? ui("排队发送") : ui("发送"));
  if (composerSession.editing) {
    $("#send-button").title = ui("请先保存或取消正在编辑的消息");
    $("#send-button").disabled = true;
  }
}

async function promoteQueuedMessage(taskId, messageId, action = "steer") {
  const key = `${taskId}:${messageId}`;
  if (promotingMessages.has(key)) return;
  promotingMessages.add(key);
  updateSendButton();
  try {
    const result = await api(
      `/api/tasks/${encodeURIComponent(taskId)}/interject/${encodeURIComponent(messageId)}/${action}`,
      {
        method: "POST"
      }
    );
    if (state.selected === taskId) {
      if (action === "cancel") {
        state.localMessages = state.localMessages.filter((message) => message.id !== messageId);
        if (state.detail?.messages)
          state.detail.messages = state.detail.messages.filter((message) => message.id !== messageId);
      } else {
        for (const message of [...(state.detail?.messages || []), ...state.localMessages])
          if (message.id === messageId) Object.assign(message, { delivery: "steer", pending: false });
      }
      if (result.status === "running") connectEventStream(taskId);
      renderAll();
    }
  } catch (error) {
    showToast(requestErrorMessage(error));
  } finally {
    promotingMessages.delete(key);
    if (state.selected === taskId) await loadDetail(taskId);
    updateSendButton();
  }
}

async function submitMessageEdit() {
  if (
    !composerSession.editing ||
    currentSubmission() ||
    readingAttachments ||
    workbenchController.connecting ||
    !state.online ||
    isTaskStopping()
  )
    return;
  const submission = beginSubmission();
  updateSendButton();
  try {
    await messageEdit.submit();
  } finally {
    finishSubmission(submission);
    renderAll();
    updateSendButton();
  }
}

async function sendMessage() {
  if (!$("#human-questions").hidden) return;
  const input = $("#composer-input");
  const text = input.value.trim() || (state.attachments.length ? ui("请查看这些附件。") : "");
  if (!text) return;
  if (currentSubmission() || readingAttachments || workbenchController.connecting || !state.online) return;
  if (isTaskStopping()) return;
  if (composerSession.editing) {
    return showToast(ui("请先保存或取消正在编辑的消息，底部草稿会保留。"));
  }
  if (state.modelConfigured === false) return void modelSettings.open();
  // Running input waits for the current work to end unless the user promotes it.
  if (state.detail?.task?.taskId === state.selected && state.detail?.runtime?.active && state.selected) {
    try {
      return interject(state.selected, composePrompt(text, state.attachments));
    } catch (error) {
      showToast(error.message);
      return;
    }
  }
  const draft = submissionDraft();
  const submission = beginSubmission();
  updateSendButton();
  const selectedTask = state.selected;
  const detail = state.detail?.task?.taskId === selectedTask ? state.detail : null;
  const runOptions = {
    submission,
    body: draft.input,
    attachmentIds: uploadedFileIds(JSON.parse(draft.attachments)),
    resume: detail?.task?.status === "waiting",
    model: state.model || state.defaultModel || undefined,
    thinkingLevel: state.thinkingLevel || undefined,
    savedUsers: (detail?.messages || []).filter((message) => message.role === "user").length
  };
  let prompt;
  try {
    prompt = composePrompt(text, state.attachments);
  } catch (error) {
    finishSubmission(submission);
    updateSendButton();
    showToast(error.message);
    return;
  }
  try {
    const taskId = selectedTask || (await createTask(text, undefined, submission));
    associateSubmission(submission, taskId);
    await launchPrompt(taskId, prompt, runOptions);
    clearSubmittedDraft(taskId, draft);
    await refresh();
  } catch (error) {
    showToast(ui`发送失败：${requestErrorMessage(error)}`);
  } finally {
    finishSubmission(submission);
    renderAll();
    updateSendButton();
  }
}

async function retryFailedRequest(taskId) {
  const detail = state.detail?.task?.taskId === taskId ? state.detail : null;
  if (
    !taskId ||
    state.selected !== taskId ||
    !detail ||
    detail.runtime?.active ||
    ["completed", "cancelled"].includes(detail.task.status) ||
    !$("#human-questions").hidden ||
    currentSubmission() ||
    readingAttachments ||
    workbenchController.connecting ||
    !state.online
  )
    return;
  if (state.modelConfigured === false) return void modelSettings.open();
  if (detail.retryRequestUnavailable) {
    showToast(ui("原始模型请求的重试记录不可用，已有历史和草稿已保留。请恢复工作区备份或主动发送新消息。"));
    return;
  }
  // The exact request identity is independent of the next unsent message.
  const runOptions = {
    resume: true,
    retryRequestId: detail.retryRequest?.requestId,
    savedUsers: (detail.messages || []).filter((message) => message.role === "user").length
  };
  const recoveryFocus = document.activeElement?.hasAttribute?.("data-retry-request");
  const navigation = composerSession.currentToken;
  let rejected = false;
  composerSession.save();
  const submission = beginSubmission(taskId);
  runOptions.submission = submission;
  updateSendButton();
  try {
    await launchPrompt(taskId, undefined, runOptions);
    await refresh();
  } catch (error) {
    rejected = true;
    const classified = requestErrorMessage(error);
    showToast(
      ui`重试未能启动：${error.code === "main_retry_context_changed" || error.code === "main_retry_snapshot_invalid" ? error.message : classified !== error.message ? classified : ui("已有内容和草稿已保留，请检查连接后重试。")}`
    );
  } finally {
    finishSubmission(submission);
    renderAll();
    updateSendButton();
    if (
      rejected &&
      recoveryFocus &&
      state.selected === taskId &&
      composerSession.currentToken === navigation &&
      document.activeElement === document.body
    )
      $("#conversation [data-retry-request]")?.focus({ preventScroll: true });
  }
}

setInterval(() => {
  const timer = $("[data-run-elapsed]");
  if (timer && state.detail?.statistics?.active)
    timer.textContent = formatRunDuration(runElapsed(state.detail.statistics));
}, 1000);
composerSession.activate(state.selected, { projectId: state.selectedProjectId });
// Opening a conversation link is a navigation choice. Reserve it before the
// first tab poll can restore a different conversation or independent editor.
if (initialConversationTaskId) linkedConversationNavigation = workbenchController.captureNavigation();
void loadModels();
// Reserve initial navigation before starting reads that can restore a tab.
// Automatic reads pause while hidden; explicit actions still refresh directly.
createVisiblePoll({ run: () => refresh({ poll: true }), intervalMs: 3500, immediate: true });
// List metadata supplies immediate Task version changes. This independent
// fallback catches external history/job changes even without a Task version bump.
createVisiblePoll({
  run: () => {
    if (state.selected) {
      connectEventStream(state.selected);
      return loadDetail(state.selected, { poll: true });
    }
  },
  intervalMs: () =>
    connection.isStreaming(state.selected) ? 30000 : state.detail?.runtime?.active ? 3500 : 15000
});
createVisiblePoll({ run: () => refreshTabs({ poll: true }), intervalMs: 3500, immediate: true });

async function prepareInterfaceClose() {
  const documentsSaved = (await workbenchController.host?.prepareClose()) ?? true;
  if (readingAttachments) {
    showToast(ui("附件仍在读取，请稍候再关闭窗口或更新模型连接"));
    return false;
  }
  const repliesSaved = humanQuestions.flushDrafts();
  if (!repliesSaved) showToast(ui("人工回复草稿暂时无法保存，请保留当前窗口并稍后重试"));
  const composerSaved = composerSession.prepareClose();
  return documentsSaved && repliesSaved && composerSaved;
}
window.bookmanDesktop?.onPrepareClose(prepareInterfaceClose);
installLanguageSettings({ prepareClose: prepareInterfaceClose, storage: draftStorage });
installDesktopUpdates({ overview: settingsOverview });
const componentSettings = installComponentSettings({ overview: settingsOverview });
installComponentPreparation({ open: (id) => componentSettings?.open(id), showToast });
const modelSettings = installDesktopSettings({
  overview: settingsOverview,
  showToast,
  onSaved: () => {
    state.modelByTask.clear();
    state.model = null;
    void loadModels().then(() => refresh());
    void subagentSettings.refresh();
  }
});
$("#model-setup-button").addEventListener("click", () => void modelSettings.open());
const subagentSettings = installSubagentSettings({
  request: api,
  openModelSettings: modelSettings.open,
  showTeam: () => {
    document.body.classList.remove("output-collapsed");
    renderAgentRoom();
    renderRightPanel();
  }
});
installScienceSettings({ overview: settingsOverview, showToast });
installUserMemorySettings({ overview: settingsOverview, showToast });
