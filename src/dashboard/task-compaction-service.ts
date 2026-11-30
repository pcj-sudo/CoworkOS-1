import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withFileLock } from "../storage/file-lock.js";
import {
  compactExplicitSource,
  compactionHash,
  type CompactionSource
} from "../runtime/session-import/explicit-compaction.js";
import { readConstructedTaskContext } from "../runtime/task-context-construction.js";
import type { TaskCreationPorts } from "./task-creation-service.js";
import { HttpError } from "./http.js";
import type { TaskLocation } from "./workspace-directory.js";

export interface TaskCompactionPorts {
  directory: TaskCreationPorts["directory"];
  model: TaskCreationPorts["model"];
  /** Must reject live runs, leases, sleep/wait and background jobs. */
  withIdleProjectTasks: NonNullable<TaskCreationPorts["withIdleProjectTasks"]>;
  /** Imported multimodal sources require a verified cold-prefix projection. */
  readSource: (location: TaskLocation) => Promise<CompactionSource>;
}
export interface TaskCompactionRequest {
  taskId: string;
  requestId: string;
  confirmLossy: true;
}
interface Journal {
  allocationId: string;
  signature: string;
  sourceTaskId: string;
  taskId: string;
  source: CompactionSource;
  sha256: string;
  projectId: string;
  executionWorkspaceRoot: string;
  created?: boolean;
  ready?: boolean;
}
async function readOptional<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
async function atomic(file: string, value: unknown) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  await rename(temporary, file);
}

/** Creates only an independent prepared task. Never starts a Run, copies a
 * workspace or writes source metadata/session/archive. Explicit retry retains
 * the original immutable capture even when the source has since changed. */
export function createTaskCompactionService(ports: TaskCompactionPorts) {
  return {
    async create(sourceTaskId: string, request: TaskCompactionRequest) {
      if (request.confirmLossy !== true) throw new HttpError(400, "必须明确确认有损压缩；原始会话将保留");
      if (
        ![sourceTaskId, request.taskId].every(
          (id) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id) && id !== ".."
        ) ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(request.requestId) ||
        sourceTaskId === request.taskId
      )
        throw new HttpError(400, "无效的压缩副本身份");
      const root = join(dirname(ports.directory.projectCatalog.filePath), "task-compactions");
      await mkdir(root, { recursive: true });
      const identity = compactionHash(request.requestId);
      const operation = join(root, `${identity}.json`);
      const owner = join(root, `task-${compactionHash(request.taskId)}.json`);
      const signature = compactionHash(JSON.stringify({ sourceTaskId, ...request }));
      return withFileLock(
        owner,
        () =>
          withFileLock(
            operation,
            async () => {
              let journal = await readOptional<Journal>(operation);
              const allocation = await readOptional<{ signature: string }>(owner);
              if (
                (journal && journal.signature !== signature) ||
                (allocation && allocation.signature !== signature)
              )
                throw new HttpError(409, "请求或任务身份已用于其他压缩请求");
              if (!allocation) {
                if (!journal) {
                  try {
                    await ports.directory.locateTask(request.taskId);
                    throw new HttpError(409, "目标任务已存在");
                  } catch (error) {
                    if (!(error instanceof Error) || !error.message.startsWith("unknown task:")) throw error;
                  }
                }
                await atomic(owner, { signature });
              }
              if (!journal) {
                // Capture under authoritative admission, then release admission before
                // any provider request. Never hold source idle locks during compression.
                journal = await ports.withIdleProjectTasks([sourceTaskId], async () => {
                  const location = await ports.directory.locateTask(sourceTaskId);
                  if (!["created", "failed", "completed", "cancelled"].includes(location.task.status))
                    throw new HttpError(409, "来源会话仍在运行或等待，请先停止");
                  const source = await ports.readSource(location);
                  const capture: Journal = {
                    allocationId: randomUUID(),
                    signature,
                    sourceTaskId,
                    taskId: request.taskId,
                    source,
                    sha256: compactionHash(JSON.stringify(source)),
                    projectId: location.projectId,
                    executionWorkspaceRoot: location.task.executionWorkspaceRoot ?? location.projectDirectory
                  };
                  await atomic(operation, capture);
                  return capture;
                });
              }
              if (
                typeof journal.allocationId !== "string" ||
                !/^[a-f0-9-]{36}$/.test(journal.allocationId) ||
                journal.sha256 !== compactionHash(JSON.stringify(journal.source)) ||
                journal.taskId !== request.taskId ||
                journal.sourceTaskId !== sourceTaskId ||
                journal.projectId !== journal.source.projectId
              )
                throw new HttpError(409, "压缩来源快照损坏；不会重新捕获或截断");
              let recoveryTarget: TaskLocation | undefined;
              if (journal.created || journal.ready)
                recoveryTarget = await ports.directory.locateTask(request.taskId);
              if (journal.ready || recoveryTarget?.task.contextPreparation?.status === "ready") {
                const location = recoveryTarget!;
                if (
                  location.projectId !== journal.projectId ||
                  location.task.contextPreparation?.status !== "ready"
                )
                  throw new HttpError(409, "压缩副本任务身份或准备状态已变化");
                const snapshot = await readOptional<{ source: CompactionSource; sha256: string }>(
                  join(location.workspaceRoot, request.taskId, "explicit-compaction", "source.json")
                ).catch(() => {
                  throw new HttpError(409, "压缩副本来源快照损坏");
                });
                if (
                  !snapshot ||
                  snapshot.sha256 !== journal.sha256 ||
                  compactionHash(JSON.stringify(snapshot.source)) !== journal.sha256
                )
                  throw new HttpError(409, "压缩副本来源快照损坏");
                const prepared = await readConstructedTaskContext(
                  join(location.workspaceRoot, request.taskId)
                ).catch(() => {
                  throw new HttpError(409, "压缩副本上下文损坏");
                });
                if (!prepared || prepared.contextId !== location.task.contextPreparation?.contextId)
                  throw new HttpError(409, "压缩副本上下文损坏");
                if (!journal.ready) {
                  journal.ready = true;
                  await atomic(operation, journal);
                }
                return ports.directory.taskListItem(location);
              }
              if (!journal.created) {
                let existing: TaskLocation | undefined;
                try {
                  existing = await ports.directory.locateTask(request.taskId);
                } catch (error) {
                  if (!(error instanceof Error) || !error.message.startsWith("unknown task:")) throw error;
                }
                if (
                  existing &&
                  (existing.projectId !== journal.projectId ||
                    existing.task.contextPreparation?.status !== "preparing" ||
                    existing.task.contextPreparation?.contextId !== journal.allocationId)
                )
                  throw new HttpError(409, "目标任务身份冲突");
                if (!existing)
                  await ports.directory.createProjectTask(request.taskId, journal.projectId, {
                    goal: `继续来源会话 ${sourceTaskId}（有损压缩副本）`,
                    contextPreparation: { status: "preparing", contextId: journal.allocationId }
                  });
                const target = await ports.directory.locateTask(request.taskId);
                await target.store.updateTask(
                  request.taskId,
                  { executionWorkspaceRoot: journal.executionWorkspaceRoot },
                  { preserveUpdatedAt: true }
                );
                journal.created = true;
                await atomic(operation, journal);
              }
              const target = await ports.directory.locateTask(request.taskId);
              const taskRoot = join(target.workspaceRoot, request.taskId);
              const captured = journal;
              // Re-admit a retry's destination independently of source capture.
              // Busy admission errors must not rewrite destination metadata.
              await ports.withIdleProjectTasks([request.taskId], async () => {
                const current = await ports.directory.locateTask(request.taskId);
                if (
                  !["created", "failed", "completed", "cancelled"].includes(current.task.status) ||
                  current.projectId !== captured.projectId ||
                  current.task.contextPreparation?.status === "ready"
                )
                  throw new HttpError(409, "压缩副本正在运行或身份已变化；不会重置准备状态");
                const snapshotRoot = join(taskRoot, "explicit-compaction");
                await mkdir(snapshotRoot, { recursive: true });
                const snapshotFile = join(snapshotRoot, "source.json");
                const snapshot = await readOptional<{ source: CompactionSource; sha256: string }>(
                  snapshotFile
                ).catch(() => {
                  throw new HttpError(409, "压缩副本来源快照损坏");
                });
                if (
                  snapshot &&
                  (snapshot.sha256 !== captured.sha256 ||
                    compactionHash(JSON.stringify(snapshot.source)) !== captured.sha256)
                )
                  throw new HttpError(409, "压缩副本来源快照损坏");
                if (!snapshot)
                  await atomic(snapshotFile, { source: captured.source, sha256: captured.sha256 });
                await current.store.updateTask(
                  request.taskId,
                  { contextPreparation: { status: "preparing", contextId: captured.allocationId } },
                  { preserveUpdatedAt: true }
                );
              });
              let preparedSuccessfully = false;
              try {
                const prepared = await compactExplicitSource({
                  taskRoot,
                  source: journal.source,
                  model: await ports.model()
                });
                await ports.withIdleProjectTasks([request.taskId], async () => {
                  const current = await ports.directory.locateTask(request.taskId);
                  if (
                    !["created", "failed", "completed", "cancelled"].includes(current.task.status) ||
                    current.task.contextPreparation?.status === "ready"
                  )
                    throw new HttpError(409, "压缩副本正在运行或准备状态已变化");
                  await current.store.updateTask(
                    request.taskId,
                    { contextPreparation: { status: "ready", contextId: prepared.contextId } },
                    { preserveUpdatedAt: true }
                  );
                });
                preparedSuccessfully = true;
              } catch {
                await ports.withIdleProjectTasks([request.taskId], async () => {
                  const current = await ports.directory.locateTask(request.taskId);
                  if (
                    !["created", "failed", "completed", "cancelled"].includes(current.task.status) ||
                    current.task.contextPreparation?.status === "ready"
                  )
                    throw new HttpError(409, "压缩副本正在运行或已准备完成；不会重置状态");
                  await current.store.updateTask(
                    request.taskId,
                    {
                      contextPreparation: {
                        status: "failed",
                        error: "压缩副本准备失败，请重试；原始会话与完整快照已保留。"
                      }
                    },
                    { preserveUpdatedAt: true }
                  );
                });
              }
              if (preparedSuccessfully) {
                journal.ready = true;
                await atomic(operation, journal);
              }
              return ports.directory.taskListItem(await ports.directory.locateTask(request.taskId));
            },
            { recoverDeadOwner: true, timeoutMs: 2_000_000 }
          ),
        { recoverDeadOwner: true, timeoutMs: 2_000_000 }
      );
    }
  };
}
export type TaskCompactionService = ReturnType<typeof createTaskCompactionService>;
