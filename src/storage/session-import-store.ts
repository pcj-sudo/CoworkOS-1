import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  lstat,
  realpath,
  readFile,
  rename,
  rm,
  writeFile,
  type FileHandle
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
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
/** Hash the canonical array representation without creating a session-sized string. */
export function stableImportArrayHash(values: readonly unknown[]): string {
  const hash = createHash("sha256").update("[");
  for (let index = 0; index < values.length; index++) {
    if (index > 0) hash.update(",");
    if (index in values) hash.update(stableImportJson(values[index]));
  }
  return hash.update("]").digest("hex");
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
  /** SHA-256 of the flattened snapshot, independent of the physical source objects. */
  snapshotSha256?: string;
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
async function readExplicitSnapshot<T>(
  path: string,
  scope: ExplicitSourceScope,
  maxBytes: number,
  read: (file: FileHandle, bytes: number) => Promise<{ bytes: number; value: T }>
): Promise<T> {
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
    if (!before.isFile()) throw new Error("Source must be a regular file without symlinks");
    if (before.size > BigInt(maxBytes))
      throw new Error(`Source snapshot byte limit: ${before.size} bytes exceeds allowed ${maxBytes} bytes`);
    const result = await read(handle, Number(before.size));
    const after = await handle.stat({ bigint: true });
    const current = await lstat(target, { bigint: true });
    if (
      result.bytes !== Number(before.size) ||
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
    return result.value;
  } finally {
    await handle.close();
  }
}

export async function snapshotExplicitFile(path: string, scope: ExplicitSourceScope, maxBytes: number) {
  return readExplicitSnapshot(path, scope, maxBytes, async (handle, size) => {
    const buffer = Buffer.alloc(size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const { bytesRead } = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (!bytesRead) break;
      bytes += bytesRead;
    }
    return { bytes, value: buffer.subarray(0, bytes) };
  });
}

async function hashSnapshot(file: FileHandle, size: number, output?: FileHandle) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, size + 1));
  let bytes = 0;
  while (bytes <= size) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size + 1 - bytes), bytes);
    if (!bytesRead) break;
    const chunk = buffer.subarray(0, bytesRead);
    bytes += bytesRead;
    hash.update(chunk);
    if (output) await output.writeFile(chunk);
  }
  return { bytes, sha256: hash.digest("hex") };
}

export async function fingerprintExplicitFile(path: string, scope: ExplicitSourceScope, maxBytes: number) {
  return readExplicitSnapshot(path, scope, maxBytes, async (file, bytes) => {
    const result = await hashSnapshot(file, bytes);
    return { bytes: result.bytes, value: result };
  });
}

export async function copyExplicitFile(
  path: string,
  scope: ExplicitSourceScope,
  maxBytes: number,
  destination: string
) {
  return readExplicitSnapshot(path, scope, maxBytes, async (file, bytes) => {
    const output = await open(destination, "wx", 0o600);
    try {
      const result = await hashSnapshot(file, bytes, output);
      await output.sync();
      return { bytes: result.bytes, value: result };
    } finally {
      await output.close();
    }
  });
}

export async function fingerprintPrivateFile(path: string, maxBytes: number, destination?: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maxBytes)) throw new Error("Invalid private import file");
    const output = destination ? await open(destination, "wx", 0o600) : undefined;
    try {
      const result = await hashSnapshot(file, Number(before.size), output);
      const after = await file.stat({ bigint: true });
      if (
        result.bytes !== Number(before.size) ||
        after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs
      )
        throw new Error("Private import file changed during read");
      await output?.sync();
      return result;
    } finally {
      await output?.close();
    }
  } finally {
    await file.close();
  }
}

function* jsonArrayLines(values: readonly unknown[]) {
  yield "[\n";
  for (let index = 0; index < values.length; index++) {
    yield (JSON.stringify(values[index]) ?? "null") + (index + 1 < values.length ? ",\n" : "\n");
  }
  yield "]\n";
}

export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  return writePrivateChunks(
    path,
    Array.isArray(value) ? jsonArrayLines(value) : [JSON.stringify(value, null, 2) + "\n"]
  );
}

export async function writePrivateChunks(
  path: string,
  chunks: Iterable<string | Uint8Array> | AsyncIterable<string | Uint8Array>
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      for await (const chunk of chunks) await handle.writeFile(chunk);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Read arrays written by writePrivateJson, one complete JSON value per line. */
export async function* readPrivateJsonArray(path: string, maxBytes: number): AsyncGenerator<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maxBytes)) throw new Error("Invalid private import array");
    const input = file.createReadStream({
      encoding: "utf8",
      autoClose: false,
      end: Math.max(0, Number(before.size) - 1)
    });
    try {
      const reader = createInterface({ input, crlfDelay: Infinity });
      let opened = false;
      let closed = false;
      let needsValue = false;
      let hadValue = false;
      for await (const line of reader) {
        if (!opened && line === "[") opened = true;
        else if (opened && !closed && !needsValue && line === "]") closed = true;
        else if (opened && !closed && (!hadValue || needsValue) && line !== "]") {
          hadValue = true;
          needsValue = line.endsWith(",");
          yield JSON.parse(needsValue ? line.slice(0, -1) : line);
        } else throw new Error("Invalid private import array");
      }
      const after = await file.stat({ bigint: true });
      if (!closed || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
        throw new Error("Invalid or changed private import array");
    } finally {
      input.destroy();
    }
  } finally {
    await file.close();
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
  private sourcePath(id: string): string {
    return join(this.root, "sources", this.key(id));
  }
  async withCapture<T>(action: (directory: string) => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(this.root, "capture-"));
    try {
      return await action(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  async register(
    source: Omit<ImportSourceHandle, "sourceHandle">,
    snapshot: string,
    acquisition?: { metadata: unknown; objects: ReadonlyMap<string, string> }
  ): Promise<ImportSourceHandle> {
    const sourceHandle = `source_${randomUUID()}`;
    const record = { ...source, sourceHandle };
    const directory = this.sourcePath(sourceHandle);
    await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
    await mkdir(directory, { mode: 0o700 });
    try {
      await rename(snapshot, this.snapshotPath(sourceHandle));
      if (acquisition) {
        const objects = join(directory, "objects");
        if (acquisition.objects.size) await mkdir(objects, { mode: 0o700 });
        for (const [sha256, path] of acquisition.objects) {
          await rename(path, this.objectPath(sourceHandle, sha256));
        }
        await writePrivateJson(join(directory, "acquisition.json"), acquisition.metadata);
      }
      await writePrivateJson(join(directory, "source.json"), record);
      return record;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  async source(id: string): Promise<ImportSourceHandle> {
    return JSON.parse(await readFile(join(this.sourcePath(id), "source.json"), "utf8"));
  }
  snapshotPath(id: string): string {
    return join(this.sourcePath(id), "snapshot.jsonl");
  }
  objectPath(id: string, sha256: string): string {
    return join(this.sourcePath(id), "objects", `${this.key(sha256)}.raw`);
  }
  async sourceAcquisition(id: string): Promise<unknown> {
    return JSON.parse(await readFile(join(this.sourcePath(id), "acquisition.json"), "utf8"));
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
