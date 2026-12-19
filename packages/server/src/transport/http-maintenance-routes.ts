import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "../errors.js";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { operatorInstructionsInput } from "../runtime/inputs.js";
import { readJsonBody, respond } from "./http-common.js";

function whitelist(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item)) {
    throw new HttpError(400, field + " must be an explicit array of IDs");
  }
  return value as string[];
}

export async function handleMaintenanceRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  const [, resource, id] = parts;
  const get = request.method === "GET";
  const post = request.method === "POST";
  if (resource === "maintenance" && id === "archive-preview" && get && parts.length === 3) {
    const before = Date.parse(url.searchParams.get("before") ?? "");
    if (!Number.isFinite(before)) throw new HttpError(400, "before must be an ISO timestamp");
    const roomIds = url.searchParams.has("roomId") ? url.searchParams.getAll("roomId") : undefined;
    const docIds = url.searchParams.has("docId") ? url.searchParams.getAll("docId") : undefined;
    return respond(response, 200, runtime.archivePreview(before, url.searchParams.get("workspaceId") ?? undefined, roomIds, docIds));
  }
  if (resource === "maintenance" && id === "archive" && post && parts.length === 3) {
    const body = await readJsonBody(request) as Record<string, unknown>;
    if (body?.confirm !== true) throw new HttpError(400, "Set confirm=true to archive the previewed scope");
    const before = typeof body.before === "string" ? Date.parse(body.before) : Number(body.before);
    if (!Number.isFinite(before)) throw new HttpError(400, "before must be an ISO timestamp");
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : undefined;
    const roomIds = whitelist(body.roomIds, "roomIds");
    const docIds = whitelist(body.docIds, "docIds");
    const archived = await runtime.archiveHistory({ before, workspaceId, roomIds, docIds });
    return respond(response, 200, archived);
  }
  if (resource === "instructions" && parts.length === 2) {
    if (get) {
      return respond(response, 200, runtime.store.workspaces.operatorInstructions());
    }
    if (request.method === "PUT") {
      const { text, scope, expectedRevision } = operatorInstructionsInput(await readJsonBody(request));
      const saved = runtime.store.workspaces.saveOperatorInstructions(text, scope, expectedRevision);
      if (!saved) throw new HttpError(409, "Personal instructions changed. Reload the latest version before saving.");
      return respond(response, 200, saved);
    }
  }
  return false;
}
