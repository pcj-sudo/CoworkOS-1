import { normalizeTaskTitleHistory, type TitleHistoryEntry } from "../domain/task-title.js";

/** Exact inclusive parent-title cut recorded when an independent workspace task is created. */
export interface TaskTitleFork {
  parentTaskId: string;
  atEntryId: string;
  kind: "workspace";
  createdAt: string;
}

/** Read-only metadata supplied by the workspace resolver; loading never starts a Run. */
export interface TaskTitleSnapshot {
  taskId: string;
  createdAt: string;
  titleHistory?: readonly TitleHistoryEntry[];
  titleFork?: TaskTitleFork;
}

export interface TaskTitleBranch {
  taskId: string;
  branchId: string;
  createdAt: string;
  fork: TaskTitleFork | null;
  entries: Array<TitleHistoryEntry & { id: string; inherited: boolean }>;
}

export interface TaskTitleLineage {
  branches: TaskTitleBranch[];
  incomplete?: boolean;
}

export interface TaskTitleLineageResolver {
  /** Only these authorized task identities may be loaded or returned. */
  accessibleTaskIds: readonly string[];
  load(taskId: string): Promise<TaskTitleSnapshot>;
}

/**
 * Read all accessible connected title branches, including archived tasks, without activation.
 * Missing authorized records or source cuts are explicit incomplete results. Denied identities
 * are never returned, even in fork references; names and timestamps never imply parentage.
 */
export async function readTaskTitleLineage(
  taskId: string,
  resolver: TaskTitleLineageResolver,
  signal?: AbortSignal
): Promise<TaskTitleLineage> {
  const accessible = new Set(resolver.accessibleTaskIds);
  if (!accessible.has(taskId)) throw new Error("会话标题历史不可用");
  const snapshots = new Map<string, TaskTitleSnapshot>();
  let incomplete = false;
  for (const id of accessible) {
    signal?.throwIfAborted();
    try {
      const snapshot = await resolver.load(id);
      signal?.throwIfAborted();
      if (snapshot.taskId !== id) throw new Error("会话标题历史归属不匹配");
      snapshots.set(id, snapshot);
    } catch (error) {
      signal?.throwIfAborted();
      if (id === taskId) throw error;
      incomplete = true;
    }
  }
  const connected = new Set([taskId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const snapshot of snapshots.values()) {
      const parent = snapshot.titleFork?.parentTaskId;
      if (parent === undefined || !accessible.has(parent)) continue;
      if (!connected.has(snapshot.taskId) && !connected.has(parent)) continue;
      if (!connected.has(snapshot.taskId) || !connected.has(parent)) changed = true;
      connected.add(snapshot.taskId);
      connected.add(parent);
    }
  }
  const branches: TaskTitleBranch[] = [];
  for (const snapshot of snapshots.values()) {
    if (!connected.has(snapshot.taskId)) continue;
    const fork =
      snapshot.titleFork && accessible.has(snapshot.titleFork.parentTaskId)
        ? { ...snapshot.titleFork }
        : null;
    const inheritedIds = new Set<string>();
    if (fork) {
      const parent = snapshots.get(fork.parentTaskId);
      const entries = normalizeTaskTitleHistory(parent?.titleHistory ?? []);
      const cut = entries.findIndex((entry) => entry.id === fork.atEntryId);
      if (!parent || cut < 0) incomplete = true;
      else for (const entry of entries.slice(0, cut + 1)) inheritedIds.add(entry.id);
      // A cycle is corrupt metadata, not an invitation to infer a different source.
      const visited = new Set([snapshot.taskId]);
      let ancestor: string | undefined = fork.parentTaskId;
      while (ancestor !== undefined && accessible.has(ancestor)) {
        if (visited.has(ancestor)) {
          incomplete = true;
          break;
        }
        visited.add(ancestor);
        ancestor = snapshots.get(ancestor)?.titleFork?.parentTaskId;
      }
    }
    branches.push({
      taskId: snapshot.taskId,
      branchId: snapshot.taskId,
      createdAt: snapshot.createdAt,
      fork,
      entries: normalizeTaskTitleHistory(snapshot.titleHistory ?? [])
        .map((entry) => ({
          ...entry,
          inherited: inheritedIds.has(entry.id)
        }))
        .sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt))
    });
  }
  signal?.throwIfAborted();
  return {
    branches: branches.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.taskId.localeCompare(b.taskId)
    ),
    ...(incomplete ? { incomplete: true } : {})
  };
}
