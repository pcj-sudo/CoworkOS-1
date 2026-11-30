import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  upgradeImportedSession,
  type ImportedSessionUpgradeInput
} from "../runtime/session-import/upgrade-imported-session.js";
import { importHash } from "../storage/session-import-store.js";
import { readMainSessionSelection } from "../runtime/main-session-selection.js";
import type { createWorkspaceDirectory } from "./workspace-directory.js";
import { HttpError } from "./http.js";

type Directory = ReturnType<typeof createWorkspaceDirectory>;
export interface SessionImportUpgradePorts {
  directory: Pick<Directory, "withTaskProjectLock" | "locateTask">;
  withIdleProjectTasks<T>(taskIds: string[], action: () => Promise<T>): Promise<T>;
}
export interface SessionImportUpgradeRequest {
  requestId: string;
  expectedSessionFile: string;
  expectedSessionSha256: string;
  expectedManifestSha256: string;
}

/** Upgrade model media in the same Task only under the normal project/Run admission.
 * No model call, user input or retry is submitted by this operation.
 */
export function createSessionImportUpgradeService(ports: SessionImportUpgradePorts) {
  return {
    async inspect(taskId: string): Promise<SessionImportUpgradeRequest> {
      const location = await ports.directory.locateTask(taskId);
      const selected = await readMainSessionSelection(location.workspaceRoot, taskId);
      if (!selected) throw new HttpError(409, "导入会话尚未选定，不能升级");
      return {
        requestId: "",
        expectedSessionFile: selected.sessionFile,
        expectedSessionSha256: importHash(await readFile(selected.sessionFile)),
        expectedManifestSha256: importHash(
          await readFile(join(location.workspaceRoot, taskId, "imports", "codex", "manifest.json"))
        )
      };
    },
    async upgrade(taskId: string, request: SessionImportUpgradeRequest) {
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(request.requestId)) throw new HttpError(400, "无效的升级请求身份");
      return ports.directory.withTaskProjectLock(taskId, () =>
        ports.withIdleProjectTasks([taskId], async () => {
          const location = await ports.directory.locateTask(taskId);
          if (!["created", "failed", "completed", "cancelled"].includes(location.task.status))
            throw new HttpError(409, "请先停止会话及后台工作，再升级导入记录");
          const input: ImportedSessionUpgradeInput = {
            workspaceRoot: location.workspaceRoot,
            taskId,
            ...request
          };
          return upgradeImportedSession(input);
        })
      );
    }
  };
}
