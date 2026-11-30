import { stat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readMainSessionSelection } from "../main-session-selection.js";

/** Display is durable native branch history, never the compacted model context.
 * Reading the selected branch also avoids a stale messages.json after a media
 * upgrade. Native compaction entries remain intact for the normal UI adapter.
 */
export async function readImportedDisplayHistory(
  workspaceRoot: string,
  taskId: string
): Promise<unknown[] | undefined> {
  try {
    const info = await stat(join(workspaceRoot, taskId, "imports", "codex", "manifest.json"));
    if (!info.isFile()) throw new Error("Invalid imported history manifest");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const selected = await readMainSessionSelection(workspaceRoot, taskId);
  if (!selected) throw new Error("Imported display history has no selected native session");
  return SessionManager.open(selected.sessionFile, dirname(selected.sessionFile)).getBranch();
}
