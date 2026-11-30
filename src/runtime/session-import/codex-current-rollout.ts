import { constants } from "node:fs";
import { lstat, realpath, open, mkdtemp, rm } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { tmpdir } from "node:os";

export type CurrentRolloutEvidence =
  { state: "selected"; path: string; archived: boolean } | { state: "absent" | "unavailable" };
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

async function fingerprint(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.size > BigInt(MAX_SNAPSHOT_BYTES))
      throw new Error("Unsafe Codex state snapshot");
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Read-only adapter for the official Codex state schema (state/src/sqlite.rs:
 * state_5.sqlite; state/migrations/0001_threads.sql: threads.id/rollout_path/archived).
 * No runtime initialization, migrations, configuration or auth reads occur here.
 * SQLite only opens a bounded private DB+WAL copy, never the user's database:
 * even a readOnly connection to a live WAL DB can mutate its shared-memory file.
 */
/** @internal Shared bounded private-copy reader; never opens the source with SQLite. */
export async function readCodexStateSnapshot<T>(
  root: string,
  read: (db: import("node:sqlite").DatabaseSync) => T
): Promise<T | undefined> {
  let db: import("node:sqlite").DatabaseSync | undefined;
  let scratch: string | undefined;
  try {
    // Canonicalize the configured home, but never follow a state-file symlink.
    root = await realpath(root);
    const path = join(root, "state_5.sqlite");
    const paths = [path, `${path}-wal`];
    const before = await Promise.all(paths.map(fingerprint));
    if (!before[0] || (await realpath(path)) !== path) return undefined;
    scratch = await mkdtemp(join(tmpdir(), "cowork-codex-state-"));
    let total = 0;
    for (let i = 0; i < paths.length; i++) {
      if (!before[i]) continue;
      const handle = await open(paths[i], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        total += info.size;
        if (!info.isFile() || total > MAX_SNAPSHOT_BYTES) throw new Error("Codex state copy limit");
        const output = await open(join(scratch, `state_5.sqlite${i ? "-wal" : ""}`), "wx", 0o600);
        try {
          const buffer = Buffer.alloc(64 * 1024);
          let position = 0;
          while (position < info.size) {
            const { bytesRead } = await handle.read(
              buffer,
              0,
              Math.min(buffer.length, info.size - position),
              position
            );
            if (!bytesRead) throw new Error("Codex state changed during copy");
            let written = 0;
            while (written < bytesRead) {
              const part = await output.write(buffer, written, bytesRead - written, position + written);
              if (!part.bytesWritten) throw new Error("Incomplete Codex state copy");
              written += part.bytesWritten;
            }
            position += bytesRead;
          }
        } finally {
          await output.close();
        }
      } finally {
        await handle.close();
      }
    }
    const after = await Promise.all(paths.map(fingerprint));
    if (before.some((value, index) => value !== after[index])) return undefined;
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(join(scratch, "state_5.sqlite"), { readOnly: true });
    const value = read(db);
    const final = await Promise.all(paths.map(fingerprint));
    if (!before.some((item, index) => item !== final[index])) return value;
  } catch {
    // Missing, malformed, unstable or unsupported SQLite is not authoritative.
  } finally {
    try {
      db?.close();
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  }
  return undefined;
}

/** @internal Exact base official-schema guard, shared with the catalog reader. */
export function codexThreadColumns(db: import("node:sqlite").DatabaseSync): Map<string, string> {
  // Reject views and unindexed lookalikes before any metadata query.
  const tables = db.prepare("SELECT type FROM sqlite_schema WHERE name = 'threads' LIMIT 2").all();
  const columns = db.prepare("PRAGMA table_info(threads)").all();
  const primary = columns.filter((column) => column.pk !== 0);
  if (
    tables.length !== 1 ||
    tables[0].type !== "table" ||
    primary.length !== 1 ||
    primary[0].name !== "id" ||
    primary[0].type !== "TEXT" ||
    !columns.some((column) => column.name === "rollout_path" && column.type === "TEXT") ||
    !columns.some((column) => column.name === "archived" && column.type === "INTEGER")
  )
    throw new Error("Unsupported Codex threads schema");
  return new Map(columns.map((column) => [String(column.name), String(column.type)]));
}

/** Compatibility selection reader; callers with a catalog should use its selection map. */
export async function readCodexCurrentRollouts(
  root: string,
  threadIds: string[]
): Promise<Map<string, CurrentRolloutEvidence>> {
  const ids = [...new Set(threadIds)].slice(0, 5000);
  const result = new Map<string, CurrentRolloutEvidence>(ids.map((id) => [id, { state: "unavailable" }]));
  if (!ids.length) return result;
  const selected = await readCodexStateSnapshot(root, (db) => {
    codexThreadColumns(db);
    // Exact allowlisted query, bounded by indexed discovered IDs and two rows per ID.
    // Archived threads retain their authoritative selected path too.
    const query = db.prepare("SELECT id, rollout_path, archived FROM threads WHERE id = ? LIMIT 2");
    const staged = new Map<string, CurrentRolloutEvidence>();
    for (const id of ids) {
      const rows = query.all(id);
      if (!rows.length) staged.set(id, { state: "absent" });
      else if (rows.length === 1) {
        const row = rows[0];
        const valid =
          row.id === id &&
          typeof row.rollout_path === "string" &&
          row.rollout_path.length <= 16384 &&
          !row.rollout_path.includes("\0") &&
          isAbsolute(row.rollout_path) &&
          (row.archived === 0 || row.archived === 1);
        // Existing but unusable selection must not fall back to a stale snapshot.
        staged.set(id, {
          state: "selected",
          path: valid ? (row.rollout_path as string) : "",
          archived: row.archived === 1
        });
      } else staged.set(id, { state: "selected", path: "", archived: false });
    }
    return staged;
  });
  return selected ?? result;
}
