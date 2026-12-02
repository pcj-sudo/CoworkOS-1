import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile, mkdir, rename, rm, lstat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { LocalWorkspaceStore, type TaskMetadata } from "../../workspace/workspace-store.js";
import {
  SessionImportStore,
  importHash,
  stableImportJson,
  copyExplicitFile,
  fingerprintExplicitFile,
  fingerprintPrivateFile,
  readPrivateJsonArray,
  writePrivateChunks,
  writePrivateJson,
  type ExplicitSourceScope,
  type ImportSourceHandle,
  type SessionImportJournal
} from "../../storage/session-import-store.js";
import { parseCodexChunks, reduceCodexSnapshot, type CodexSourceSnapshot } from "./codex-format.js";
import {
  MAX_CODEX_DERIVED_BYTES,
  MAX_CODEX_LINEAGE_BYTES,
  MAX_CODEX_RECORD_BYTES,
  MAX_CODEX_SOURCE_BYTES
} from "./codex-import-limits.js";
import {
  acquireCodexLineageOnDisk,
  verifyCodexLineage,
  type CapturedLineageObject,
  type CodexDiskLineage
} from "./codex-lineage.js";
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

const REPORT_PAGE_BYTES = 8 * 1024 * 1024;

export interface SessionImportOptions {
  workspaceRoot: string;
  /** Maximum raw bytes per physical source file (default 512 MiB). */
  maxSourceBytes?: number;
  /** Aggregate raw and decoded lineage budgets (default 1 GiB each). Server-owned. */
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
  records: unknown[];
  manifest: Record<string, unknown>;
}
type DiskImportPlan =
  | (ImportPlan & { version?: undefined })
  | (Omit<ImportPlan, "messages" | "records"> & { version: 2; recordCount: number });
type AcquisitionObjectMetadata = Omit<CapturedLineageObject, "snapshotPath" | "rawBytes">;
type StoredAcquisition = Pick<CodexDiskLineage, "revision" | "lineage"> & {
  snapshotSha256: string;
  objects: Array<AcquisitionObjectMetadata & { blob: string | Buffer }>;
};
type AcquisitionMetadata = Pick<StoredAcquisition, "revision" | "lineage" | "snapshotSha256"> & {
  version: 2;
  snapshotSha256: string;
  objects: AcquisitionObjectMetadata[];
};
type LegacyAcquisition = Pick<CodexDiskLineage, "revision" | "lineage"> & {
  version?: undefined;
  raw: string;
  selectedRaw: string;
  objects: Array<AcquisitionObjectMetadata & { raw: string }>;
};

function acquisitionFiles(acquisition: CodexDiskLineage) {
  const snapshotSha256 = acquisition.parsed.sha256;
  const objects = new Map<string, string>();
  const metadata: AcquisitionMetadata = {
    version: 2,
    revision: acquisition.revision,
    lineage: acquisition.lineage,
    snapshotSha256,
    objects: acquisition.objects.map(({ snapshotPath, rawBytes: _rawBytes, ...object }) => {
      if (object.sha256 !== snapshotSha256) objects.set(object.sha256, snapshotPath);
      return object;
    })
  };
  return { metadata, objects };
}

export interface SessionImportManifest {
  version: 1;
  importId: string;
  source: { revision: string; bytes: number };
  target: { api: SessionImportPrepare["api"]; model?: string };
  inlineBytes: number;
  compile: Record<string, unknown>;
  coldSession?: ColdPiSession;
  recordsFormat?: "json-array-lines-v1";
}
export function sessionImportManifestPath(taskRoot: string): string {
  return join(taskRoot, "imports", "codex", "manifest.json");
}

export function createSessionImportService(options: SessionImportOptions) {
  const workspaceRoot = resolve(options.workspaceRoot);
  const store = new SessionImportStore(workspaceRoot);
  const maxBytes = options.maxSourceBytes ?? MAX_CODEX_SOURCE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_CODEX_SOURCE_BYTES)
    throw new Error("Invalid source byte limit");
  const maxLineageBytes = options.maxLineageBytes ?? MAX_CODEX_LINEAGE_BYTES;
  if (
    !Number.isSafeInteger(maxLineageBytes) ||
    maxLineageBytes < 1 ||
    maxLineageBytes > MAX_CODEX_LINEAGE_BYTES
  )
    throw new Error("Invalid lineage byte limit");
  const operationFile = (id: string, name: string) => join(store.operationPath(id), name);
  const lineageInput = (sourcePath: string, codexRoot?: string) => ({
    sourcePath,
    codexRoot,
    limits: {
      maxCompressedBytes: maxBytes,
      maxDecodedBytes: maxLineageBytes,
      maxRawBytes: maxLineageBytes,
      maxLineBytes: MAX_CODEX_RECORD_BYTES,
      maxRecords: 100_000
    }
  });
  function historyFor(parsed: CodexSourceSnapshot, lineage?: CodexDiskLineage["lineage"]) {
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
  async function storedAcquisition(
    source: ImportSourceHandle,
    snapshotPath: string,
    snapshotSha256: string
  ): Promise<StoredAcquisition> {
    const data = (await store.sourceAcquisition(source.sourceHandle)) as
      AcquisitionMetadata | LegacyAcquisition;
    const invalid = () => new Error("Private acquisition archive failed integrity validation");
    if (
      data.revision !== source.revision ||
      (source.snapshotSha256 !== undefined && source.snapshotSha256 !== snapshotSha256)
    )
      throw invalid();
    const objects: StoredAcquisition["objects"] = [];
    if (data.version === 2) {
      if (snapshotSha256 !== data.snapshotSha256 || data.objects.at(-1)?.sha256 !== source.selectedSha256)
        throw invalid();
      for (const object of data.objects) {
        const blob =
          object.sha256 === data.snapshotSha256
            ? snapshotPath
            : store.objectPath(source.sourceHandle, object.sha256);
        if (blob !== snapshotPath && (await fingerprintPrivateFile(blob, maxBytes)).sha256 !== object.sha256)
          throw invalid();
        objects.push({ ...object, blob });
      }
    } else {
      // Existing journals may still refer to previews written with embedded Base64 contents.
      if (
        data.version !== undefined ||
        importHash(Buffer.from(data.selectedRaw, "base64")) !== source.selectedSha256 ||
        importHash(Buffer.from(data.raw, "base64")) !== snapshotSha256
      )
        throw invalid();
      for (const { raw: encoded, ...object } of data.objects) {
        const raw = Buffer.from(encoded, "base64");
        if (importHash(raw) !== object.sha256) throw invalid();
        objects.push({ ...object, blob: raw });
      }
    }
    return { revision: data.revision, lineage: data.lineage, objects, snapshotSha256 };
  }
  const planFor = async (id: string): Promise<DiskImportPlan> =>
    JSON.parse(await readFile(operationFile(id, "plan.json"), "utf8"));
  const recordsFor = async function* (id: string, plan: DiskImportPlan): AsyncGenerator<unknown> {
    if (plan.version === 2)
      yield* readPrivateJsonArray(operationFile(id, "records.json"), MAX_CODEX_DERIVED_BYTES);
    else yield* plan.records;
  };
  const manifestFor = async (id: string): Promise<SessionImportManifest> =>
    JSON.parse(await readFile(operationFile(id, "manifest.json"), "utf8"));
  async function revalidate(handle: string, revision: string) {
    const source = await store.source(handle);
    if (source.revision !== revision) throw new Error("Source revision does not match preview");
    const snapshotPath = store.snapshotPath(handle);
    const snapshot = await fingerprintPrivateFile(
      snapshotPath,
      source.selectedSha256 ? maxLineageBytes : maxBytes
    );
    if (source.selectedSha256) {
      const acquisition = await storedAcquisition(source, snapshotPath, snapshot.sha256);
      await verifyCodexLineage(
        lineageInput(source.sourcePath, source.codexRoot),
        acquisition.objects,
        revision
      );
      return { source, snapshotPath, snapshot, acquisition };
    }
    const current = await fingerprintExplicitFile(
      source.sourcePath,
      { kind: "file", path: source.sourcePath },
      maxBytes
    );
    if (current.sha256 !== revision) throw new Error("Source changed since preview; preview again");
    if (snapshot.sha256 !== revision) throw new Error("Private source snapshot failed integrity validation");
    return { source, snapshotPath, snapshot, acquisition: undefined };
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
      return store.withCapture(async (directory) => {
        const snapshotPath = join(directory, "selected.raw");
        const captured = await copyExplicitFile(input.sourcePath, input.scope, maxBytes, snapshotPath);
        const compressed = input.sourcePath.endsWith(".jsonl.zst");
        const initial = compressed
          ? undefined
          : await parseCodexChunks(createReadStream(snapshotPath), {
              maxBytes,
              maxLineBytes: MAX_CODEX_RECORD_BYTES,
              selfContained: input.selfContained
            });
        const paginated = initial?.records.some(
          (record) =>
            "ordinal" in record.value ||
            (record.value.type === "session_meta" &&
              (record.value.payload as Record<string, unknown> | undefined)?.history_mode === "paginated")
        );
        const acquisition =
          compressed || paginated
            ? await acquireCodexLineageOnDisk(lineageInput(input.sourcePath, input.codexRoot), directory, {
                ...captured,
                snapshotPath,
                parsed: initial
              })
            : undefined;
        const parsed = acquisition?.parsed ?? initial!;
        parsed.selfContained = input.selfContained === true;
        const history = historyFor(parsed, acquisition?.lineage);
        const source = await store.register(
          {
            sourcePath: resolve(input.sourcePath),
            revision: acquisition?.revision ?? captured.sha256,
            snapshotSha256: parsed.sha256,
            bytes: acquisition
              ? acquisition.objects.reduce((sum, object) => sum + object.rawBytes, 0)
              : captured.bytes,
            selfContained: parsed.selfContained,
            ...(acquisition ? { codexRoot: input.codexRoot, selectedSha256: captured.sha256 } : {})
          },
          acquisition?.snapshotPath ?? snapshotPath,
          acquisition && acquisitionFiles(acquisition)
        );
        return {
          sourceHandle: source.sourceHandle,
          revision: source.revision,
          bytes: parsed.byteLength,
          status: history.status,
          blockers: history.blockers,
          recordCount: history.records.length
        };
      });
    },
    async prepare(input: SessionImportPrepare): Promise<SessionImportJournal> {
      if (input.api !== "openai-responses" && input.api !== "openai-completions")
        throw new Error("Unsupported target API");
      if (input.strategy !== undefined && input.strategy !== "auto" && input.strategy !== "T")
        throw new Error("Unsupported compile strategy");
      const { source, snapshotPath, snapshot, acquisition } = await revalidate(
        input.sourceHandle,
        input.revision
      );
      const parsed = await parseCodexChunks(createReadStream(snapshotPath), {
        maxBytes: acquisition ? maxLineageBytes : maxBytes,
        maxLineBytes: MAX_CODEX_RECORD_BYTES,
        selfContained: source.selfContained
      });
      if (parsed.sha256 !== snapshot.sha256)
        throw new Error("Private source snapshot failed integrity validation");
      const history = historyFor(parsed, acquisition?.lineage);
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
        const plan: DiskImportPlan = {
          version: 2,
          metadata,
          recordCount: compiled.records.length,
          manifest: compiled.manifest as unknown as Record<string, unknown>
        };
        const manifest: SessionImportManifest = {
          version: 1,
          importId,
          source: { revision: source.revision, bytes: source.bytes },
          target: { api: input.api, model: metadata.model },
          inlineBytes: compiled.manifest.inlineBytes,
          compile: plan.manifest,
          recordsFormat: "json-array-lines-v1"
        };
        await writePrivateJson(operationFile(importId, "messages.json"), compiled.messages);
        await writePrivateJson(operationFile(importId, "records.json"), compiled.records);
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
          const { snapshotPath, snapshot, acquisition } = await revalidate(
            journal.sourceHandle,
            journal.revision
          );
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
          const archivedSnapshot = await fingerprintPrivateFile(
            snapshotPath,
            acquisition ? maxLineageBytes : maxBytes,
            join(archive, "source.jsonl")
          );
          if (
            archivedSnapshot.sha256 !== snapshot.sha256 ||
            snapshot.sha256 !== manifest.compile.sourceSha256
          )
            throw new Error("Private source snapshot failed integrity validation");
          if (acquisition) {
            const objects = [];
            await mkdir(join(archive, "objects"), { mode: 0o700 });
            for (const [index, object] of acquisition.objects.entries()) {
              const archiveName = `${index}-${object.sha256}.raw`;
              const { blob, ...metadata } = object;
              const archivePath = join(archive, "objects", archiveName);
              if (typeof blob === "string") {
                const copied = await fingerprintPrivateFile(blob, maxBytes, archivePath);
                if (copied.sha256 !== object.sha256)
                  throw new Error("Private acquisition archive failed integrity validation");
              } else await writeFile(archivePath, blob, { mode: 0o600, flag: "wx" });
              objects.push({ ...metadata, archiveName });
            }
            await writePrivateJson(join(archive, "lineage.json"), {
              revision: acquisition.revision,
              lineage: acquisition.lineage,
              objects
            });
          }
          const archivedRecords = join(archive, "records.json");
          let messages: Message[];
          if (plan.version === 2) {
            await fingerprintPrivateFile(
              operationFile(importId, "records.json"),
              MAX_CODEX_DERIVED_BYTES,
              archivedRecords
            );
            messages = [];
            for await (const message of readPrivateJsonArray(
              operationFile(importId, "messages.json"),
              MAX_CODEX_DERIVED_BYTES
            ))
              messages.push(message as Message);
          } else {
            await writePrivateJson(archivedRecords, plan.records);
            messages = plan.messages;
          }
          const cwd =
            plan.metadata.projectDirectory ?? join(workspaceRoot, journal.taskId, "agents", "main", "work");
          const cold = await writeColdPiSession({
            directory: join(stagedTask, "sessions", "main", "pi"),
            cwd,
            messages,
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
          await writePrivateChunks(
            join(archive, "report.json"),
            (async function* () {
              yield '{"manifest":' + JSON.stringify(manifest) + ',"records":';
              yield* createReadStream(archivedRecords);
              yield "}\n";
            })()
          );
          await writePrivateJson(mainSessionSelectionPath(stagingRoot, journal.taskId), {
            version: 1,
            taskId: journal.taskId,
            sessionFile: finalFile
          });
          const validatedSession = await validateColdPiSession(cold.sessionFile, cold);
          await writePrivateJson(
            join(stagedTask, "agents", "main", "context", "messages.json"),
            validatedSession.buildSessionContext().messages
          );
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
    async detail(importId: string, offset = 0) {
      const { journal, manifest, recordCount } = await this.reportSummary(importId);
      const records: unknown[] = [];
      let bytes = 0;
      let index = 0;
      let nextOffset: number | undefined;
      for await (const record of recordsFor(importId, await planFor(importId))) {
        if (index++ < offset) continue;
        const size = Buffer.byteLength(JSON.stringify(record));
        if (records.length && bytes + size > REPORT_PAGE_BYTES) {
          nextOffset = index - 1;
          break;
        }
        records.push(record);
        bytes += size;
      }
      return { journal, manifest, records, recordCount, nextOffset };
    },
    async report(importId: string) {
      return this.detail(importId);
    },
    async reportSummary(importId: string) {
      const journal = await this.status(importId);
      const plan = await planFor(importId);
      const manifest =
        journal.state === "committed"
          ? JSON.parse(await readFile(sessionImportManifestPath(join(workspaceRoot, journal.taskId)), "utf8"))
          : await manifestFor(importId);
      return { journal, manifest, recordCount: plan.version === 2 ? plan.recordCount : plan.records.length };
    }
  };
}
export type SessionImportService = ReturnType<typeof createSessionImportService>;
