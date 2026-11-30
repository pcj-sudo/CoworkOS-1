import { cp, lstat, mkdir, readdir, realpath, rm, readFile, writeFile, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface WorkspaceForkOptions {
  sourceDirectory: string;
  destinationDirectory: string;
  signal?: AbortSignal;
  maxEntries?: number;
  /** Durable operation identity. Destination is an owned container; files live in workspace/. */
  recoveryOwner?: string;
}
export interface WorkspaceForkReport {
  sourceDirectory: string;
  executionWorkspaceRoot: string;
  excludedPaths: string[];
  /** Callers must prevent concurrent source writes while copying. */
  nonAtomic: true;
}

function contains(root: string, path: string): boolean {
  const rest = relative(root, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

async function recoverableFork(options: WorkspaceForkOptions): Promise<WorkspaceForkReport> {
  const source = await realpath(options.sourceDirectory);
  const requested = resolve(options.destinationDirectory);
  if (contains(source, requested)) throw new Error("独立工作区必须位于来源工作区之外");
  await mkdir(resolve(requested, ".."), { recursive: true });
  const container = join(await realpath(resolve(requested, "..")), basename(requested));
  if (contains(source, container)) throw new Error("独立工作区必须位于来源工作区之外");
  const payload = join(container, "workspace");
  const receiptPath = join(container, "owner.json");
  const expected = {
    version: 1,
    ownerId: options.recoveryOwner,
    sourceDirectory: source,
    executionWorkspaceRoot: payload
  };
  let allocated = false;
  try {
    await mkdir(container);
    allocated = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // Never follow an existing allocation symlink, even if its target has a receipt.
  if (!(await lstat(container)).isDirectory() || (await realpath(container)) !== container)
    throw new Error("独立工作区分配路径已变化");
  if (allocated) await writeFile(receiptPath, JSON.stringify(expected), { flag: "wx", mode: 0o600 });
  if (!(await lstat(receiptPath)).isFile() || (await lstat(receiptPath)).isSymbolicLink())
    throw new Error("独立工作区归属凭据无效");
  const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as typeof expected & {
    report?: WorkspaceForkReport;
  };
  for (const key of Object.keys(expected) as (keyof typeof expected)[])
    if (receipt[key] !== expected[key]) throw new Error("独立工作区归属不匹配，不会清理或覆盖");
  let payloadExists = false;
  try {
    const info = await lstat(payload);
    if (!info.isDirectory() || (await realpath(payload)) !== payload)
      throw new Error("独立工作区内容路径已变化，不会清理或覆盖");
    payloadExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (receipt.report) {
    if (
      !payloadExists ||
      receipt.report.executionWorkspaceRoot !== payload ||
      receipt.report.sourceDirectory !== source
    )
      throw new Error("已完成工作区副本缺失或已变化");
    return receipt.report;
  }
  // Both paths are canonical and the private container receipt matches this
  // operation exactly. An unowned existing container is never removed.
  if (payloadExists) await rm(payload, { recursive: true });
  const report = await forkWorkspace({ ...options, destinationDirectory: payload, recoveryOwner: undefined });
  const temporary = join(container, `owner-${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify({ ...expected, report }), { mode: 0o600 });
  await rename(temporary, receiptPath);
  return report;
}

/** Copy current files, not HEAD. Symlinks become independent files/directories.
 * Runtime storage is excluded; external Git metadata and cyclic links reject the copy.
 * This is not an atomic snapshot and does not restrict later absolute-path tool access. */
export async function forkWorkspace(options: WorkspaceForkOptions): Promise<WorkspaceForkReport> {
  if (options.recoveryOwner) return recoverableFork(options);
  const source = await realpath(options.sourceDirectory);
  if (!(await lstat(source)).isDirectory()) throw new Error("工作区来源必须是文件夹");
  const requested = resolve(options.destinationDirectory);
  if (contains(source, requested)) throw new Error("独立工作区必须位于来源工作区之外");
  await mkdir(resolve(requested, ".."), { recursive: true });
  const parent = await realpath(resolve(requested, ".."));
  const target = join(parent, relative(resolve(requested, ".."), requested));
  if (contains(source, target)) throw new Error("独立工作区必须位于来源工作区之外");
  const limit = options.maxEntries ?? 1_000_000;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("无效的工作区文件数量限制");
  const excluded = new Set<string>();
  let entries = 0;
  const runtime = async (path: string, name: string): Promise<boolean> => {
    if (name === ".cowork") return true;
    if (!/^task[-_]/.test(name)) return false;
    try {
      if (!(await lstat(await realpath(path))).isDirectory()) return false;
      return (await lstat(join(path, "task.json"))).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };
  async function scan(path: string, ancestors: Set<string>): Promise<void> {
    options.signal?.throwIfAborted();
    if (++entries > limit) throw new Error("工作区文件数量超过复制限制，未截断复制");
    const canonical = await realpath(path);
    const info = await lstat(canonical);
    if (path.endsWith(`${sep}.git`) && !(await lstat(path)).isDirectory())
      throw new Error("工作区使用外部 Git 元数据，不能完整独立复制");
    if (!info.isDirectory()) {
      if (!info.isFile()) throw new Error("工作区包含不能复制的特殊文件");
      return;
    }
    if (ancestors.has(canonical)) throw new Error("工作区包含循环符号链接");
    const next = new Set(ancestors).add(canonical);
    for (const name of await readdir(canonical)) {
      const child = join(path, name);
      if (await runtime(child, name)) excluded.add(child);
      else await scan(child, next);
    }
  }
  for (const metadata of [".git/commondir", ".git/objects/info/alternates"]) {
    try {
      await lstat(join(source, metadata));
      throw new Error("工作区使用外部 Git 元数据，不能完整独立复制");
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" &&
        (error as NodeJS.ErrnoException).code !== "ENOTDIR"
      )
        throw error;
    }
  }
  try {
    if (
      (await lstat(join(source, "task.json"))).isFile() &&
      (await lstat(join(source, "agents"))).isDirectory()
    )
      throw new Error("不能将任务运行存储作为项目工作区复制");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await scan(source, new Set());
  options.signal?.throwIfAborted();
  // Exclusive allocation is the ownership proof for failure cleanup.
  await mkdir(target);
  try {
    for (const name of await readdir(source))
      await cp(join(source, name), join(target, name), {
        recursive: true,
        dereference: true,
        preserveTimestamps: true,
        force: false,
        errorOnExist: true,
        filter: async (path) => {
          options.signal?.throwIfAborted();
          if (excluded.has(path)) return false;
          if (path.endsWith(`${sep}.git`) && !(await lstat(path)).isDirectory())
            throw new Error("工作区使用外部 Git 元数据，不能完整独立复制");
          return true;
        }
      });
    options.signal?.throwIfAborted();
    return {
      sourceDirectory: source,
      executionWorkspaceRoot: target,
      excludedPaths: [...excluded].map((path) => relative(source, path)),
      nonAtomic: true
    };
  } catch (error) {
    // target was canonicalized above and allocated exclusively by this call.
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}
