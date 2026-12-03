import type { MemoryProfileTarget } from "@myharness/shared";

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function api<T>(
  path: string,
  options: { body?: unknown; method?: "POST" | "PUT" | "PATCH" | "DELETE"; signal?: AbortSignal } = {},
): Promise<T> {
  const { body, method, signal } = options;
  const timeout = AbortSignal.timeout(20_000);
  const response = await fetch("/api" + path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    ...(body !== undefined && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.headers.get("Content-Type")?.includes("application/json")) {
    throw new ApiError(response.status, "无法读取 daemon 响应，请确认本地服务已启动。");
  }
  const result = await response.json();
  if (!response.ok) throw new ApiError(response.status, result?.error ?? ("请求失败 HTTP " + response.status));
  return result as T;
}

export const roomPath = (roomId: string) => "/rooms/" + encodeURIComponent(roomId);
export const roomEventsPath = (roomId: string, beforeId: number) =>
  roomPath(roomId) + "/events?" + new URLSearchParams({ beforeId: String(beforeId), limit: "50" });
export const roomTerminalPath = (roomId: string, action: "state" | "run" | "stop") =>
  roomPath(roomId) + "/terminal/" + action;
export const roomAttachmentUrl = (roomId: string, imageId: string) => "/api" + roomPath(roomId) + "/attachments/" + encodeURIComponent(imageId);
export const workspacePath = (workspaceId: string) => "/workspaces/" + encodeURIComponent(workspaceId);
export const workspaceRooms = (workspaceId: string) => workspacePath(workspaceId) + "/rooms";
export const workspaceToolGrants = (workspaceId: string) => workspacePath(workspaceId) + "/tool-grants";
export const memoryProfilePath = (target: MemoryProfileTarget, workspaceId: string) => "/memory/profile?" +
  new URLSearchParams(target === "facts" ? { target, workspaceId } : { target });
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
