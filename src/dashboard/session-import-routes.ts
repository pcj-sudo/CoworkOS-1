import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, isAbsolute } from "node:path";
import { createCodexDiscovery } from "../runtime/session-import/codex-discovery.js";
import { createSessionImportService } from "../runtime/session-import/import-service.js";
import type { TaskMetadata } from "../workspace/workspace-store.js";
import type { createWorkspaceDirectory } from "./workspace-directory.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";

type Directory = ReturnType<typeof createWorkspaceDirectory>;
export interface SessionImportRoutePorts {
  workspaceRoot(): string;
  normalizeModel(value: unknown): string | undefined;
  withApplicationProjectLock: Directory["withApplicationProjectLock"];
  applicationProjectForRoot: Directory["applicationProjectForRoot"];
  createProject: Directory["createProject"];
  resolveWorkspacePath(value: unknown): Promise<string>;
}

/** The outer Dashboard dispatcher authenticates requests before this router. */
export function createSessionImportRoutes(ports: SessionImportRoutePorts) {
  type Service = ReturnType<typeof createSessionImportService>;
  const services = new Map<string, Service>();
  const sources = new Map<
    string,
    {
      service: Service;
      root: string;
      title?: string;
      cwd?: string;
      sourceProject?: { name: string; rootPath?: string } | null;
    }
  >();
  let discovery: ReturnType<typeof createCodexDiscovery> | undefined;
  const localDiscovery = () => (discovery ??= createCodexDiscovery());
  const operations = new Map<string, Service>();
  const serviceFor = (root: string) => {
    let service = services.get(root);
    if (!service) {
      service = createSessionImportService({ workspaceRoot: root });
      services.set(root, service);
    }
    return service;
  };
  const text = (value: unknown, label: string) => {
    if (typeof value !== "string" || !value.trim() || value.length > 4096 || value.includes("\0"))
      throw new HttpError(400, `${label} 无效`);
    return value.trim();
  };
  return async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> => {
    if (!url.pathname.startsWith("/api/session-import/")) return false;
    try {
      if (url.pathname === "/api/session-import/discover" && request.method === "GET") {
        const result = await localDiscovery().discover();
        sendJson(response, 200, {
          catalogMode: result.catalogMode,
          sessions: result.sessions
            .filter(
              (session) =>
                session.userVisible !== false &&
                (url.searchParams.get("includeArchived") === "true" || !session.archived)
            )
            .map((session) => ({
              sourceProject: session.sourceProject,
              sourceId: session.sourceId,
              title: session.title,
              updatedAt: session.updatedAt,
              createdAt: session.createdAt,
              cwd: session.cwd,
              threadId: session.threadId,
              status: session.status,
              reason: session.reason,
              archived: session.archived,
              logicalId: session.logicalId,
              currentSourceId: session.currentSourceId,
              selectionState: session.selectionState,
              selectionSource: session.selectionSource,
              versionCount: session.versionCount,
              versions: session.versions?.map((version) => ({
                sourceId: version.sourceId,
                title: version.title,
                updatedAt: version.updatedAt,
                createdAt: version.createdAt,
                cwd: version.cwd,
                status: version.status,
                reason: version.reason,
                archived: version.archived
              }))
            })),
          roots: result.roots,
          truncated: result.truncated
        });
        return true;
      }
      if (url.pathname === "/api/session-import/preview" && request.method === "POST") {
        const body = await readJsonBody(request, 64 * 1024);
        if (body.consent !== true) throw new HttpError(400, "请明确同意读取所选来源文件");
        const selected =
          body.sourceId === undefined
            ? undefined
            : await localDiscovery().resolve(text(body.sourceId, "会话标识"), {
                explicitVersion: body.explicitVersion === true
              });
        if (selected && (body.sourcePath !== undefined || body.scope !== undefined))
          throw new HttpError(400, "发现的会话不能被替换为客户端文件路径");
        if (selected?.status === "unsupported-required-format")
          throw new HttpError(400, selected.reason || "此会话格式尚不支持导入");
        const path = selected ? selected.sourcePath : text(body.sourcePath, "来源路径");
        const scope = selected
          ? { kind: "file", path }
          : (body.scope as { kind?: unknown; path?: unknown } | undefined);
        if (!isAbsolute(path) || scope?.kind !== "file" || scope.path !== path)
          throw new HttpError(400, "请选择一个本机绝对文件路径，并确认相同的读取范围");
        const root = ports.workspaceRoot();
        const service = serviceFor(root);
        const preview = await service.preview({
          sourcePath: path,
          scope: { kind: "file", path },
          selfContained: selected ? true : body.selfContained === true,
          ...(selected ? { codexRoot: selected.codexRoot } : {})
        });
        sources.set(preview.sourceHandle, {
          service,
          root,
          title: selected?.title,
          cwd: selected?.cwd,
          sourceProject: selected?.sourceProject
        });
        sendJson(response, 200, { ...preview, workspaceRoot: root });
        return true;
      }
      if (url.pathname === "/api/session-import/prepare" && request.method === "POST") {
        const body = await readJsonBody(request, 64 * 1024);
        const source = sources.get(text(body.sourceHandle, "来源标识"));
        if (!source) throw new HttpError(404, "预览已过期，请重新选择来源文件");
        if (body.expectedWorkspaceRoot !== source.root || ports.workspaceRoot() !== source.root)
          throw new HttpError(409, "当前工作区已改变，请重新预览后导入");
        if (body.api !== "openai-responses" && body.api !== "openai-completions")
          throw new HttpError(400, "请选择目标模型协议");
        if (body.strategy !== "auto" && body.strategy !== "T")
          throw new HttpError(400, "不支持的工具历史策略");
        const model = ports.normalizeModel(text(body.model, "目标模型"));
        if (!model) throw new HttpError(400, "请选择目标模型");
        const prepare = async (metadata: TaskMetadata) => {
          const journal = await source.service.prepare({
            sourceHandle: text(body.sourceHandle, "来源标识"),
            revision: text(body.revision, "来源版本"),
            api: body.api as "openai-responses" | "openai-completions",
            strategy: body.strategy as "auto" | "T",
            // HTTP clients cannot attest that the real provider preserves native tool history.
            nativeToolsVerified: false,
            metadata: { ...metadata, goal: source.title || metadata.goal, model }
          });
          operations.set(journal.importId, source.service);
          return journal;
        };
        if (body.projectAssignment !== undefined && body.projectAssignment !== "source")
          throw new HttpError(400, "不支持的项目归属方式");
        if (body.projectAssignment === "source" && body.projectId)
          throw new HttpError(400, "保留来源项目不能同时指定另一个目标项目");
        const prepareProject = (projectId: string) =>
          ports.withApplicationProjectLock(projectId, (project) =>
            prepare({
              projectId: project.projectId,
              projectDirectory: project.projectDirectory,
              projectCatalogPath: project.projectCatalogPath
            })
          );
        if (body.projectAssignment === "source" && source.sourceProject && !source.sourceProject.rootPath)
          throw new HttpError(400, "来源项目元数据或根目录不可用，请选择目标项目或当前工作区");
        let result;
        if (body.projectId) result = await prepareProject(text(body.projectId, "项目"));
        else if (
          body.projectAssignment === "source" &&
          (source.sourceProject?.rootPath || (source.sourceProject === undefined && source.cwd))
        ) {
          let directory: string;
          try {
            directory = await ports.resolveWorkspacePath(source.sourceProject?.rootPath ?? source.cwd);
          } catch {
            throw new HttpError(400, "来源项目文件夹不在本机或无法访问，请选择目标项目或当前工作区");
          }
          let project = await ports.applicationProjectForRoot(directory);
          if (!project) {
            try {
              await ports.createProject({
                projectName: (source.sourceProject?.name || basename(directory) || "导入项目").slice(0, 120),
                projectDirectory: directory
              });
            } catch (error) {
              // Another import can register the same source project concurrently.
              project = await ports.applicationProjectForRoot(directory);
              if (!project) throw error;
            }
            project ??= await ports.applicationProjectForRoot(directory);
          }
          if (!project) throw new HttpError(409, "来源项目尚未建立，请刷新后重试");
          result = await prepareProject(project.projectId);
        } else result = await prepare({});
        sendJson(response, 200, result);
        return true;
      }
      const match = url.pathname.match(
        /^\/api\/session-import\/([^/]+)\/(status|commit|cancel|report|detail)$/
      );
      if (match) {
        const importId = text(decodeURIComponent(match[1]), "导入标识");
        const action = match[2];
        const read = ["status", "report", "detail"].includes(action);
        if (request.method !== (read ? "GET" : "POST")) throw new HttpError(405, "请求方法不支持");
        // Persisted journals remain readable after restart, in the trusted current workspace only.
        const service = operations.get(importId) ?? serviceFor(ports.workspaceRoot());
        const offset = action === "detail" ? Number(url.searchParams.get("offset") ?? 0) : 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, "导入报告的位置无效");
        const result =
          action === "commit"
            ? await service.commit(importId)
            : action === "cancel"
              ? await service.cancel(importId)
              : action === "report"
                ? await service.reportSummary(importId)
                : action === "detail"
                  ? await service.detail(importId, offset)
                  : await service.status(importId);
        sendJson(response, 200, result);
        return true;
      }
      throw new HttpError(404, "找不到导入操作");
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const failure = error as Error & { status?: number; code?: string };
      const fileError =
        failure.code === "ENOENT"
          ? { status: 404, message: "所选文件或导入记录不存在" }
          : failure.code === "EACCES" || failure.code === "EPERM"
            ? { status: 403, message: "无法访问所选文件或导入记录" }
            : undefined;
      sendJson(response, fileError?.status ?? failure.status ?? 400, {
        error: fileError?.message ?? failure.message ?? "会话导入失败",
        ...(failure.code ? { code: failure.code } : {})
      });
      return true;
    }
  };
}
