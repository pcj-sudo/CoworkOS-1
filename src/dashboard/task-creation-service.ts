import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile, rename, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { projectExecutionIsAlive } from "../workspace/project-execution.js";
import { mainIsAlive, readHeartbeat } from "../runtime/main-heartbeat.js";
import { readSleep } from "../runtime/main-sleep.js";
import { listJobs } from "../tools/jobs.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { contentText } from "@earendil-works/pi-ai";
import { withFileLock } from "../storage/file-lock.js";
import { forkWorkspace } from "../workspace/workspace-fork.js";
import { initializeTaskTitle, normalizeTaskTitleHistory } from "../domain/task-title.js";
import {
  constructTaskContext,
  readConstructedTaskContext,
  type TaskContextConstructionOptions,
  type TaskContextSource
} from "../runtime/task-context-construction.js";
import { validateMainSessionPath, readMainSessionSelection } from "../runtime/main-session-selection.js";
import type { createWorkspaceDirectory } from "./workspace-directory.js";
import { HttpError } from "./http.js";

export interface TaskCreationRequest {
  taskId: string;
  projectId: string;
  goal: string;
  requestId?: string;
  advanced: {
    parentTaskId?: string;
    workspaceFork?: boolean;
    context?: { sourceTaskIds: string[]; description?: string };
  };
}
export interface TaskCreationPorts {
  directory: ReturnType<typeof createWorkspaceDirectory>;
  forkDirectory: string;
  /** Dashboard supplies its authoritative active-run/background-work admission. */
  withIdleProjectTasks?: <T>(taskIds: string[], action: () => Promise<T>) => Promise<T>;
  model: () => Promise<Pick<TaskContextConstructionOptions, "model" | "streams" | "options">>;
}

/** Read only selected Pi branch messages, not repeated runtime token logs. */
export async function readTaskContextSource(
  location: Awaited<ReturnType<TaskCreationPorts["directory"]["locateTask"]>>
): Promise<TaskContextSource> {
  const selected = await readMainSessionSelection(location.workspaceRoot, location.task.taskId);
  let file = selected?.sessionFile;
  if (!file) {
    const directory = join(location.workspaceRoot, location.task.taskId, "sessions", "main", "pi");
    const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const candidates = files.filter((name) => name.endsWith(".jsonl")).sort();
    if (candidates.length) file = join(directory, candidates.at(-1)!);
  }
  if (!file) throw new HttpError(400, "选中的会话还没有可读取的消息");
  await validateMainSessionPath(location.workspaceRoot, location.task.taskId, file);
  const session = SessionManager.open(file);
  const branch = session.getBranch();
  const messages = branch.flatMap((entry) => {
    if (entry.type === "compaction") return [{ entryId: entry.id, role: "summary", text: entry.summary }];
    if (entry.type === "custom_message") {
      if (entry.customType !== "cowork-user-message") return [];
      return [
        {
          entryId: entry.id,
          role: "user",
          text: typeof entry.content === "string" ? entry.content : contentText(entry.content)
        }
      ];
    }
    if (entry.type !== "message" || !["user", "assistant", "toolResult"].includes(entry.message.role))
      return [];
    const message = entry.message;
    if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return [];
    const text = typeof message.content === "string" ? message.content : contentText(message.content);
    return [
      {
        entryId: entry.id,
        role: message.role,
        text:
          message.role === "toolResult"
            ? JSON.stringify({ toolName: message.toolName, toolCallId: message.toolCallId, text })
            : text
      }
    ];
  });
  return {
    taskId: location.task.taskId,
    projectId: location.projectId,
    revision: branch.at(-1)?.id ?? "empty",
    content: JSON.stringify(messages)
  };
}

/** Serializes retries by request identity; failures retain the created Task and
 * independent workspace. Calling again with the same request resumes preparation. */
export function createTaskCreationService(ports: TaskCreationPorts) {
  return {
    async create(request: TaskCreationRequest) {
      const project = await ports.directory.applicationProjectForId(request.projectId);
      if (!project) throw new HttpError(400, "请选择有效项目");
      const selected = request.advanced.context?.sourceTaskIds ?? [];
      const sourceLocations: Awaited<ReturnType<TaskCreationPorts["directory"]["locateTask"]>>[] = [];
      for (const sourceId of selected) {
        const location = await ports.directory.locateTask(sourceId);
        if (location.projectId !== project.projectId) throw new HttpError(400, "上下文来源必须属于当前项目");
        sourceLocations.push(location);
      }
      const parent = request.advanced.parentTaskId
        ? await ports.directory.locateTask(request.advanced.parentTaskId)
        : undefined;
      if (parent && parent.projectId !== project.projectId)
        throw new HttpError(400, "父会话必须属于当前项目");
      const operationRoot = join(dirname(ports.directory.projectCatalog.filePath), "task-creations");
      await mkdir(operationRoot, { recursive: true });
      const identity = createHash("sha256")
        .update(request.requestId ?? request.taskId)
        .digest("hex");
      const operation = join(operationRoot, `${identity}.json`);
      const signature = createHash("sha256").update(JSON.stringify(request)).digest("hex");
      // Request identity serializes retries; task identity prevents a different
      // request from adopting the same partially prepared target after a crash.
      const ownerFile = join(
        operationRoot,
        `task-${createHash("sha256").update(request.taskId).digest("hex")}.json`
      );
      return withFileLock(
        ownerFile,
        () =>
          withFileLock(
            operation,
            async () => {
              let journal:
                | {
                    signature: string;
                    taskId: string;
                    created?: boolean;
                    ready?: boolean;
                    fork?: { directory: string; ownerId: string; sourceDirectory: string };
                  }
                | undefined;
              try {
                journal = JSON.parse(await readFile(operation, "utf8"));
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              }
              if (journal && journal.signature !== signature)
                throw new HttpError(409, "创建请求身份已用于其他参数");
              let owner: { identity: string; signature: string; taskId: string } | undefined;
              try {
                owner = JSON.parse(await readFile(ownerFile, "utf8"));
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              }
              if (
                owner &&
                (owner.identity !== identity ||
                  owner.signature !== signature ||
                  owner.taskId !== request.taskId)
              )
                throw new HttpError(409, "任务身份已用于其他创建请求");
              if (!owner) {
                // A pre-existing target without this operation's journal is never
                // crash evidence for this request, even if its state is preparing.
                if (!journal) {
                  let existing = false;
                  try {
                    await ports.directory.locateTask(request.taskId);
                    existing = true;
                  } catch (error) {
                    if (!(error instanceof Error) || !error.message.startsWith("unknown task:")) throw error;
                  }
                  if (existing) throw new HttpError(409, "任务身份已存在");
                }
                const temporary = `${ownerFile}.${randomUUID()}.tmp`;
                await writeFile(temporary, JSON.stringify({ identity, signature, taskId: request.taskId }), {
                  mode: 0o600
                });
                await rename(temporary, ownerFile);
              }
              if (journal?.ready) {
                const ready = await ports.directory.locateTask(journal.taskId);
                if (selected.length || ready.task.contextPreparation?.contextId) {
                  const prepared = await readConstructedTaskContext(
                    join(ready.workspaceRoot, journal.taskId)
                  );
                  if (
                    !prepared ||
                    (ready.task.contextPreparation?.contextId &&
                      prepared.contextId !== ready.task.contextPreparation.contextId)
                  )
                    throw new HttpError(409, "已准备上下文缺失或已变化，请恢复后重试；不会静默重建");
                }
                return ports.directory.taskListItem(ready);
              }
              const commit = async (value: NonNullable<typeof journal>) => {
                const temporary = `${operation}.${randomUUID()}.tmp`;
                await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
                await rename(temporary, operation);
                journal = value;
              };
              if (!journal) await commit({ signature, taskId: request.taskId });
              if (!journal!.created) {
                // Reconcile a crash after task creation but before the operation commit.
                let exists = false;
                try {
                  const current = await ports.directory.locateTask(request.taskId);
                  exists =
                    current.task.projectId === request.projectId &&
                    current.task.contextPreparation?.status === "preparing";
                } catch (error) {
                  if (!(error instanceof Error) || !error.message.startsWith("unknown task:")) throw error;
                }
                if (!exists)
                  await ports.directory.createProjectTask(request.taskId, request.projectId, {
                    goal: request.goal,
                    contextPreparation: { status: "preparing" }
                  });
                await commit({ signature, taskId: request.taskId, created: true });
              }
              const location = await ports.directory.locateTask(request.taskId);
              const taskRoot = join(location.workspaceRoot, request.taskId);
              try {
                await location.store.updateTask(
                  request.taskId,
                  { contextPreparation: { status: "preparing" } },
                  { preserveUpdatedAt: true }
                );
                if (request.advanced.workspaceFork && !location.task.executionWorkspaceRoot) {
                  // Materialize legacy assignments before taking the project lock.
                  await ports.directory.globalTaskPayload();
                  const copied = await ports.directory.withTaskProjectLock(
                    parent?.task.taskId ?? request.taskId,
                    async () => {
                      const currentParent = parent
                        ? await ports.directory.locateTask(parent.task.taskId)
                        : undefined;
                      const currentProject = await ports.directory.applicationProjectForId(request.projectId);
                      if (!currentProject) throw new HttpError(409, "来源项目已变化");
                      const sourceDirectory =
                        journal!.fork?.sourceDirectory ??
                        currentParent?.projectDirectory ??
                        currentProject.projectDirectory;
                      const members = (await ports.directory.globalTaskPayload()).tasks.filter(
                        (task) =>
                          resolve(
                            task.executionWorkspaceRoot ?? task.projectDirectory ?? task.workspaceRoot
                          ) === resolve(sourceDirectory)
                      );
                      for (const member of members) {
                        const source = await ports.directory.locateTask(member.taskId);
                        if (
                          ["running", "waiting", "starting", "cancelling"].includes(source.task.status) ||
                          (await projectExecutionIsAlive(source.workspaceRoot, member.taskId)) ||
                          mainIsAlive(await readHeartbeat(source.workspaceRoot, member.taskId)) ||
                          (await readSleep(source.workspaceRoot, member.taskId))
                        )
                          throw new HttpError(409, "源工作区正在运行，请暂停后复制");
                        const privateAgents = join(
                          source.workspaceRoot,
                          member.taskId,
                          "agents",
                          "subagents"
                        );
                        for (const agent of await readdir(privateAgents).catch(() => [])) {
                          if (
                            (await listJobs({ directory: join(privateAgents, agent, "logs", "jobs") })).some(
                              (job) => job.state === "running"
                            )
                          )
                            throw new HttpError(409, "源工作区存在后台命令，请停止后复制");
                        }
                        const runs = join(source.workspaceRoot, member.taskId, "runs");
                        for (const run of await readdir(runs).catch(() => [])) {
                          const agents = join(runs, run, "agents");
                          for (const agent of [
                            join(agents, "main"),
                            ...(await readdir(join(agents, "subagents")).catch(() => [])).map((name) =>
                              join(agents, "subagents", name)
                            )
                          ]) {
                            if (
                              (await listJobs({ directory: join(agent, "jobs") })).some(
                                (job) => job.state === "running"
                              )
                            )
                              throw new HttpError(409, "源工作区存在后台命令，请停止后复制");
                          }
                        }
                      }
                      await mkdir(ports.forkDirectory, { recursive: true });
                      const forkRoot = await realpath(ports.forkDirectory);
                      if (!journal!.fork)
                        await commit({
                          ...journal!,
                          fork: {
                            directory: join(forkRoot, `${request.taskId}-${randomUUID()}`),
                            ownerId: randomUUID(),
                            sourceDirectory
                          }
                        });
                      const allocation = journal!.fork!;
                      if (
                        resolve(allocation.directory, "..") !== forkRoot ||
                        !allocation.ownerId ||
                        allocation.sourceDirectory !== sourceDirectory
                      )
                        throw new HttpError(409, "工作区分配记录无效");
                      const copy = () =>
                        forkWorkspace({
                          sourceDirectory: allocation.sourceDirectory,
                          destinationDirectory: allocation.directory,
                          recoveryOwner: allocation.ownerId
                        });
                      return ports.withIdleProjectTasks
                        ? ports.withIdleProjectTasks(
                            members.map((task) => task.taskId),
                            copy
                          )
                        : copy();
                    }
                  );
                  const history = parent
                    ? normalizeTaskTitleHistory(initializeTaskTitle(parent.task))
                    : undefined;
                  await location.store.updateTask(
                    request.taskId,
                    {
                      executionWorkspaceRoot: copied.executionWorkspaceRoot,
                      ...(parent && history
                        ? {
                            titleHistory: history,
                            titleFork: {
                              parentTaskId: parent.task.taskId,
                              atEntryId: history.at(-1)!.id,
                              kind: "workspace",
                              createdAt: new Date().toISOString()
                            }
                          }
                        : {})
                    },
                    { preserveUpdatedAt: true }
                  );
                }
                let contextId: string | undefined;
                if (selected.length) {
                  const sources = await Promise.all(sourceLocations.map(readTaskContextSource));
                  const current = await location.store.readTask(request.taskId);
                  const prepared = await constructTaskContext({
                    taskRoot,
                    projectId: request.projectId,
                    sources,
                    goal: request.goal,
                    description: request.advanced.context?.description,
                    executionWorkspaceRoot: current.executionWorkspaceRoot,
                    ...(await ports.model())
                  });
                  contextId = prepared.contextId;
                }
                await location.store.updateTask(
                  request.taskId,
                  { contextPreparation: { status: "ready", ...(contextId ? { contextId } : {}) } },
                  { preserveUpdatedAt: true }
                );
                await commit({ ...journal!, signature, taskId: request.taskId, created: true, ready: true });
              } catch {
                // Provider diagnostics may include credentials; publish only a generic actionable error.
                await location.store.updateTask(
                  request.taskId,
                  {
                    contextPreparation: {
                      status: "failed",
                      error: "任务准备未完成，请重试；已有会话与工作区已保留。"
                    }
                  },
                  { preserveUpdatedAt: true }
                );
              }
              return ports.directory.taskListItem(await ports.directory.locateTask(request.taskId));
            },
            { recoverDeadOwner: true, timeoutMs: 180_000 }
          ),
        { recoverDeadOwner: true, timeoutMs: 180_000 }
      );
    }
  };
}
export type TaskCreationService = ReturnType<typeof createTaskCreationService>;
