import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, lstat, realpath, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { withFileLock } from "./file-lock.js";

export function importHash(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
export function stableImportJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableImportJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableImportJson(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export interface ExplicitSourceScope {
  kind: "file";
  path: string;
}
export interface ImportSourceHandle {
  sourceHandle: string;
  sourcePath: string;
  revision: string;
  bytes: number;
  selfContained: boolean;
  /** Server-owned dependency scope, never supplied by an untrusted import request. */
  codexRoot?: string;
  /** Composite immutable source acquisition revision; selected snapshot retains its own hash. */
  selectedSha256?: string;
}
export type ImportState =
  "prepared" | "staged" | "task-created" | "session-written" | "committed" | "cancelled" | "failed";
export interface SessionImportJournal {
  version: 1;
  importId: string;
  taskId: string;
  sourceHandle: string;
  revision: string;
  state: ImportState;
  createdAt: string;
  updatedAt: string;
  sessionFile?: string;
  error?: string;
}

/** No globbing, ambient Codex home, source references, or directory traversal. */
export async function snapshotExplicitFile(
  path: string,
  scope: ExplicitSourceScope,
  maxBytes: number
): Promise<Buffer> {
  if (
    !isAbsolute(path) ||
    path.includes("\0") ||
    scope?.kind !== "file" ||
    resolve(scope.path) !== resolve(path)
  )
    throw new Error("Source requires an explicitly authorized absolute file scope");
  const target = resolve(path);
  if ((await realpath(target)) !== target || !(await lstat(target)).isFile())
    throw new Error("Source must be a regular file without symlinks");
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maxBytes))
      throw new Error("Source is not a regular file or exceeds snapshot byte limit");
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const result = await handle.read(buffer, used, buffer.length - used, used);
      if (!result.bytesRead) break;
      used += result.bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    const current = await lstat(target, { bigint: true });
    if (
      used !== Number(before.size) ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      current.ino !== before.ino ||
      current.dev !== before.dev ||
      current.size !== after.size ||
      current.mtimeNs !== after.mtimeNs ||
      current.ctimeNs !== after.ctimeNs ||
      current.isSymbolicLink() ||
      (await realpath(target)) !== target
    )
      throw new Error("Source changed during snapshot; preview again");
    return buffer.subarray(0, used);
  } finally {
    await handle.close();
  }
}

export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value, null, 2) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Private state is a sibling of published Task directories, never itself a Task. */
export class SessionImportStore {
  readonly root: string;
  constructor(readonly workspaceRoot: string) {
    this.root = join(resolve(workspaceRoot), ".session-imports");
  }
  private key(key: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error("Invalid import identifier");
    return key;
  }
  operationPath(id: string): string {
    return join(this.root, "operations", this.key(id));
  }
  stagingRoot(id: string): string {
    return join(this.operationPath(id), "staging");
  }
  async register(
    source: Omit<ImportSourceHandle, "sourceHandle">,
    raw: Uint8Array
  ): Promise<ImportSourceHandle> {
    const sourceHandle = `source_${randomUUID()}`;
    const record = { ...source, sourceHandle };
    const directory = join(this.root, "sources", sourceHandle);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, "snapshot.jsonl"), raw, { mode: 0o600, flag: "wx" });
    await writePrivateJson(join(directory, "source.json"), record);
    return record;
  }
  async source(id: string): Promise<ImportSourceHandle> {
    return JSON.parse(await readFile(join(this.root, "sources", this.key(id), "source.json"), "utf8"));
  }
  async raw(id: string): Promise<Buffer> {
    return readFile(join(this.root, "sources", this.key(id), "snapshot.jsonl"));
  }
  async saveSourceData(id: string, name: "acquisition.json", value: unknown): Promise<void> {
    await writePrivateJson(join(this.root, "sources", this.key(id), name), value);
  }
  async sourceData(id: string, name: "acquisition.json"): Promise<unknown> {
    return JSON.parse(await readFile(join(this.root, "sources", this.key(id), name), "utf8"));
  }
  async journal(id: string): Promise<SessionImportJournal> {
    return JSON.parse(await readFile(join(this.operationPath(id), "journal.json"), "utf8"));
  }
  async save(journal: SessionImportJournal): Promise<SessionImportJournal> {
    const updated = { ...journal, updatedAt: new Date().toISOString() };
    await writePrivateJson(join(this.operationPath(journal.importId), "journal.json"), updated);
    return updated;
  }
  async locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return withFileLock(join(this.operationPath(id), "transaction"), fn, { recoverDeadOwner: true });
  }
}
