import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

export interface MainSessionSelection {
  version: 1;
  taskId: string;
  sessionFile: string;
}

function taskDirectory(root: string, taskId: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(taskId) || taskId === "." || taskId === "..")
    throw new Error("Invalid Main session Task ID");
  return resolve(root, taskId);
}
export function mainSessionSelectionPath(root: string, taskId: string) {
  return join(taskDirectory(root, taskId), "sessions", "main", "selected-session.json");
}

/** Only native files directly inside this Task's managed Pi directory are selectable.
 * Check both lexical and real paths: a symlink must not turn this API into a file reader. */
export async function validateMainSessionPath(root: string, taskId: string, sessionFile: string) {
  const directory = join(taskDirectory(root, taskId), "sessions", "main", "pi");
  if (
    typeof sessionFile !== "string" ||
    dirname(resolve(sessionFile)) !== directory ||
    !basename(sessionFile).endsWith(".jsonl")
  )
    throw new Error("Main session must be a managed Task Pi file");
  const expected = join(await realpath(resolve(root)), taskId, "sessions", "main", "pi");
  if (
    (await realpath(directory)) !== expected ||
    (await realpath(sessionFile)) !== join(expected, basename(sessionFile))
  )
    throw new Error("Main session path escapes its managed Task directory");
  const info = await lstat(sessionFile);
  if (!info.isFile()) throw new Error("Main session must be a regular file");
  return resolve(sessionFile);
}

export async function readMainSessionSelection(
  root: string,
  taskId: string
): Promise<MainSessionSelection | undefined> {
  const path = mainSessionSelectionPath(root, taskId);
  let bytes: string;
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error("Invalid Main session selection record");
    bytes = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const value = JSON.parse(bytes) as MainSessionSelection;
  if (value?.version !== 1 || value.taskId !== taskId || typeof value.sessionFile !== "string")
    throw new Error("Invalid Main session selection record");
  return { version: 1, taskId, sessionFile: await validateMainSessionPath(root, taskId, value.sessionFile) };
}

export async function selectMainSession(
  root: string,
  taskId: string,
  sessionFile: string
): Promise<MainSessionSelection> {
  const value: MainSessionSelection = {
    version: 1,
    taskId,
    sessionFile: await validateMainSessionPath(root, taskId, sessionFile)
  };
  const path = mainSessionSelectionPath(root, taskId);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return value;
}

/** Follow a deliberate project-folder move while preserving the source transcript.
 * The selected file is cold-written even for branches without assistant output. */
export async function alignMainSessionSelection(
  root: string,
  taskId: string,
  projectDirectory: string,
  fallbackSessionFile?: string
): Promise<MainSessionSelection | undefined> {
  const selected = await readMainSessionSelection(root, taskId);
  const source = selected?.sessionFile ?? fallbackSessionFile;
  if (!source) return;
  await validateMainSessionPath(root, taskId, source);
  const task = JSON.parse(await readFile(join(taskDirectory(root, taskId), "task.json"), "utf8")) as {
    executionWorkspaceRoot?: string;
  };
  const target = await realpath(resolve(task.executionWorkspaceRoot ?? projectDirectory));
  const directory = dirname(source);
  const session = SessionManager.open(source, directory);
  if (resolve(session.getCwd()) === target) return selected ?? selectMainSession(root, taskId, source);
  const fork = SessionManager.forkFrom(source, target, directory);
  const path = fork.getSessionFile()!;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      temporary,
      [fork.getHeader(), ...fork.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      { mode: 0o600, flag: "wx" }
    );
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return selectMainSession(root, taskId, path);
}
