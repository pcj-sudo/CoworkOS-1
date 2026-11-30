import { createHash, randomUUID } from "node:crypto";
import { createZstdDecompress } from "node:zlib";
import { Readable } from "node:stream";
import { constants, type Dirent } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readCodexTitle, userTitle, type TitleReadResult } from "./codex-title-reader.js";
import { readCodexCurrentRollouts, type CurrentRolloutEvidence } from "./codex-current-rollout.js";
import { readCodexCatalog, type CodexCatalog } from "./codex-catalog.js";
import type { ExplicitSourceScope } from "../../storage/session-import-store.js";

export interface CodexDiscoveryOptions {
  /** Codex data directories, not arbitrary trees to search. Overrides automatic roots. */
  roots?: string[];
  home?: string;
  env?: NodeJS.ProcessEnv;
  maxFiles?: number;
  maxBytesPerFile?: number;
  /** Additional on-demand title probe limits (decoded bytes and source I/O independently). */
  maxTitleBytesPerFile?: number;
  maxTitleBytesPerScan?: number;
}
export interface CodexSnapshotVersion {
  sourceId: string;
  title: string;
  cwd?: string;
  updatedAt?: string;
  createdAt?: string;
  archived: boolean;
  status: "supported" | "unsupported-required-format" | "unknown";
  reason?: string;
}
export interface CodexSourceProject {
  id: string;
  name: string;
  rootPath?: string;
  order?: number;
}
export interface DiscoveredCodexSession {
  sourceProject?: CodexSourceProject | null;
  /** False only when the authoritative catalog excludes this physical recovery source. */
  userVisible?: boolean;
  logicalId?: string;
  currentSourceId?: string;
  selectionState?: "current" | "single" | "unresolved" | "missing-current";
  selectionSource?: "codex-state-db" | "single-snapshot" | "unresolved";
  versionCount?: number;
  versions?: CodexSnapshotVersion[];
  sourceId: string;
  title: string;
  updatedAt?: string;
  createdAt?: string;
  cwd?: string;
  threadId?: string;
  /** Server internal. Routes must omit this field from responses. */
  sourcePath: string;
  /** Head classification only; supported candidates still require strict full preview. */
  status: "supported" | "unsupported-required-format" | "unknown";
  reason?: string;
  archived: boolean;
}
export interface CodexDiscoveryResult {
  sessions: DiscoveredCodexSession[];
  catalogMode?: "codex" | "recovery" | "mixed";
  roots: {
    catalogStatus?: "available" | "unavailable";
    path: string;
    status: "available" | "missing" | "inaccessible" | "skipped-symlink";
  }[];
  /** Enumeration or optional title-index limits were reached; excludes intentional body head reads. */
  truncated: boolean;
}
interface IndexMetadata {
  title?: string;
  updatedAt?: string;
}
interface RegisteredSource {
  session: DiscoveredCodexSession;
  root: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
function text(value: unknown, limit = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  const result = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return result ? result.slice(0, limit) : undefined;
}
function date(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 80) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}
function limit(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw new Error("Invalid Codex discovery limit");
  return value;
}
function candidateRoots(options: CodexDiscoveryOptions): string[] {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const candidates =
    options.roots ??
    (env.CODEX_HOME
      ? [env.CODEX_HOME]
      : [
          join(home, ".codex"),
          join(home, ".config", "codex"),
          env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "codex") : undefined,
          join(home, "Library", "Application Support", "Codex"),
          env.APPDATA ? join(env.APPDATA, "Codex") : undefined,
          env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Codex") : undefined
        ]);
  if (candidates.length > 32) throw new Error("Too many Codex discovery roots");
  return [
    ...new Set(
      candidates
        .filter((path): path is string => !!path)
        .map((path) => {
          if (!isAbsolute(path) || path.includes("\0"))
            throw new Error("Codex discovery roots must be absolute directories");
          return resolve(path);
        })
    )
  ];
}

/** Metadata-only discovery, including an allowlisted read-only current-path state query. */
export function createCodexDiscovery(
  options: CodexDiscoveryOptions = {},
  /** Internal reader seam for bounded-I/O regression tests; never part of discovery responses. */
  readTitle: typeof readCodexTitle = readCodexTitle
) {
  const roots = candidateRoots(options);
  const maxFiles = limit(options.maxFiles, 500, 5000);
  const maxBytes = limit(options.maxBytesPerFile, 64 * 1024, 1024 * 1024);
  const maxTitleBytes = limit(options.maxTitleBytesPerFile, 2 * 1024 * 1024, 16 * 1024 * 1024);
  const maxTitleScan = limit(options.maxTitleBytesPerScan, 64 * 1024 * 1024, 256 * 1024 * 1024);
  const titleCache = new Map<string, { fingerprint: string; value: TitleReadResult }>();
  const maxEntries = Math.min(100_000, Math.max(100, maxFiles * 16));
  let registry = new Map<string, RegisteredSource>();
  let selections = new Map<string, { group: DiscoveredCodexSession; evidence: CurrentRolloutEvidence }>();
  // Stable opaque IDs survive refreshes of the same files; removed entries lose authorization.
  let pending: Promise<CodexDiscoveryResult> | undefined;

  async function discoverOnce(): Promise<CodexDiscoveryResult> {
    const result: CodexDiscoveryResult = { sessions: [], roots: [], truncated: false };
    const next = new Map<string, RegisteredSource>();
    const previous = new Map([...registry.values()].map((entry) => [entry.session.sourcePath, entry]));
    const visitedRoots = new Set<string>();
    const catalogs = new Map<string, CodexCatalog>();
    const completeCatalogs = new Set<string>();
    const seenFiles = new Set<string>();
    const titleBudget = { decoded: maxTitleScan, input: maxTitleScan };
    const liveTitleKeys = new Set<string>();
    let titleBudgetTruncated = false;
    let entries = 0;
    let files = 0;

    async function readMetadata(path: string, tail = false): Promise<string> {
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw new Error("Not a regular Codex file");
        if (path.endsWith(".jsonl.zst")) {
          // Bound BOTH compressed I/O and decoded metadata. Node consumes only
          // one Zstd frame per decoder, so explicitly advance by bytesWritten;
          // title records can live in a frame after session_meta.
          const compressed = Buffer.alloc(Math.min(info.size, maxBytes * 4));
          let used = 0;
          while (used < compressed.length) {
            const read = await handle.read(compressed, used, compressed.length - used, used);
            if (!read.bytesRead) break;
            used += read.bytesRead;
          }
          const chunks: Buffer[] = [];
          let size = 0,
            offset = 0,
            frames = 0;
          while (offset < used && size < maxBytes && frames++ < 1024) {
            const input = Readable.from([compressed.subarray(offset, used)]);
            const decoder = createZstdDecompress();
            input.on("error", (error) => decoder.destroy(error));
            input.pipe(decoder);
            try {
              for await (const chunk of decoder) {
                const bytes = Buffer.from(chunk);
                const take = Math.min(bytes.length, maxBytes - size);
                chunks.push(bytes.subarray(0, take));
                size += take;
                if (size >= maxBytes) break;
              }
              const consumed = decoder.bytesWritten;
              if (consumed <= 0) throw new Error("Zstd metadata frame made no progress");
              offset += consumed;
            } finally {
              input.destroy();
              decoder.destroy();
            }
          }
          const raw = Buffer.concat(chunks).toString("utf8");
          return size >= maxBytes ? raw.slice(0, raw.lastIndexOf("\n") + 1) : raw;
        }
        const buffer = Buffer.alloc(Math.min(info.size, maxBytes));
        const start = tail ? Math.max(0, info.size - buffer.length) : 0;
        let used = 0;
        while (used < buffer.length) {
          const read = await handle.read(buffer, used, buffer.length - used, start + used);
          if (!read.bytesRead) break;
          used += read.bytesRead;
        }
        let raw = buffer.subarray(0, used).toString("utf8");
        if (tail && start > 0) {
          result.truncated = true;
          // The index is append-only. Keep recent complete rows, never parse a partial first row.
          const newline = raw.indexOf("\n");
          raw = newline < 0 ? "" : raw.slice(newline + 1);
        }
        // Intentional rollout head reads do not mean the session listing is incomplete.
        if (info.size > start + used) raw = raw.slice(0, raw.lastIndexOf("\n") + 1);
        return raw;
      } finally {
        await handle.close();
      }
    }
    function records(raw: string): Record<string, unknown>[] {
      const rows: Record<string, unknown>[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const value: unknown = JSON.parse(line);
          if (object(value)) rows.push(value);
        } catch {
          // Damaged candidates remain unknown; full validation belongs to preview.
        }
      }
      return rows;
    }
    async function add(path: string, root: string, archived: boolean, titles: Map<string, IndexMetadata>) {
      if (files >= maxFiles) {
        result.truncated = true;
        return;
      }
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) return;
      // Retain alias authorization until grouping so a DB-selected hard link remains
      // the actual selected path, but count it as just one physical revision.
      const key = `${root}:${info.dev}:${info.ino}`;
      if (!seenFiles.has(key)) files++;
      seenFiles.add(key);
      const cacheKey = JSON.stringify([root, path]);
      liveTitleKeys.add(cacheKey);
      const fingerprint = JSON.stringify([info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]);
      const cached = titleCache.get(cacheKey);
      if (cached && cached.fingerprint !== fingerprint) titleCache.delete(cacheKey);
      const old = previous.get(path);
      const session: DiscoveredCodexSession = {
        sourceId:
          old &&
          old.dev === info.dev &&
          old.ino === info.ino &&
          old.size === info.size &&
          old.mtimeMs === info.mtimeMs &&
          old.ctimeMs === info.ctimeMs
            ? old.session.sourceId
            : randomUUID(),
        sourcePath: path,
        title: "未命名 Codex 会话",
        updatedAt: info.mtime.toISOString(),
        archived,
        status: "unknown",
        reason: "Unrecognized or incomplete Codex session header; preview required"
      };
      {
        try {
          let rows = records(await readMetadata(path));
          const headMeta =
            rows[0]?.type === "session_meta" && object(rows[0].payload) ? rows[0].payload : undefined;
          const headId = typeof headMeta?.id === "string" ? headMeta.id : undefined;
          const knownTitle =
            (headId ? titles.get(headId)?.title : undefined) ??
            text(headMeta?.title) ??
            text(headMeta?.thread_name) ??
            rows.map(userTitle).find(Boolean);
          const unsupported =
            headMeta?.history_mode !== undefined &&
            !["legacy", "paginated"].includes(String(headMeta.history_mode));
          const catalogThread = headId ? catalogs.get(root)?.threads.get(headId) : undefined;
          const hiddenCatalogSource =
            !!headId && completeCatalogs.has(root) && (!catalogThread || !catalogThread.userVisible);
          if (!knownTitle && !unsupported && !hiddenCatalogSource) {
            let expanded = titleCache.get(cacheKey)?.value;
            if (expanded?.metadataOnly) {
              const cachedMeta = expanded.rows.find((row) => row.type === "session_meta")?.payload;
              if (
                !object(cachedMeta) ||
                typeof cachedMeta.id !== "string" ||
                !titles.get(cachedMeta.id)?.title
              )
                expanded = undefined;
            }
            if (!expanded) {
              try {
                expanded = await readTitle(
                  path,
                  maxTitleBytes,
                  titleBudget,
                  (meta) => typeof meta.id === "string" && !!titles.get(meta.id)?.title
                );
                // Cache only bounded summaries, never raw history or transient errors.
                const after = await lstat(path);
                const afterFingerprint = JSON.stringify([
                  after.dev,
                  after.ino,
                  after.size,
                  after.mtimeMs,
                  after.ctimeMs
                ]);
                if (expanded.cacheable && afterFingerprint === fingerprint)
                  titleCache.set(cacheKey, { fingerprint, value: expanded });
              } catch {
                /* Retry transient failures on refresh; preserve usable head metadata. */
              }
            }
            if (expanded && !expanded.cacheable) titleBudgetTruncated = true;
            if (expanded?.rows.length) rows = [...expanded.rows, ...rows];
          }
          const first = rows[0];
          const meta = first?.type === "session_meta" && object(first.payload) ? first.payload : undefined;
          if (meta) {
            session.threadId =
              typeof meta.id === "string" &&
              meta.id.length > 0 &&
              meta.id.length <= 200 &&
              !/[\u0000-\u001f\u007f]/.test(meta.id)
                ? meta.id
                : undefined;
            // A project directory is an identity, not display prose. Whitespace
            // normalization can merge distinct projects or select a different folder.
            session.cwd =
              typeof meta.cwd === "string" && meta.cwd.length <= 4096 && !meta.cwd.includes("\0")
                ? meta.cwd
                : undefined;
            session.createdAt = date(meta.timestamp) ?? date(first.timestamp);
            if (session.threadId) {
              session.status = "supported";
              session.reason = "Legacy JSONL header detected; full preview validation required";
            }
            const inherited = [
              "history_base",
              "forked_from_id",
              "forked_from",
              "subagent_history_start_ordinal"
            ].some((field) => meta[field] !== undefined && meta[field] !== null);
            if (
              meta.history_mode !== undefined &&
              !["legacy", "paginated"].includes(String(meta.history_mode))
            ) {
              session.status = "unsupported-required-format";
              session.reason = "Unrecognized Codex history mode";
            } else if (inherited || meta.history_mode === "paginated") {
              session.status = "unknown";
              session.reason = "Paginated history requires full lineage and context validation";
            }
          }
          if (rows.some((row) => "ordinal" in row) && session.status !== "unsupported-required-format") {
            session.status = "unknown";
            session.reason = "Ordinal-bearing history requires full lineage and context validation";
          }
          const indexed = session.threadId ? titles.get(session.threadId) : undefined;
          if (indexed?.updatedAt && indexed.updatedAt > (session.updatedAt ?? ""))
            session.updatedAt = indexed.updatedAt;
          let title = indexed?.title ?? text(meta?.title) ?? text(meta?.thread_name);
          if (!title) title = rows.map(userTitle).find(Boolean);
          if (title) session.title = title;
        } catch {
          session.status = "unknown";
          session.reason = "Session metadata could not be read; refresh discovery";
        }
      }
      result.sessions.push(session);
      next.set(session.sourceId, {
        session,
        root,
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs
      });
    }
    async function recentChildren(path: string): Promise<Dirent[]> {
      const children: Dirent[] = [];
      const directory = await opendir(path);
      // Collect only a bounded window before sorting: readdir order is not chronological.
      for await (const entry of directory) {
        if (++entries > maxEntries) {
          result.truncated = true;
          break;
        }
        if (!entry.isSymbolicLink()) children.push(entry);
      }
      return children.sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }));
    }
    async function walk(
      path: string,
      root: string,
      archived: boolean,
      titles: Map<string, IndexMetadata>,
      depth = 0
    ): Promise<void> {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isDirectory()) return;
      for (const entry of await recentChildren(path)) {
        const directory =
          entry.isDirectory() &&
          /^(?:\d{1,4}|\d{4}-\d{2}-\d{2}|[0-9a-f]{8}-[0-9a-f-]{27,})$/i.test(entry.name);
        const rollout = entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name);
        if (!directory && !rollout) continue;
        if (files >= maxFiles) {
          result.truncated = true;
          break;
        }
        const child = join(path, entry.name);
        try {
          if (directory) {
            // Only conventional date/numeric/UUID rollout subdirectories; never project/config trees.
            if (depth >= 6) {
              result.truncated = true;
              continue;
            }
            await walk(child, root, archived, titles, depth + 1);
          } else await add(child, root, archived, titles);
        } catch {
          /* A disappearing/inaccessible candidate does not abort other roots. */
        }
      }
    }
    for (const root of roots) {
      if (entries >= maxEntries || files >= maxFiles) {
        result.truncated = true;
        break;
      }
      try {
        const info = await lstat(root);
        if (info.isSymbolicLink()) {
          result.roots.push({ path: root, status: "skipped-symlink" });
          continue;
        }
        if (!info.isDirectory()) {
          result.roots.push({ path: root, status: "inaccessible" });
          continue;
        }
        const canonical = await realpath(root);
        result.roots.push({ path: root, status: "available" });
        if (visitedRoots.has(canonical)) continue;
        visitedRoots.add(canonical);
        const catalog = await readCodexCatalog(canonical);
        catalogs.set(canonical, catalog);
        const complete =
          catalog.state === "available" &&
          [...catalog.threads.values()].every(
            (thread) => thread.source !== undefined && thread.visibility !== "unknown"
          );
        if (complete) completeCatalogs.add(canonical);
        result.roots[result.roots.length - 1].catalogStatus = complete ? "available" : "unavailable";
        const titles = new Map<string, IndexMetadata>();
        try {
          const index = join(canonical, "session_index.jsonl");
          if ((await lstat(index)).isFile())
            for (const row of records(await readMetadata(index, true))) {
              const id = text(row.id, 200);
              const title = text(row.thread_name);
              if (id) titles.set(id, { title, updatedAt: date(row.updated_at) });
            }
        } catch {
          /* The optional title index is not required. */
        }
        // Canonical sidebar names override the legacy index and raw first prompt.
        for (const [id, thread] of catalog.threads) {
          const title = text(thread.title, 4096);
          if (title) titles.set(id, { ...titles.get(id), title });
        }
        // Storage/index containers (including SQLite) are not conversations. Their
        // presence alone says nothing about an individual thread's history format.
        // Enumerate only actual rollout directories, never root-level DB/config/auth files.
        for (const name of ["sessions", "archived_sessions"]) {
          try {
            await walk(join(canonical, name), canonical, name === "archived_sessions", titles);
          } catch {
            /* Missing or inaccessible session directories are common. */
          }
        }
      } catch (error) {
        result.roots.push({
          path: root,
          status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "inaccessible"
        });
      }
    }
    // Disappeared/inaccessible sources lose cached hints as well as authorization.
    // Enumeration is bounded; pruning on every scan also bounds cache size to maxFiles.
    for (const key of titleCache.keys()) if (!liveTitleKeys.has(key)) titleCache.delete(key);
    while (titleCache.size > maxFiles) titleCache.delete(titleCache.keys().next().value!);
    // Logical identity is scoped to the canonical Codex root, never title or cwd.
    const grouped = new Map<string, RegisteredSource[]>();
    for (const entry of next.values()) {
      const key = JSON.stringify([entry.root, entry.session.threadId ?? entry.session.sourceId]);
      const group = grouped.get(key) ?? [];
      group.push(entry);
      grouped.set(key, group);
    }
    const evidenceByRoot = new Map<string, Map<string, CurrentRolloutEvidence>>();
    for (const root of visitedRoots) {
      const ids = [...next.values()]
        .filter((entry) => entry.root === root)
        .map((entry) => entry.session.threadId)
        .filter((id): id is string => !!id);
      const catalog = catalogs.get(root);
      evidenceByRoot.set(
        root,
        catalog?.state === "available"
          ? new Map(ids.map((id) => [id, catalog.selections.get(id) ?? { state: "absent" as const }]))
          : new Map(ids.map((id) => [id, { state: "unavailable" as const }]))
      );
    }
    result.sessions = [];
    const nextSelections = new Map<
      string,
      { group: DiscoveredCodexSession; evidence: CurrentRolloutEvidence }
    >();
    for (const [key, entries] of grouped) {
      entries.sort((a, b) => a.session.sourcePath.localeCompare(b.session.sourcePath));
      const first = entries[0];
      const evidence = (first.session.threadId &&
        evidenceByRoot.get(first.root)?.get(first.session.threadId)) || { state: "absent" as const };
      // Never substitute a newer file when Codex has selected a missing snapshot.
      let selected =
        evidence.state === "selected"
          ? entries.find((entry) => entry.session.sourcePath === evidence.path)
          : undefined;
      if (!selected && evidence.state === "selected") {
        // Codex can compress an immutable rollout in place while its DB retains
        // the plain .jsonl path. This is the SAME object name, not a newer
        // snapshot fallback. Never substitute another rollout ID or directory.
        const alias = entries.find(
          (entry) =>
            entry.session.sourcePath !== evidence.path &&
            entry.session.sourcePath.replace(/\.zst$/, "") === evidence.path.replace(/\.zst$/, "") &&
            /^rollout-.*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl(?:\.zst)?$/i.test(
              basename(evidence.path)
            )
        );
        if (alias) {
          try {
            await lstat(evidence.path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") selected = alias;
          }
        }
      }
      const physical = new Map<string, RegisteredSource>();
      for (const entry of entries) {
        const identity = `${entry.dev}:${entry.ino}`;
        if (!physical.has(identity) || entry === selected) physical.set(identity, entry);
      }
      const versions = [...physical.values()];
      const state =
        evidence.state === "selected"
          ? selected
            ? "current"
            : "missing-current"
          : versions.length === 1 && !result.truncated
            ? "single"
            : "unresolved";
      const representative = selected ?? first;
      const group: DiscoveredCodexSession = {
        ...representative.session,
        logicalId: createHash("sha256").update(key).digest("hex"),
        currentSourceId:
          state === "current" || state === "single" ? representative.session.sourceId : undefined,
        selectionState: state,
        selectionSource:
          evidence.state === "selected"
            ? "codex-state-db"
            : state === "single"
              ? "single-snapshot"
              : "unresolved",
        versionCount: versions.length,
        versions: versions.map(
          ({ session: { sourceId, title, cwd, updatedAt, createdAt, archived, status, reason } }) => ({
            sourceId,
            title,
            cwd,
            updatedAt,
            createdAt,
            archived,
            status,
            reason
          })
        )
      };
      const catalog = catalogs.get(first.root);
      const thread = first.session.threadId ? catalog?.threads.get(first.session.threadId) : undefined;
      if (thread) {
        group.title = text(thread.title, 4096) ?? group.title;
        group.archived = thread.archived;
        group.userVisible =
          thread.visibility === "unknown" || thread.source === undefined ? undefined : thread.userVisible;
        if (thread.projectless) group.sourceProject = null;
        else {
          const cwd = thread.cwd ?? group.cwd;
          const matches = (path: string) =>
            !!cwd && (resolve(cwd) === path || resolve(cwd).startsWith(`${path}${sep}`));
          const project = thread.projectId
            ? catalog?.projects.get(thread.projectId)
            : [...(catalog?.projects.values() ?? [])]
                .filter((project) => project.rootPaths.some(matches))
                .sort(
                  (a, b) =>
                    Math.max(...b.rootPaths.filter(matches).map((path) => path.length)) -
                    Math.max(...a.rootPaths.filter(matches).map((path) => path.length))
                )[0];
          if (project)
            group.sourceProject = {
              id: createHash("sha256")
                .update(JSON.stringify([first.root, project.id]))
                .digest("hex"),
              name: project.name,
              rootPath:
                project.rootPaths.filter(matches).sort((a, b) => b.length - a.length)[0] ??
                project.rootPaths[0],
              order: project.order
            };
          else if (thread.projectId)
            group.sourceProject = {
              id: createHash("sha256")
                .update(JSON.stringify([first.root, thread.projectId]))
                .digest("hex"),
              name: "来源项目不可用"
            };
          else if (completeCatalogs.has(first.root)) group.sourceProject = null;
        }
      } else if (completeCatalogs.has(first.root)) group.userVisible = false;
      result.sessions.push(group);
      for (const entry of entries) nextSelections.set(entry.session.sourceId, { group, evidence });
    }
    result.catalogMode =
      completeCatalogs.size === visitedRoots.size && visitedRoots.size > 0
        ? "codex"
        : completeCatalogs.size
          ? "mixed"
          : "recovery";
    selections = nextSelections;
    registry = next;
    result.sessions.sort(
      (a, b) =>
        (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.sourcePath.localeCompare(b.sourcePath)
    );
    // Title-only budget misses do not make the physical snapshot enumeration
    // ambiguous. Report partial names after choosing versions, not before.
    if (titleBudgetTruncated) result.truncated = true;
    return result;
  }
  return {
    discover(): Promise<CodexDiscoveryResult> {
      if (!pending)
        pending = discoverOnce().finally(() => {
          pending = undefined;
        });
      return pending;
    },
    async resolve(
      sourceId: string,
      options: { explicitVersion?: boolean } = {}
    ): Promise<
      DiscoveredCodexSession & { scope: ExplicitSourceScope; selfContained: true; codexRoot: string }
    > {
      const entry = registry.get(sourceId);
      if (!entry) throw new Error("Unknown or expired Codex discovery ID; refresh discovery");
      const selection = selections.get(sourceId);
      if (!options.explicitVersion) {
        if (!selection || selection.group.currentSourceId !== sourceId)
          throw new Error(
            "Codex current snapshot unresolved; choose an explicit version or refresh discovery"
          );
        if (entry.session.threadId) {
          const current = (await readCodexCurrentRollouts(entry.root, [entry.session.threadId])).get(
            entry.session.threadId
          );
          const before = selection.evidence;
          if (
            !current ||
            current.state !== before.state ||
            (current.state === "selected" &&
              (before.state !== "selected" ||
                current.path !== before.path ||
                current.archived !== before.archived))
          )
            throw new Error("Codex current snapshot changed; refresh discovery");
          if (current.state === "selected" && current.path !== entry.session.sourcePath) {
            let missing = false;
            try {
              await lstat(current.path);
            } catch (error) {
              missing = (error as NodeJS.ErrnoException).code === "ENOENT";
            }
            if (!missing) throw new Error("Codex current snapshot storage changed; refresh discovery");
          }
        }
      }
      if (entry.session.status === "unsupported-required-format")
        throw new Error("Codex source requires a supported format before preview");
      const path = entry.session.sourcePath;
      const rel = relative(entry.root, path);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
        throw new Error("Codex source escaped discovery scope");
      let parent = dirname(path);
      while (true) {
        const info = await lstat(parent);
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Codex source directory changed");
        if (parent === entry.root) break;
        parent = dirname(parent);
      }
      const info = await lstat(path);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.dev !== entry.dev ||
        info.ino !== entry.ino ||
        info.size !== entry.size ||
        info.mtimeMs !== entry.mtimeMs ||
        info.ctimeMs !== entry.ctimeMs ||
        (await realpath(path)) !== path
      )
        throw new Error("Codex source changed; refresh discovery");
      return {
        ...entry.session,
        logicalId: selection?.group.logicalId,
        title: selection?.group.title ?? entry.session.title,
        sourceProject: selection?.group.sourceProject,
        userVisible: selection?.group.userVisible,
        archived: selection?.group.archived ?? entry.session.archived,
        scope: { kind: "file", path },
        selfContained: true,
        codexRoot: entry.root
      };
    }
  };
}
