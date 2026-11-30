import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { projectCodexToolOutput } from "./codex-tool-output.js";
import { mkdir, open, rename, lstat, link, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withFileLock } from "../../storage/file-lock.js";
import { importHash, stableImportJson } from "../../storage/session-import-store.js";
import {
  readMainSessionSelection,
  mainSessionSelectionPath,
  selectMainSession
} from "../main-session-selection.js";
import { parseCodexSnapshot, reduceCodexSnapshot } from "./codex-format.js";
import {
  CODEX_PAGINATED_ADAPTER,
  reduceCodexPaginatedSnapshot,
  type PaginatedSnapshot
} from "./codex-paginated-reducer.js";
import { compileCodexHistory } from "./codex-compiler.js";
import { validateColdPiSession, writeColdPiSession, type ColdPiSession } from "./pi-writer.js";
import type { SessionImportManifest } from "./import-service.js";

type ObjectValue = Record<string, unknown>;
interface UpgradeRecord {
  version: 1;
  requestId: string;
  sourceSha256: string;
  previousSessionFile: string;
  previousSessionSha256: string;
  originalManifestSha256: string;
  manifest: SessionImportManifest;
  complete: ColdPiSession;
}
export interface ImportedSessionUpgradeInput {
  /** Canonical, server-owned root supplied by locateTask; never a client path. */
  workspaceRoot: string;
  taskId: string;
  expectedSessionFile: string;
  expectedSessionSha256: string;
  expectedManifestSha256: string;
  requestId: string;
}

/** Private, bounded reads never follow symlinks (including archive directories). */
async function privateRead(path: string, maxBytes = 128 * 1024 * 1024): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid upgrade archive file");
    const bytes = await handle.readFile();
    if (bytes.length !== stat.size) throw new Error("Upgrade archive changed during read");
    return bytes;
  } finally {
    await handle.close();
  }
}
async function atomic(path: string, bytes: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
function archivePath(root: string, taskId: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(taskId) || taskId === "." || taskId === "..")
    throw new Error("Invalid upgrade task ID");
  return join(root, taskId, "imports", "codex");
}
async function checkDirectories(root: string, taskId: string) {
  let path = root;
  for (const component of [taskId, "imports", "codex"]) {
    path = join(path, component);
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid upgrade archive directory");
  }
}
const sidecarName = (sessionFile: string) => `${importHash(sessionFile)}.json`;

/** Resolve only the selected immutable revision. Original selection uses the
 * untouched original manifest; JSON-looking messages never authorize a revision.
 * Compacted model context is not an imported carrier prefix: rejecting provenance
 * here never forbids native compaction or continuation. */
export async function readUpgradedImportManifest(input: {
  workspaceRoot: string;
  taskId: string;
  messages: unknown[];
}): Promise<SessionImportManifest | undefined> {
  const selected = await readMainSessionSelection(input.workspaceRoot, input.taskId);
  if (!selected) return;
  const originalBytes = await privateRead(
    join(archivePath(input.workspaceRoot, input.taskId), "manifest.json"),
    8 * 1024 * 1024
  );
  const original = JSON.parse(originalBytes.toString()) as SessionImportManifest;
  if (selected.sessionFile === original.coldSession?.sessionFile) return;
  const directory = join(archivePath(input.workspaceRoot, input.taskId), "upgrades");
  try {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid upgrade revision directory");
    const revision = JSON.parse(
      (await privateRead(join(directory, sidecarName(selected.sessionFile)), 8 * 1024 * 1024)).toString()
    ) as UpgradeRecord;
    const cold = revision.manifest?.coldSession;
    if (
      revision.version !== 1 ||
      !cold ||
      cold.sessionFile !== selected.sessionFile ||
      !Number.isSafeInteger(cold.messageCount) ||
      cold.messageCount < 1 ||
      revision.originalManifestSha256 !==
        importHash(
          await privateRead(
            join(archivePath(input.workspaceRoot, input.taskId), "manifest.json"),
            8 * 1024 * 1024
          )
        )
    )
      throw new Error("Invalid upgraded import provenance");
    if (
      input.messages.length >= cold.messageCount &&
      importHash(stableImportJson(input.messages.slice(0, cold.messageCount))) === cold.messagesSha256
    )
      return revision.manifest;
    throw new Error("Selected upgraded prefix does not match displayed history");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error("Selected upgraded session is missing its provenance revision");
    throw error;
  }
}

/** Caller MUST hold authoritative task/project idle admission for the entire call.
 * This lock coordinates upgrade writers only; it does not replace RunService admission.
 * No model request, retry record, user input, summary or assistant is synthesized. */
export async function upgradeImportedSession(input: ImportedSessionUpgradeInput) {
  const { workspaceRoot, taskId } = input;
  if (
    !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId) ||
    ![input.expectedManifestSha256, input.expectedSessionSha256].every((v) => /^[a-f0-9]{64}$/.test(v))
  )
    throw new Error("Invalid upgrade identity");
  const archive = archivePath(workspaceRoot, taskId);
  await checkDirectories(workspaceRoot, taskId);
  return withFileLock(mainSessionSelectionPath(workspaceRoot, taskId), async () => {
    const revisions = join(archive, "upgrades");
    await mkdir(revisions, { recursive: true, mode: 0o700 });
    const stat = await lstat(revisions);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid upgrade revision directory");
    const operation = join(revisions, `request-${importHash(input.requestId)}.json`);
    let prior: UpgradeRecord | undefined;
    try {
      prior = JSON.parse((await privateRead(operation, 8 * 1024 * 1024)).toString());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const selected = await readMainSessionSelection(workspaceRoot, taskId);
    if (prior) {
      if (
        prior.requestId !== input.requestId ||
        prior.previousSessionFile !== input.expectedSessionFile ||
        prior.previousSessionSha256 !== input.expectedSessionSha256 ||
        prior.originalManifestSha256 !== input.expectedManifestSha256
      )
        throw new Error("Upgrade request identity conflict");
      if (selected?.sessionFile === prior.complete.sessionFile) {
        await validateColdPiSession(prior.complete.sessionFile, prior.complete, { allowAppend: true });
        return result(prior, true);
      }
    }
    const manifestBytes = await privateRead(join(archive, "manifest.json"), 8 * 1024 * 1024);
    if (
      !selected ||
      selected.sessionFile !== input.expectedSessionFile ||
      importHash(manifestBytes) !== input.expectedManifestSha256
    )
      throw new Error("Upgrade selection or manifest changed");
    const before = await privateRead(selected.sessionFile);
    if (importHash(before) !== input.expectedSessionSha256) throw new Error("Upgrade source session changed");
    const original = JSON.parse(manifestBytes.toString()) as SessionImportManifest;
    if (
      original.version !== 1 ||
      original.compile.compilerVersion !== "codex-pi-nt-v1" ||
      !original.coldSession
    )
      throw new Error("Only verified v1 imported sessions can be upgraded");
    await validateColdPiSession(selected.sessionFile, original.coldSession, { allowAppend: true });
    const manager = SessionManager.open(selected.sessionFile);
    const oldMessages = manager.buildSessionContext().messages;
    const count = original.coldSession.messageCount;
    if (importHash(stableImportJson(oldMessages.slice(0, count))) !== original.coldSession.messagesSha256)
      throw new Error("Imported context prefix changed");
    const entries = manager.getEntries();
    // A non-linear branch or context edit needs a separate lineage-aware migration.
    for (let index = 0; index < entries.length; index++)
      if (entries[index].parentId !== (index ? entries[index - 1].id : null))
        throw new Error("Upgrade requires an unchanged linear imported prefix");
    const tail = entries.slice(original.coldSession.entryCount);
    if (
      tail.some(
        (entry) =>
          !["message", "thinking_level_change", "model_change", "custom", "usage", "session_info"].includes(
            entry.type
          )
      )
    )
      throw new Error("Upgrade cannot safely project edited or compacted continuation");
    const source = await privateRead(join(archive, "source.jsonl"));
    if (importHash(source) !== original.compile.sourceSha256)
      throw new Error("Archived source integrity mismatch");
    const parsed = parseCodexSnapshot(source, { maxBytes: 128 * 1024 * 1024, selfContained: true });
    const paginated = parsed.records.some(
      (record) =>
        record.value.type === "session_meta" &&
        (record.value.payload as ObjectValue | undefined)?.history_mode === "paginated"
    );
    let history;
    if (paginated) {
      const lineage = JSON.parse((await privateRead(join(archive, "lineage.json"))).toString()) as {
        revision: string;
        lineage: PaginatedSnapshot["lineage"];
        objects: Array<{ archiveName: string; sha256: string }>;
      };
      if (lineage.revision !== original.source.revision || lineage.lineage?.revision !== lineage.revision)
        throw new Error("Archived lineage identity mismatch");
      const objectDirectory = await lstat(join(archive, "objects"));
      if (!objectDirectory.isDirectory() || objectDirectory.isSymbolicLink())
        throw new Error("Invalid archived objects");
      for (const object of lineage.objects) {
        if (
          basename(object.archiveName) !== object.archiveName ||
          importHash(await privateRead(join(archive, "objects", object.archiveName))) !== object.sha256
        )
          throw new Error("Archived lineage object integrity mismatch");
      }
      history = reduceCodexPaginatedSnapshot({
        ...parsed,
        adapterVersion: CODEX_PAGINATED_ADAPTER,
        lineage: lineage.lineage
      });
    } else history = reduceCodexSnapshot(parsed);
    const canonicalRecords = JSON.parse((await privateRead(join(archive, "records.json"))).toString());
    if (stableImportJson(history.records) !== stableImportJson(canonicalRecords))
      throw new Error("Reconstructed archive records do not match original import");
    const compiled = compileCodexHistory(history, { api: original.target.api, strategy: "T" });
    if (original.compile.strategy !== "T" || compiled.messages.length !== count)
      throw new Error("Upgrade requires a stable transcript mapping");
    // The only permitted visible change is v2's declared tool-image projection.
    // Every ordinary text string, including the latest user turn, remains exact.
    for (let index = 0; index < count; index++) {
      const old = oldMessages[index];
      if (!("content" in old)) throw new Error("Invalid imported message content");
      let content = old.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content) && content[0]?.type === "text"
            ? content[0].text
            : undefined;
      if (text) {
        let envelope: ObjectValue | undefined;
        try {
          envelope = JSON.parse(text) as ObjectValue;
        } catch {
          /* ordinary text */
        }
        if (
          envelope?.format === "codex-historical-record-v1" &&
          ["function_call_output", "custom_tool_call_output", "local_shell_call_output"].includes(
            String(envelope.source_kind)
          )
        ) {
          const sourceRecord = envelope.source as ObjectValue;
          const projected = projectCodexToolOutput(sourceRecord.output);
          if (projected.unavailable.length) throw new Error("Upgrade contains unavailable tool images");
          const projectedText = JSON.stringify({
            ...envelope,
            source: { ...sourceRecord, output: projected.output }
          });
          content = projected.images.length
            ? [{ type: "text", text: projectedText }, ...projected.images]
            : projectedText;
        }
      }
      if (
        old.role !== compiled.messages[index].role ||
        stableImportJson(content) !== stableImportJson(compiled.messages[index].content)
      )
        throw new Error(`Upgrade would alter ordinary history at message ${index}`);
    }
    // Recompile from the canonical source, then retain native continuation messages verbatim.
    const expected = [...compiled.messages, ...oldMessages.slice(count)];
    let revision = prior;
    if (!revision) {
      // Construct the complete generation privately. Managed Pi files are never
      // published until their prefix AND native suffix have passed cold validation.
      const staging = join(revisions, `staging-${randomUUID()}`);
      await mkdir(staging, { mode: 0o700 });
      const prefix = await writeColdPiSession({
        directory: staging,
        cwd: manager.getCwd(),
        messages: compiled.messages,
        importId: original.importId,
        manifest: compiled.manifest
      });
      const fresh = SessionManager.open(prefix.sessionFile);
      const generated = fresh.getEntries();
      const used = new Set(generated.map((entry) => entry.id));
      if (tail.some((entry) => used.has(entry.id))) throw new Error("Upgrade entry identity collision");
      const copied = tail.map((entry, index) => ({
        ...entry,
        parentId: index ? tail[index - 1].id : fresh.getLeafId()
      }));
      await atomic(
        prefix.sessionFile,
        [fresh.getHeader(), ...generated, ...copied].map((entry) => JSON.stringify(entry)).join("\n") + "\n"
      );
      const cold = SessionManager.open(prefix.sessionFile);
      const context = cold.buildSessionContext();
      const oldContext = manager.buildSessionContext();
      if (
        stableImportJson(context.messages) !== stableImportJson(expected) ||
        context.thinkingLevel !== oldContext.thinkingLevel ||
        stableImportJson(context.model) !== stableImportJson(oldContext.model)
      )
        throw new Error("Upgrade cold continuation fidelity validation failed");
      // link+unlink implements a same-filesystem, atomic no-clobber move. Only
      // this fresh private staging name is removed; no prior generation is touched.
      const published = join(dirname(selected.sessionFile), basename(prefix.sessionFile));
      await link(prefix.sessionFile, published);
      await unlink(prefix.sessionFile);
      prefix.sessionFile = published;
      const piDirectory = await open(dirname(published), "r");
      try {
        await piDirectory.sync();
      } finally {
        await piDirectory.close();
      }
      const complete: ColdPiSession = {
        sessionFile: published,
        sessionId: cold.getSessionId(),
        leafId: cold.getLeafId(),
        messageCount: context.messages.length,
        messagesSha256: importHash(stableImportJson(context.messages)),
        entryCount: cold.getEntries().length,
        entriesSha256: importHash(stableImportJson(cold.getEntries()))
      };
      revision = {
        version: 1,
        requestId: input.requestId,
        sourceSha256: importHash(source),
        previousSessionFile: selected.sessionFile,
        previousSessionSha256: input.expectedSessionSha256,
        originalManifestSha256: input.expectedManifestSha256,
        manifest: {
          ...original,
          compile: { ...compiled.manifest },
          inlineBytes: compiled.manifest.inlineBytes,
          coldSession: prefix
        },
        complete
      };
      await atomic(join(revisions, sidecarName(prefix.sessionFile)), JSON.stringify(revision));
      await atomic(operation, JSON.stringify(revision));
    }
    await validateColdPiSession(revision.complete.sessionFile, revision.complete);
    const latest = await readMainSessionSelection(workspaceRoot, taskId);
    if (
      latest?.sessionFile !== selected.sessionFile ||
      importHash(await privateRead(selected.sessionFile)) !== input.expectedSessionSha256 ||
      importHash(await privateRead(join(archive, "manifest.json"), 8 * 1024 * 1024)) !==
        input.expectedManifestSha256 ||
      importHash(await privateRead(join(archive, "source.jsonl"))) !== revision.sourceSha256
    )
      throw new Error("Upgrade compare-and-swap conflict; original selection retained");
    await selectMainSession(workspaceRoot, taskId, revision.complete.sessionFile);
    const pointerDirectory = await open(dirname(mainSessionSelectionPath(workspaceRoot, taskId)), "r");
    try {
      await pointerDirectory.sync();
    } finally {
      await pointerDirectory.close();
    }
    return result(revision, false);
  });
}
function result(record: UpgradeRecord, reused: boolean) {
  return {
    sessionFile: record.complete.sessionFile,
    previousSessionFile: record.previousSessionFile,
    sourceSha256: record.sourceSha256,
    prefixMessageCount: record.manifest.coldSession!.messageCount,
    totalMessageCount: record.complete.messageCount,
    compilerVersion: record.manifest.compile.compilerVersion,
    reused
  };
}
