import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import type { TaskCreationRequest, TaskCreationService } from "./task-creation-service.js";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new HttpError(400, "高级选项必须是对象");
  return value as Record<string, unknown>;
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value) || value === "..")
    throw new HttpError(400, "无效的任务或项目身份");
  return value;
}
/** Validate the public advanced creation body before any task or copy is created. */
export function parseTaskCreationRequest(body: Record<string, unknown>): TaskCreationRequest {
  const advanced = object(body.advanced);
  for (const key of Object.keys(advanced))
    if (!["parentTaskId", "workspaceFork", "context"].includes(key)) throw new HttpError(400, "未知高级选项");
  if (advanced.workspaceFork !== undefined && typeof advanced.workspaceFork !== "boolean")
    throw new HttpError(400, "workspaceFork 必须是布尔值");
  const goal = typeof body.goal === "string" ? body.goal.trim() : "";
  if (!goal || goal.length > 4000 || goal.includes("\0")) throw new HttpError(400, "任务目标为空或超过限制");
  let context: TaskCreationRequest["advanced"]["context"];
  if (advanced.context !== undefined) {
    const value = object(advanced.context);
    for (const key of Object.keys(value))
      if (!["sourceTaskIds", "description"].includes(key)) throw new HttpError(400, "未知上下文选项");
    if (!Array.isArray(value.sourceTaskIds) || !value.sourceTaskIds.length || value.sourceTaskIds.length > 32)
      throw new HttpError(400, "请选择1至32个上下文来源");
    const ids = value.sourceTaskIds.map(identifier);
    if (new Set(ids).size !== ids.length) throw new HttpError(400, "上下文来源不能重复");
    if (
      value.description !== undefined &&
      (typeof value.description !== "string" ||
        value.description.length > 4000 ||
        value.description.includes("\0"))
    )
      throw new HttpError(400, "上下文描述无效或超过限制");
    context = {
      sourceTaskIds: ids,
      ...(typeof value.description === "string" ? { description: value.description } : {})
    };
  }
  return {
    taskId: identifier(body.taskId),
    projectId: identifier(body.projectId),
    goal,
    ...(body.requestId !== undefined ? { requestId: identifier(body.requestId) } : {}),
    advanced: {
      ...(advanced.parentTaskId !== undefined ? { parentTaskId: identifier(advanced.parentTaskId) } : {}),
      ...(advanced.workspaceFork !== undefined ? { workspaceFork: advanced.workspaceFork } : {}),
      ...(context ? { context } : {})
    }
  };
}

/** Optional independent endpoint; ordinary /api/tasks may call the same parser/service.
 * The application must perform its existing Host/Origin/auth checks first. */
export async function handleTaskCreationRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: TaskCreationService
): Promise<boolean> {
  if (url.pathname !== "/api/tasks/advanced" || request.method !== "POST") return false;
  try {
    const value = parseTaskCreationRequest(await readJsonBody(request));
    sendJson(response, 201, { task: await service.create(value) });
  } catch (error) {
    sendJson(response, error instanceof HttpError ? error.status : 500, {
      error: error instanceof HttpError ? error.message : "任务创建失败"
    });
  }
  return true;
}
