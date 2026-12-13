import type { MemoryProfileTarget } from "@myharness/shared";
import type { RoomDetail, RoomHistoryPage, RoomSummary } from "./types.js";

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function api<T>(
  path: string,
  options: { body?: unknown; method?: "POST" | "PUT" | "PATCH" | "DELETE"; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  const { body, method, signal } = options;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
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
export const roomEventsPath = (roomId: string, key: "beforeId" | "aroundId" | "afterId", id: number, limit = 50) =>
  roomPath(roomId) + "/events?" + new URLSearchParams({ [key]: String(id), limit: String(limit) });
export async function openHistory(roomId: string, eventId: number, signal: AbortSignal, limit?: number): Promise<RoomDetail> {
  const { room, ...history } = await api<RoomHistoryPage & { room: RoomSummary }>(
    roomEventsPath(roomId, "aroundId", eventId, limit), { signal });
  return { ...room, events: [], sessions: [], liveTurns: [], streamSeq: 0, history, openingHistory: true };
}
export const roomTerminalPath = (roomId: string, action: "state" | "run" | "stop") =>
  roomPath(roomId) + "/terminal/" + action;
export const roomAttachmentUrl = (roomId: string, imageId: string) => "/api" + roomPath(roomId) + "/attachments/" + encodeURIComponent(imageId);
export const workspacePath = (workspaceId: string) => "/workspaces/" + encodeURIComponent(workspaceId);
export const workspaceRooms = (workspaceId: string) => workspacePath(workspaceId) + "/rooms";
export const memoryProfilePath = (target: MemoryProfileTarget, workspaceId: string) => "/memory/profile?" +
  new URLSearchParams(target === "facts" ? { target, workspaceId } : { target });
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
