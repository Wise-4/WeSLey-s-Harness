import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "../errors.js";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { roomInput, workspaceInput, workspaceSettingsInput, workerExperienceInput } from "../runtime/inputs.js";
import { httpNumber, httpString, readJsonBody, respond } from "./http-common.js";
import { workspaceDirectories } from "./workspace-directories.js";

export async function handleWorkspaceRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  const [, resource, id, action, key] = parts;
  const get = request.method === "GET";
  const post = request.method === "POST";
  if (resource !== "workspaces") return false;
  if (parts.length === 2) {
    if (get) {
      return respond(response, 200, runtime.store.workspaces.listWorkspaces(url.searchParams.get("includeDeleted") === "1"));
    }
    if (post) {
      const input = workspaceInput(await readJsonBody(request));
      const registered = await runtime.registerWorkspace(input);
      return respond(response, 201, registered);
    }
  }
  if (get && id === "directories" && parts.length === 3) {
    return respond(response, 200, await workspaceDirectories(url.searchParams.get("path")));
  }
  if (!id) return false;
  if (action === "worker-feedback" && key && parts.length === 5 && (get || request.method === "PUT")) {
    if (!runtime.store.workspaces.getWorkspace(id) || !runtime.store.roles.getRole(key)) throw new HttpError(404, "Workspace or role not found");
    if (get) {
      return respond(response, 200, runtime.store.workers.workerFeedback(id, key));
    }
    const { note, expectedRevision } = workerExperienceInput(await readJsonBody(request));
    const saved = runtime.store.workers.saveWorkerExperience(id, key, note, expectedRevision);
    if (!saved) throw new HttpError(409, "Worker experience changed. Reopen the role settings to load the current note.");
    return respond(response, 200, saved);
  }
  if (request.method === "PATCH" && parts.length === 3) {
    const input = workspaceSettingsInput(await readJsonBody(request));
    const updated = await runtime.updateWorkspace(id, input);
    return respond(response, 200, updated);
  }
  if (request.method === "DELETE" && parts.length === 3) {
    const deleted = await runtime.deleteWorkspace(id);
    return respond(response, 200, deleted);
  }
  if (post && action === "restore" && parts.length === 4) {
    const restored = await runtime.restoreWorkspace(id);
    return respond(response, 200, restored);
  }
  if (action === "rooms" && parts.length === 4) {
    if (get) {
      if (!runtime.store.workspaces.getWorkspace(id)) throw new HttpError(404, "Workspace not found");
      const archive = url.searchParams.get("archive") ?? "active";
      if (archive !== "active" && archive !== "archived" && archive !== "all") throw new HttpError(400, "Invalid archive filter");
      return respond(response, 200, runtime.store.rooms.listRooms(id, archive).map(room => runtime.roomSummary(room)));
    }
    if (post) {
      const input = roomInput(await readJsonBody(request));
      const created = await runtime.createRoom(id, input.title, input.projectRoot);
      runtime.broadcast("workspace.rooms_changed", { workspaceId: id, roomId: created.id, action: "created" });
      return respond(response, 201, runtime.roomSummary(runtime.getRoom(created.id)));
    }
  }
  if (get && action === "room-search" && parts.length === 4) {
    if (!runtime.store.workspaces.getWorkspace(id)) throw new HttpError(404, "Workspace not found");
    const query = httpString(url.searchParams.get("query"), "query", 512);
    const beforeId = httpNumber(url.searchParams.get("beforeId") ?? String(Number.MAX_SAFE_INTEGER), "beforeId", 1);
    const limit = httpNumber(url.searchParams.get("limit") ?? "20", "limit", 1, 50);
    return respond(response, 200, runtime.store.rooms.searchRooms(id, query, beforeId, limit));
  }
  if (get && action === "events" && key && parts.length === 5) {
    const eventId = Number(key);
    if (!/^\d+$/.test(key) || !Number.isSafeInteger(eventId) || eventId <= 0) throw new HttpError(400, "Invalid event ID");
    return respond(response, 200, await runtime.getMemorySource(id, eventId));
  }
  return false;
}
