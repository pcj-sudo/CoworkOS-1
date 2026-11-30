import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir, rename, rm, lstat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { LocalWorkspaceStore, type TaskMetadata } from "../../workspace/workspace-store.js";
import {
  SessionImportStore,
  importHash,
  stableImportJson,
  snapshotExplicitFile,
  writePrivateJson,
  type ExplicitSourceScope,
  type SessionImportJournal
} from "../../storage/session-import-store.js";
import { parseCodexSnapshot, reduceCodexSnapshot } from "./codex-format.js";
import { acquireCodexLineage } from "./codex-lineage.js";
import {
  reduceCodexPaginatedSnapshot,
  CODEX_PAGINATED_ADAPTER,
  type PaginatedSnapshot
} from "./codex-paginated-reducer.js";
import { compileCodexHistory } from "./codex-compiler.js";
import { writeColdPiSession, validateColdPiSession, type ColdPiSession } from "./pi-writer.js";
import {
  mainSessionSelectionPath,
  validateMainSessionPath,
  readMainSessionSelection
} from "../main-session-selection.js";

export interface SessionImportOptions {
  workspaceRoot: string;
  /** Maximum raw bytes per physical source file (default 32 MiB). */
  maxSourceBytes?: number;
  /** Aggregate raw and decoded lineage budgets (default 128 MiB each). Server-owned. */
  maxLineageBytes?: number;
  /** Test seam for crash/failure boundaries. Never called with source bodies. */
  fault?: (
    point: "task-created" | "session-written" | "before-publish" | "after-publish"
  ) => void | Promise<void>;
}
export interface SessionImportPrepare {
  sourceHandle: string;
  revision: string;
  api: "openai-responses" | "openai-completions";
  strategy?: "auto" | "T";
  nativeToolsVerified?: boolean;
  currentToolNames?: string[];
  maxInlineBytes?: number;
  /** Trusted, validated project assignment supplied by the route; never derived from source. */
  metadata: TaskMetadata;
}
interface ImportPlan {
  metadata: TaskMetadata;
  messages: Message[];
  records: unknown;
  manifest: Record<string, unknown>;
}
export interface SessionImportManifest {
  version: 1;
  importId: string;
  source: { revision: string; bytes: number };
  target: { api: SessionImportPrepare["api"]; model?: string };
  inlineBytes: number;
  compile: Record<string, unknown>;
  coldSession?: ColdPiSession;
}
export function sessionImportManifestPath(taskRoot: string): string {
  return join(taskRoot, "imports", "codex", "manifest.json");
}

export function createSessionImportService(options: SessionImportOptions) {
  const workspaceRoot = resolve(options.workspaceRoot);
  const store = new SessionImportStore(workspaceRoot);
  const maxBytes = options.maxSourceBytes ?? 32 * 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 256 * 1024 * 1024)
    throw new Error("Invalid source byte limit");
  const maxLineageBytes = options.maxLineageBytes ?? 128 * 1024 * 1024;
  if (!Number.isSafeInteger(maxLineageBytes) || maxLineageBytes < 1 || maxLineageBytes > 256 * 1024 * 1024)
    throw new Error("Invalid lineage byte limit");
  const operationFile = (id: string, name: string) => join(store.operationPath(id), name);
  type Acquisition = Awaited<ReturnType<typeof acquireCodexLineage>>;
  const acquire = (sourcePath: string, codexRoot?: string) =>
    acquireCodexLineage({
      sourcePath,
      codexRoot,
      limits: {
        maxCompressedBytes: maxBytes,
        maxDecodedBytes: maxLineageBytes,
        maxRawBytes: maxLineageBytes
      }
    });
  function historyFor(raw: Buffer, selfContained: boolean, lineage?: Acquisition["lineage"]) {
    const parsed = parseCodexSnapshot(raw, {
      maxBytes: lineage ? maxLineageBytes : maxBytes,
      selfContained
    });
    const paginated = parsed.records.some(
      (record) =>
        record.value.type === "session_meta" &&
        record.value.payload &&
        typeof record.value.payload === "object" &&
        (record.value.payload as Record<string, unknown>).history_mode === "paginated"
    );
    return paginated
      ? reduceCodexPaginatedSnapshot({
          ...parsed,
          adapterVersion: CODEX_PAGINATED_ADAPTER,
          lineage
        } as PaginatedSnapshot)
      : reduceCodexSnapshot(parsed);
  }
  async function storedAcquisition(handle: string): Promise<Acquisition | undefined> {
    const source = await store.source(handle);
    if (!source.selectedSha256) return undefined;
    const data = (await store.sourceData(handle, "acquisition.json")) as Omit<
      Acquisition,
      "raw" | "selectedRaw" | "objects"
    > & {
      raw: string;
      selectedRaw: string;
      objects: Array<Omit<Acquisition["objects"][number], "raw"> & { raw: string }>;
    };
    const result = {
      ...data,
      raw: Buffer.from(data.raw, "base64"),
      selectedRaw: Buffer.from(data.selectedRaw, "base64"),
      objects: data.objects.map((object) => ({ ...object, raw: Buffer.from(object.raw, "base64") }))
    };
    if (
      result.revision !== source.revision ||
      importHash(result.selectedRaw) !== source.selectedSha256 ||
      result.objects.some((object) => importHash(object.raw) !== object.sha256) ||
      !result.raw.equals(await store.raw(handle))
    )
      throw new Error("Private acquisition archive failed integrity validation");
    return result;
  }
  const planFor = async (id: string): Promise<ImportPlan> =>
    JSON.parse(await readFile(operationFile(id, "plan.json"), "utf8"));
  const manifestFor = async (id: string): Promise<SessionImportManifest> =>
    JSON.parse(await readFile(operationFile(id, "manifest.json"), "utf8"));
  async function revalidate(handle: string, revision: string) {
    const source = await store.source(handle);
    if (source.revision !== revision) throw new Error("Source revision does not match preview");
    if (source.selectedSha256) {
      const archived = await storedAcquisition(handle);
      const current = await acquire(source.sourcePath, source.codexRoot);
      if (!archived || current.revision !== revision || !current.raw.equals(archived.raw))
        throw new Error("Source lineage changed since preview; preview again");
    } else {
      const raw = await snapshotExplicitFile(
        source.sourcePath,
        { kind: "file", path: source.sourcePath },
        maxBytes
      );
      if (importHash(raw) !== revision) throw new Error("Source changed since preview; preview again");
      if (importHash(await store.raw(handle)) !== revision)
        throw new Error("Private source snapshot failed integrity validation");
    }
    return source;
  }
  async function checkCancelled(id: string) {
    try {
      await lstat(operationFile(id, "cancelled"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    throw new Error("Import cancelled");
  }
  // Only an absent Task directory permits a new import generation. A damaged
  // manifest/session inside a surviving Task must never be mistaken for deletion.
  async function taskAbsent(taskId: string): Promise<boolean> {
    try {
      const info = await lstat(join(workspaceRoot, taskId));
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid imported Task directory");
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }
  async function committed(journal: SessionImportJournal): Promise<boolean> {
    try {
      const manifest: SessionImportManifest = JSON.parse(
        await readFile(sessionImportManifestPath(join(workspaceRoot, journal.taskId)), "utf8")
      );
      if (manifest.importId !== journal.importId || !manifest.coldSession)
        throw new Error("Import destination identity mismatch");
      const selection = await readMainSessionSelection(workspaceRoot, journal.taskId);
      if (!selection) throw new Error("Imported Task has no selected native session");
      await validateMainSessionPath(workspaceRoot, journal.taskId, manifest.coldSession.sessionFile);
      await validateColdPiSession(manifest.coldSession.sessionFile, manifest.coldSession, {
        allowAppend: true
      });
      await new LocalWorkspaceStore(workspaceRoot).readTask(journal.taskId);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  return {
    async preview(input: {
      sourcePath: string;
      scope: ExplicitSourceScope;
      selfContained: boolean;
      codexRoot?: string;
    }) {
      // Explicit-file callers cannot acquire ambient dependencies. Discovery alone
      // provides the bounded, server-owned Codex root for shared history resolution.
      if (resolve(input.scope.path) !== resolve(input.sourcePath) || input.scope.kind !== "file")
        throw new Error("Source requires a matching explicit file scope");
      const selected = await snapshotExplicitFile(input.sourcePath, input.scope, maxBytes);
      const initial = input.sourcePath.endsWith(".jsonl.zst")
        ? undefined
        : parseCodexSnapshot(selected, { maxBytes, selfContained: input.selfContained });
      const paginated = initial?.records.some(
        (record) =>
          "ordinal" in record.value ||
          (record.value.type === "session_meta" &&
            record.value.payload &&
            typeof record.value.payload === "object" &&
            (record.value.payload as Record<string, unknown>).history_mode === "paginated")
      );
      const acquisition =
        input.sourcePath.endsWith(".jsonl.zst") || paginated
          ? await acquire(input.sourcePath, input.codexRoot)
          : undefined;
      const raw = acquisition?.raw ?? selected;
      const history = historyFor(raw, input.selfContained === true, acquisition?.lineage);
      const source = await store.register(
        {
          sourcePath: resolve(input.sourcePath),
          revision: acquisition?.revision ?? importHash(raw),
          bytes: acquisition
            ? acquisition.objects.reduce((sum, object) => sum + object.raw.length, 0)
            : raw.length,
          selfContained: input.selfContained === true,
          ...(acquisition
            ? { codexRoot: input.codexRoot, selectedSha256: importHash(acquisition.selectedRaw) }
            : {})
        },
        raw
      );
      if (acquisition)
        await store.saveSourceData(source.sourceHandle, "acquisition.json", {
          ...acquisition,
          raw: acquisition.raw.toString("base64"),
          selectedRaw: acquisition.selectedRaw.toString("base64"),
          objects: acquisition.objects.map((object) => ({ ...object, raw: object.raw.toString("base64") }))
        });
      return {
        sourceHandle: source.sourceHandle,
        revision: source.revision,
        bytes: raw.length,
        status: history.status,
        blockers: history.blockers,
        recordCount: history.records.length
      };
    },
    async prepare(input: SessionImportPrepare): Promise<SessionImportJournal> {
      if (input.api !== "openai-responses" && input.api !== "openai-completions")
        throw new Error("Unsupported target API");
      if (input.strategy !== undefined && input.strategy !== "auto" && input.strategy !== "T")
        throw new Error("Unsupported compile strategy");
      const source = await revalidate(input.sourceHandle, input.revision);
      const acquisition = await storedAcquisition(input.sourceHandle);
      const history = historyFor(
        await store.raw(input.sourceHandle),
        source.selfContained,
        acquisition?.lineage
      );
      const compiled = compileCodexHistory(history, {
        api: input.api,
        strategy: input.strategy,
        nativeToolsVerified: input.nativeToolsVerified === true,
        currentToolNames: input.currentToolNames,
        maxInlineBytes: input.maxInlineBytes
      });
      const identity = {
        version: 1,
        sourcePath: source.sourcePath,
        revision: source.revision,
        api: input.api,
        strategy: input.strategy ?? "auto",
        nativeToolsVerified: input.nativeToolsVerified === true,
        currentToolNames: input.currentToolNames ? [...input.currentToolNames].sort() : [],
        maxInlineBytes: input.maxInlineBytes ?? null,
        // Discovery title/index changes do not create another copy of the same snapshot.
        // Display metadata remains in the persisted plan, outside import identity.
        metadata: { ...input.metadata, goal: undefined }
      };
      const baseImportId = `import_${importHash(stableImportJson(identity))}`;
      return store.locked(baseImportId, async () => {
        let importId = baseImportId;
        const visited = new Set<string>();
        for (;;) {
          if (visited.has(importId) || visited.size >= 128)
            throw new Error("Invalid import replacement chain");
          visited.add(importId);
          let existing: SessionImportJournal;
          try {
            existing = await store.journal(importId);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
            throw error;
          }
          if (existing.state === "committed") {
            if (!(await taskAbsent(existing.taskId))) {
              if (!(await committed(existing)))
                throw new Error("Imported Task is incomplete; original data retained");
              return existing;
            }
            // A new explicit prepare is the user's reimport intent. Retain the old
            // receipt and allocate one durable successor; retries share that successor.
            let next: { baseImportId: string; importId: string };
            try {
              next = JSON.parse(await readFile(operationFile(importId, "replacement.json"), "utf8"));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              next = { baseImportId, importId: `import_${importHash(baseImportId + randomUUID())}` };
              await writePrivateJson(operationFile(importId, "replacement.json"), next);
            }
            if (next.baseImportId !== baseImportId || !/^import_[a-f0-9]{64}$/.test(next.importId))
              throw new Error("Invalid import replacement identity");
            importId = next.importId;
            continue;
          }
          if (existing.state !== "cancelled") return existing;
          // Only an explicit prepare reopens a cancelled, unpublished operation.
          await rm(operationFile(importId, "cancelled"), { force: true });
          break;
        }
        const metadata: TaskMetadata = {
          goal: input.metadata.goal || "Imported Codex session",
          model: input.metadata.model,
          constraints: input.metadata.constraints,
          successCriteria: input.metadata.successCriteria,
          kind: "conversation",
          projectId: input.metadata.projectId,
          projectDirectory: input.metadata.projectDirectory,
          projectCatalogPath: input.metadata.projectCatalogPath,
          temporaryWorkspaceRoot: input.metadata.temporaryWorkspaceRoot
        };
        const plan: ImportPlan = {
          metadata,
          messages: compiled.messages,
          records: compiled.records,
          manifest: compiled.manifest as unknown as Record<string, unknown>
        };
        const manifest: SessionImportManifest = {
          version: 1,
          importId,
          source: { revision: source.revision, bytes: source.bytes },
          target: { api: input.api, model: metadata.model },
          inlineBytes: Buffer.byteLength(JSON.stringify(compiled.messages)),
          compile: plan.manifest
        };
        await writePrivateJson(operationFile(importId, "plan.json"), plan);
        await writePrivateJson(operationFile(importId, "manifest.json"), manifest);
        const stamp = new Date().toISOString();
        return store.save({
          version: 1,
          importId,
          taskId: `task-import-${importId.slice(7, 39)}`,
          sourceHandle: input.sourceHandle,
          revision: source.revision,
          state: "prepared",
          createdAt: stamp,
          updatedAt: stamp
        });
      });
    },
    async commit(importId: string): Promise<SessionImportJournal> {
      return store.locked(importId, async () => {
        let journal = await store.journal(importId);
        // Rename may have succeeded immediately before a process crash. The destination
        // manifest and cold selected session are the recovery commit certificate.
        if (await committed(journal)) return store.save({ ...journal, state: "committed", error: undefined });
        if (journal.state === "committed") throw new Error("Committed imported Task is missing");
        if (journal.state === "cancelled") return journal;
        try {
          await checkCancelled(importId);
          await revalidate(journal.sourceHandle, journal.revision);
          const plan = await planFor(importId);
          const manifest = await manifestFor(importId);
          const stagingRoot = store.stagingRoot(importId);
          await rm(stagingRoot, { recursive: true, force: true });
          await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
          journal = await store.save({ ...journal, state: "staged", error: undefined });
          const stagedTask = await new LocalWorkspaceStore(stagingRoot).createTask(
            journal.taskId,
            plan.metadata
          );
          journal = await store.save({ ...journal, state: "task-created" });
          await options.fault?.("task-created");
          await checkCancelled(importId);
          const archive = join(stagedTask, "imports", "codex");
          await mkdir(archive, { recursive: true, mode: 0o700 });
          await writeFile(join(archive, "source.jsonl"), await store.raw(journal.sourceHandle), {
            mode: 0o600,
            flag: "wx"
          });
          const acquisition = await storedAcquisition(journal.sourceHandle);
          if (acquisition) {
            const objects = [];
            await mkdir(join(archive, "objects"), { mode: 0o700 });
            for (const [index, object] of acquisition.objects.entries()) {
              const archiveName = `${index}-${object.sha256}.raw`;
              await writeFile(join(archive, "objects", archiveName), object.raw, { mode: 0o600, flag: "wx" });
              const { raw: _raw, ...metadata } = object;
              objects.push({ ...metadata, archiveName });
            }
            await writePrivateJson(join(archive, "lineage.json"), {
              revision: acquisition.revision,
              lineage: acquisition.lineage,
              objects
            });
          }
          await writePrivateJson(join(archive, "records.json"), plan.records);
          const cwd =
            plan.metadata.projectDirectory ?? join(workspaceRoot, journal.taskId, "agents", "main", "work");
          const cold = await writeColdPiSession({
            directory: join(stagedTask, "sessions", "main", "pi"),
            cwd,
            messages: plan.messages,
            importId,
            manifest: plan.manifest
          });
          await validateMainSessionPath(stagingRoot, journal.taskId, cold.sessionFile);
          const finalFile = join(
            workspaceRoot,
            journal.taskId,
            "sessions",
            "main",
            "pi",
            basename(cold.sessionFile)
          );
          manifest.coldSession = { ...cold, sessionFile: finalFile };
          await writePrivateJson(sessionImportManifestPath(stagedTask), manifest);
          await writePrivateJson(join(archive, "report.json"), { manifest, records: plan.records });
          await writePrivateJson(mainSessionSelectionPath(stagingRoot, journal.taskId), {
            version: 1,
            taskId: journal.taskId,
            sessionFile: finalFile
          });
          const coldMessages = SessionManager.open(cold.sessionFile).buildSessionContext().messages;
          await writePrivateJson(
            join(stagedTask, "agents", "main", "context", "messages.json"),
            coldMessages
          );
          await validateColdPiSession(cold.sessionFile, cold);
          journal = await store.save({ ...journal, state: "session-written", sessionFile: finalFile });
          await options.fault?.("session-written");
          await checkCancelled(importId);
          await options.fault?.("before-publish");
          await checkCancelled(importId);
          // All Task files, archive, and final selection become visible in one rename.
          await rename(stagedTask, join(workspaceRoot, journal.taskId));
          await options.fault?.("after-publish");
          if (!(await committed(journal))) throw new Error("Published import did not validate");
          return store.save({ ...journal, state: "committed", error: undefined });
        } catch (error) {
          // A fault after the publication boundary still owns a valid committed Task.
          if (await committed(journal))
            return store.save({ ...journal, state: "committed", error: undefined });
          let cancelled = false;
          try {
            await checkCancelled(importId);
          } catch {
            cancelled = true;
          }
          journal = await store.save({
            ...journal,
            state: cancelled ? "cancelled" : "failed",
            error: cancelled ? "Import cancelled" : "Import transaction failed; retry the same operation"
          });
          if (cancelled) return journal;
          throw error;
        }
      });
    },
    async status(importId: string) {
      // Journals are atomically replaced, so progress polling must not wait behind
      // the long commit lock. Publication recovery itself is serialized by commit.
      const journal = await store.journal(importId);
      if (journal.state === "committed") {
        if (await taskAbsent(journal.taskId))
          return { ...journal, state: "missing" as const, error: "之前导入的会话已删除，可以重新导入" };
        try {
          if (await committed(journal)) return journal;
        } catch {
          // A surviving but damaged destination is not permission to overwrite it.
        }
        return { ...journal, state: "failed" as const, error: "已导入会话校验失败，原始数据已保留" };
      }
      return journal;
    },
    async cancel(importId: string) {
      const initial = await store.journal(importId);
      if (initial.state === "committed") return store.locked(importId, () => this.status(importId));
      await writeFile(operationFile(importId, "cancelled"), "cancelled\n", { mode: 0o600 });
      return store.locked(importId, async () => {
        const journal = await store.journal(importId);
        if (await committed(journal)) return store.save({ ...journal, state: "committed", error: undefined });
        await rm(store.stagingRoot(importId), { recursive: true, force: true });
        return store.save({ ...journal, state: "cancelled", error: undefined });
      });
    },
    async detail(importId: string) {
      return this.report(importId);
    },
    async report(importId: string) {
      const journal = await this.status(importId);
      const plan = await planFor(importId);
      const manifest =
        journal.state === "committed"
          ? JSON.parse(await readFile(sessionImportManifestPath(join(workspaceRoot, journal.taskId)), "utf8"))
          : await manifestFor(importId);
      return { journal, manifest, records: plan.records };
    }
  };
}
export type SessionImportService = ReturnType<typeof createSessionImportService>;
