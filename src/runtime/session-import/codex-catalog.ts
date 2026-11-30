import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  codexThreadColumns,
  readCodexStateSnapshot,
  type CurrentRolloutEvidence
} from "./codex-current-rollout.js";

export interface CodexCatalogThread {
  path: string;
  archived: boolean;
  /** Canonical SQLite name when present, otherwise the legacy SQLite title. */
  title?: string;
  name?: string;
  cwd?: string;
  source?: string;
  threadSource?: string;
  historyMode?: string;
  projectId?: string;
  projectless?: boolean;
  /** Source/preview/attachment eligibility, independent of default archived hiding. */
  userVisible: boolean;
  visible: boolean;
  visibility: "eligible" | "excluded" | "unknown";
}
export interface CodexCatalogProject {
  id: string;
  name: string;
  rootPaths: string[];
  source: "sqlite" | "global-state";
  order?: number;
}
export interface CodexCatalog {
  state: "available" | "unavailable";
  threads: Map<string, CodexCatalogThread>;
  /** Pass this to rollout selection instead of taking a second private snapshot. */
  selections: Map<string, CurrentRolloutEvidence>;
  projects: Map<string, CodexCatalogProject>;
  /** Absolute lexically normalized roots; consumers may canonicalize existing cwd aliases. */
  projectLabels: Map<string, string>;
}
const MAX_THREADS = 10000;
const MAX_METADATA = 8 * 1024 * 1024;
const MAX_GLOBAL_BYTES = 2 * 1024 * 1024;
const text = (value: unknown, max = 16384): value is string =>
  typeof value === "string" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const empty = (): CodexCatalog => ({
  state: "unavailable",
  threads: new Map(),
  selections: new Map(),
  projects: new Map(),
  projectLabels: new Map()
});

/**
 * Official default thread/list eligibility (pinned d2c0356): filters.rs:6-15,
 * rollout/src/lib.rs:88-95, state/src/runtime/threads.rs:1531-1538, :10.
 * has_user_event is NOT a list predicate. Missing legacy preview/source columns
 * mean unknown eligibility, not a fabricated empty catalog or filesystem parity.
 * Provider/account/custom section filters are not inferred from private config.
 * This is a read-only metadata catalog, not an app-server initialization path.
 */
export async function readCodexCatalog(root: string): Promise<CodexCatalog> {
  const catalog = await readCodexStateSnapshot(root, (db): CodexCatalog => {
    const columns = codexThreadColumns(db);
    const fields = [
      "title",
      "name",
      "cwd",
      "source",
      "thread_source",
      "history_mode",
      "project_id",
      "attached_thread_parent_id"
    ];
    // Query identifiers come only from this literal allowlist, never from source values.
    const optional = fields.filter((key) => columns.get(key) === "TEXT");
    const preview = columns.get("preview") === "TEXT";
    const rows = db
      .prepare(
        `SELECT id, rollout_path, archived${optional.map((key) => `, ${key}`).join("")}${preview ? ", (preview <> '') AS has_preview" : ""} FROM threads LIMIT ${MAX_THREADS + 1}`
      )
      .all();
    if (rows.length > MAX_THREADS) throw new Error("Codex catalog row limit");
    const result = empty();
    result.state = "available";
    let bytes = 0;
    for (const row of rows) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > MAX_METADATA || !text(row.id, 200) || !row.id || (row.archived !== 0 && row.archived !== 1))
        throw new Error("Invalid or oversized Codex catalog");
      const validPath = text(row.rollout_path) && isAbsolute(row.rollout_path);
      const source = text(row.source) ? row.source : undefined;
      // SQLite stores SessionSource via Display: cli/vscode or JSON custom/subagent.
      const interactive =
        source !== undefined &&
        ["cli", "vscode", '{"custom":"atlas"}', '{"custom":"chatgpt"}'].includes(source);
      const attached = row.attached_thread_parent_id !== undefined && row.attached_thread_parent_id !== null;
      const userVisible =
        interactive && !attached && (row.archived === 1 || (preview && row.has_preview === 1));
      const excluded =
        row.archived === 1 ||
        attached ||
        (source !== undefined && !interactive) ||
        (preview && row.has_preview === 0);
      const known = source !== undefined && preview;
      const visibility = excluded ? "excluded" : known ? "eligible" : "unknown";
      const name = text(row.name) && row.name.trim() ? row.name.trim() : undefined;
      // Legacy title may be multiline; preserve it as metadata, without exposing prompts elsewhere.
      const legacyTitle =
        typeof row.title === "string" && row.title.length <= 16384 && !row.title.includes("\0")
          ? row.title.trim()
          : undefined;
      const entry: CodexCatalogThread = {
        path: validPath ? (row.rollout_path as string) : "",
        archived: row.archived === 1,
        title: name ?? (legacyTitle || undefined),
        name,
        cwd: text(row.cwd) && isAbsolute(row.cwd) ? row.cwd : undefined,
        source,
        threadSource: text(row.thread_source) ? row.thread_source : undefined,
        historyMode: text(row.history_mode) ? row.history_mode : undefined,
        projectId: text(row.project_id, 200) && row.project_id ? row.project_id : undefined,
        userVisible,
        visible: visibility === "eligible",
        visibility
      };
      result.threads.set(row.id, entry);
      result.selections.set(row.id, { state: "selected", path: entry.path, archived: entry.archived });
    }
    // Only named official tables with exact relevant columns; never metadata/provider/options.
    const tables = new Set(
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('projects', 'project_roots') LIMIT 2"
        )
        .all()
        .map((row) => row.name)
    );
    if (tables.has("projects") && tables.has("project_roots")) {
      const pc = new Map(
        db
          .prepare("PRAGMA table_info(projects)")
          .all()
          .map((row) => [row.name, row.type])
      );
      const rc = new Map(
        db
          .prepare("PRAGMA table_info(project_roots)")
          .all()
          .map((row) => [row.name, row.type])
      );
      if (
        pc.get("id") === "TEXT" &&
        pc.get("name") === "TEXT" &&
        rc.get("project_id") === "TEXT" &&
        rc.get("path") === "TEXT"
      ) {
        const projects = db
          .prepare(
            `SELECT id, name${pc.get("position") === "INTEGER" ? ", position" : ""} FROM projects LIMIT 1001`
          )
          .all();
        const roots = db
          .prepare(
            `SELECT project_id, path FROM project_roots ORDER BY project_id, ${rc.get("position") === "INTEGER" ? "position" : "path"} LIMIT 5001`
          )
          .all();
        if (projects.length > 1000 || roots.length > 5000) throw new Error("Codex project limit");
        for (const row of projects)
          if (text(row.id, 200) && text(row.name, 512) && row.name.trim())
            result.projects.set(row.id, {
              id: row.id,
              name: row.name,
              rootPaths: [],
              source: "sqlite",
              order: typeof row.position === "number" ? row.position : undefined
            });
        for (const row of roots)
          if (text(row.project_id, 200) && text(row.path) && isAbsolute(row.path)) {
            const project = result.projects.get(row.project_id);
            if (project) project.rootPaths.push(resolve(row.path));
          }
      }
    }
    return result;
  });
  if (!catalog) return empty();
  await addSafeGlobalProjects(root, catalog);
  // SQLite projects win over older global UI labels on the same root.
  for (const project of [...catalog.projects.values()].sort(
    (a, b) => Number(a.source === "sqlite") - Number(b.source === "sqlite")
  ))
    for (const path of project.rootPaths) catalog.projectLabels.set(path, project.name);
  return catalog;
}

/** Bounded allowlisted UI project state only; no config/auth/history reads or retained raw JSON. */
async function addSafeGlobalProjects(root: string, catalog: CodexCatalog): Promise<void> {
  try {
    root = await realpath(root);
    const path = join(root, ".codex-global-state.json");
    const before = await lstat(path, { bigint: true });
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.size > BigInt(MAX_GLOBAL_BYTES) ||
      (await realpath(path)) !== path
    )
      return;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let raw: Buffer;
    try {
      const info = await handle.stat({ bigint: true });
      if (
        !info.isFile() ||
        info.dev !== before.dev ||
        info.ino !== before.ino ||
        info.size > BigInt(MAX_GLOBAL_BYTES)
      )
        return;
      raw = Buffer.alloc(Number(info.size));
      let offset = 0;
      while (offset < raw.length) {
        const { bytesRead } = await handle.read(raw, offset, raw.length - offset, offset);
        if (!bytesRead) return;
        offset += bytesRead;
      }
    } finally {
      await handle.close();
    }
    const after = await lstat(path, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      return;
    const data: unknown = JSON.parse(raw.toString("utf8"));
    if (!object(data)) return;
    const local = data["local-projects"];
    const hosts = data["app-server-project-id-by-legacy-project-id-by-host"];
    const remap =
      object(hosts) && object(hosts[`local:${root}`])
        ? (hosts[`local:${root}`] as Record<string, unknown>)
        : {};
    const ids = new Map<string, string>();
    if (object(local))
      for (const [legacyId, value] of Object.entries(local).slice(0, 1000)) {
        if (
          !text(legacyId, 200) ||
          !object(value) ||
          !text(value.name, 512) ||
          !value.name.trim() ||
          !Array.isArray(value.rootPaths)
        )
          continue;
        const mapped = text(remap[legacyId], 200) ? (remap[legacyId] as string) : undefined;
        const id = mapped && catalog.projects.has(mapped) ? mapped : `legacy:${legacyId}`;
        ids.set(legacyId, id);
        if (!catalog.projects.has(id))
          catalog.projects.set(id, {
            id,
            name: value.name,
            rootPaths: value.rootPaths
              .slice(0, 100)
              .filter((path): path is string => text(path) && isAbsolute(path))
              .map((path) => resolve(path)),
            source: "global-state"
          });
      }
    const order = data["project-order"];
    if (Array.isArray(order))
      for (const [index, legacyId] of order.slice(0, 1000).entries()) {
        const id = typeof legacyId === "string" ? ids.get(legacyId) : undefined;
        const project = id ? catalog.projects.get(id) : undefined;
        if (project && project.source === "global-state") project.order = index;
      }
    const projectless = data["projectless-thread-ids"];
    if (Array.isArray(projectless))
      for (const id of projectless.slice(0, MAX_THREADS)) {
        if (typeof id === "string") {
          const thread = catalog.threads.get(id);
          if (thread && !thread.projectId) thread.projectless = true;
        }
      }
    const assignments = data["thread-project-assignments"];
    if (object(assignments))
      for (const [threadId, value] of Object.entries(assignments).slice(0, MAX_THREADS)) {
        const thread = catalog.threads.get(threadId);
        if (
          thread &&
          !thread.projectId &&
          !thread.projectless &&
          object(value) &&
          value.projectKind === "local" &&
          text(value.projectId, 200)
        )
          thread.projectId =
            ids.get(value.projectId) ??
            (text(remap[value.projectId], 200) && catalog.projects.has(remap[value.projectId] as string)
              ? (remap[value.projectId] as string)
              : catalog.projects.has(value.projectId)
                ? value.projectId
                : `legacy:${value.projectId}`);
      }
  } catch {
    /* Optional UI metadata is independently unavailable; SQLite remains authoritative. */
  }
}
