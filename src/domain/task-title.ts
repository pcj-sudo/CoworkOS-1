import type { TaskRecord } from "./types.js";

export const TITLE_UNDO_MS = 120_000;
export interface TitleChange {
  id: string;
  previousTitle?: string;
  title: string;
  createdAt: string;
  expiresAt: string;
  queryId?: string;
}
export interface TitleHistoryEntry {
  title: string;
  effectiveAt: string;
  /** Stable within the task, including copies inherited by a workspace fork. */
  id?: string;
  /** Human query that proposed this title; absent on older records and manual names. */
  queryId?: string;
}

/** Materialize the initial displayed name once, before the first automatic proposal. */
export function initializeTaskTitle(task: {
  title?: string;
  goal?: string;
  taskId?: string;
  createdAt: string;
  titleHistory?: TitleHistoryEntry[];
}): TitleHistoryEntry[] {
  if (task.titleHistory !== undefined) return task.titleHistory;
  const title =
    task.title ||
    String(task.goal || task.taskId || "新的对话")
      .split("\n")[0]
      .slice(0, 48);
  return [{ id: "initial", title, effectiveAt: task.createdAt }];
}

/** Supply deterministic identities for older entries without guessing branch relationships. */
export function normalizeTaskTitleHistory(
  history: readonly TitleHistoryEntry[]
): Array<TitleHistoryEntry & { id: string }> {
  return history.map((entry, index) => ({
    ...entry,
    id: entry.id ?? `legacy:${index}:${entry.effectiveAt}`
  }));
}
export type TitleAction =
  | { kind: "begin"; requestId: string; runId: string }
  | { kind: "suggest"; requestId: string; runId: string; title: string; queryId?: string }
  | { kind: "undo"; changeId: string };

/** Expiry is derived from the persisted deadline, including after an offline restart. */
export function settleTaskTitle<T extends Pick<TaskRecord, "title" | "titleChange" | "titleHistory">>(
  task: T,
  time = Date.now()
): T {
  const pending = task.titleChange;
  if (!pending || Date.parse(pending.expiresAt) > time) return task;
  return {
    ...task,
    titleChange: undefined,
    titleHistory: [
      ...(task.titleHistory ?? []),
      {
        id: pending.id,
        title: pending.title,
        effectiveAt: pending.expiresAt,
        ...(pending.queryId ? { queryId: pending.queryId } : {})
      }
    ]
  };
}

export function applyTitleAction(
  task: TaskRecord,
  action: TitleAction,
  time = Date.now()
): Partial<TaskRecord> {
  const timestamp = new Date(time).toISOString();
  if (action.kind === "begin") {
    if (task.activeRunId !== action.runId) return {};
    return { titleRequestId: action.requestId };
  }
  if (action.kind === "undo") {
    if (
      !task.titleChange ||
      task.titleChange.id !== action.changeId ||
      Date.parse(task.titleChange.expiresAt) <= time
    )
      throw new Error("标题更改已生效或已变化，无法撤回");
    return { title: task.titleChange.previousTitle, titleChange: undefined, titleRequestId: undefined };
  }
  if (task.activeRunId !== action.runId || task.titleRequestId !== action.requestId) return {};
  const title = action.title.trim();
  if (!title || title === "NA" || title === task.title || title.length > 100 || /[\0\r\n]/.test(title))
    return {};
  // Replacing a pending suggestion must not commit it or lose the undo baseline.
  const previousTitle = task.titleChange ? task.titleChange.previousTitle : task.title;
  const history = initializeTaskTitle({ ...task, title: previousTitle });
  return {
    title,
    titleHistory: history,
    titleChange: {
      id: action.requestId,
      previousTitle,
      title,
      createdAt: timestamp,
      expiresAt: new Date(time + TITLE_UNDO_MS).toISOString(),
      ...(action.queryId ? { queryId: action.queryId } : {})
    }
  };
}
