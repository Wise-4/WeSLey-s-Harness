import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "../errors.js";
import type { MemoryContext, MemoryScopeFilter, MemorySectionSelector } from "@myharness/shared";
import { readMemoryProfile } from "../runtime/memory-context.js";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { memoryProfileSaveInput, memoryProfileTarget, memoryUndoInput } from "../runtime/inputs.js";
import { memoryProfileDocPrefix } from "../storage/knowledge.js";
import { importKnowledgePath, knowledgeImportLimits, resyncKnowledgeDoc, saveKnowledgeNote } from "../storage/knowledge-import.js";
import { httpNumber, httpString, readJsonBody, respond } from "./http-common.js";

function memoryScope(value: unknown, filter = true): MemoryScopeFilter {
  if (value === "room" || value === "workspace" || value === "global" || filter && value === "all") return value;
  throw new HttpError(400, "Invalid knowledge scope");
}

function memoryContext(runtime: RoomRuntime, workspace: unknown, room: unknown, scope: MemoryScopeFilter): MemoryContext {
  const workspaceId = workspace === undefined ? undefined : httpString(workspace, "workspaceId", 128);
  const roomId = room === undefined ? undefined : httpString(room, "roomId", 128);
  if ((scope === "workspace" || scope === "room" || roomId) && !workspaceId) throw new HttpError(400, "workspaceId is required");
  if (scope === "room" && !roomId) throw new HttpError(400, "roomId is required");
  if (workspaceId && !runtime.store.workspaces.getWorkspace(workspaceId)) throw new HttpError(404, "Memory context not found");
  if (roomId && runtime.store.rooms.getRoom(roomId)?.workspaceId !== workspaceId) throw new HttpError(404, "Memory context not found");
  return { workspaceId, roomId };
}

function memoryTags(input: unknown): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 16) throw new HttpError(400, "Invalid tags");
  return [...new Set(input.map((tag) => httpString(tag, "tag", 80).trim()))];
}

function queryMemoryContext(runtime: RoomRuntime, url: URL, scope: MemoryScopeFilter = "all"): MemoryContext {
  return memoryContext(runtime, url.searchParams.get("workspaceId") ?? undefined, url.searchParams.get("roomId") ?? undefined, scope);
}

function syncMemory(runtime: RoomRuntime, context: MemoryContext, scope: MemoryScopeFilter): void {
  if (scope === "all" || scope === "global") readMemoryProfile(runtime.memoryProfiles, "preference");
  if (context.workspaceId && (scope === "all" || scope === "workspace")) readMemoryProfile(runtime.memoryProfiles, "facts", context.workspaceId);
}

async function handleMemoryCases(runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[]): Promise<boolean> {
  const [, , action, id] = parts;
  const query = url.searchParams;
  const method = request.method;
  const store = runtime.store;
  if (action === "cases" && method === "GET" && parts.length === 3) {
    const workspaceId = queryMemoryContext(runtime, url, "workspace").workspaceId!;
    const before = query.has("beforeId") ? httpNumber(query.get("beforeId")!, "beforeId", 1) : Number.MAX_SAFE_INTEGER;
    const limit = httpNumber(query.get("limit") ?? "12", "limit", 1, 50);
    const archive = query.get("archive") ?? "active";
    if (archive !== "active" && archive !== "archived" && archive !== "all") throw new HttpError(400, "Invalid work experience archive filter");
    return respond(response, 200, await runtime.handoffs.list(workspaceId, before, limit, archive));
  }
  if (action === "cases" && method === "POST" && id && parts.length === 4) {
    const body = await readJsonBody(request, 4096) as Record<string, unknown>;
    if (!body || typeof body.excluded !== "boolean" || Object.keys(body).length !== 2) throw new HttpError(400, "Invalid task selection");
    await runtime.handoffs.memory.ready();
    const room = runtime.getRoom(httpString(body.roomId, "roomId", 128));
    if (room.archivedAt != null || !store.tasks.setExcluded(room.id, httpNumber(id, "id", 1), body.excluded)) {
      throw new HttpError(409, "原任务已变化或房间已归档，请重新核对。");
    }
    return respond(response, 200, { changed: true });
  }
  return false;
}

async function handleMemoryCandidates(runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[]): Promise<boolean> {
  const [, , action, id] = parts;
  const method = request.method;
  const store = runtime.store;
  if (action === "candidates" && method === "GET" && parts.length === 3) {
    const workspaceId = queryMemoryContext(runtime, url, "workspace").workspaceId!;
    return respond(response, 200, { candidates: store.memory.candidates(workspaceId), semantic: runtime.recall.state });
  }
  if (action === "candidates" && method === "POST" && id && parts.length === 4) {
    const body = await readJsonBody(request, 4096) as Record<string, unknown>;
    if (!body || (body.action !== "accept" && body.action !== "dismiss")) throw new HttpError(400, "Invalid decision");
    const room = runtime.getRoom(httpString(body.roomId, "roomId", 128));
    const text = body.content === undefined ? undefined : httpString(body.content, "content", 512);
    const resolved = await runtime.retention.resolve(room, httpNumber(id, "id", 1), body.action, text);
    return respond(response, 200, resolved);
  }
  return false;
}

async function handleMemoryProfile(runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[]): Promise<boolean> {
  const [, , action] = parts;
  const method = request.method;
  if (action !== "profile" || parts.length !== 3 || (method !== "GET" && method !== "PUT")) return false;
  const target = memoryProfileTarget(url.searchParams.get("target"));
  if (target === "preference" && url.searchParams.has("workspaceId")) throw new HttpError(400, "Personal preference is global");
  const workspaceId = target === "facts" ? queryMemoryContext(runtime, url, "workspace").workspaceId : undefined;
  if (method === "GET") {
    return respond(response, 200, runtime.memoryProfiles.read(target, workspaceId));
  }
  if (target === "preference") throw new HttpError(403, "Ask the room lead to update global preferences");
  const { markdown, expectedRevision } = memoryProfileSaveInput(await readJsonBody(request));
  const saved = await runtime.memoryProfiles.save(target, workspaceId, markdown, expectedRevision);
  return respond(response, 200, saved);
}

async function handleMemoryUndo(runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, parts: string[]): Promise<boolean> {
  if (parts[2] !== "undo" || parts.length !== 3 || request.method !== "POST") return false;
  const { roomId, eventId } = memoryUndoInput(await readJsonBody(request, 4096));
  const undone = await runtime.undoMemoryWrite(roomId, eventId);
  return respond(response, 200, undone);
}

async function handleMemoryCollection(runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[]): Promise<boolean> {
  const [, , action, id, extra] = parts;
  const query = url.searchParams;
  const method = request.method;
  const store = runtime.store;
  if (method === "GET" && parts.length === 2) {
    const scope = memoryScope(query.get("scope") ?? "all");
    const visible = queryMemoryContext(runtime, url, scope);
    const limit = httpNumber(query.get("limit") ?? "20", "limit", 1, 100);
    const offset = httpNumber(query.get("offset") ?? "0", "offset", 0);
    const search = query.get("query")?.trim();
    const archive = query.get("archive") ?? "active";
    if (archive !== "active" && archive !== "archived" && archive !== "all") throw new HttpError(400, "Invalid memory archive filter");
    syncMemory(runtime, visible, scope);
    return respond(response, 200, search
      ? { hits: await runtime.recall.search(visible, httpString(search, "query", 4096), scope, limit, offset,
        Number.MAX_SAFE_INTEGER, false, archive) }
      : { docs: store.memory.listKnowledge(visible, scope, limit, offset, archive) });
  }
  if (method === "POST" && action === "docs" && id && extra === "archive" && parts.length === 5) {
    const visible = queryMemoryContext(runtime, url);
    const docId = httpString(id, "docId", 128);
    if (docId.startsWith(memoryProfileDocPrefix)) throw new HttpError(400, "Managed memory profiles cannot be archived");
    if (!store.memory.getKnowledgeDocSource(visible, docId)) throw new HttpError(404, "Memory document not found");
    return respond(response, 200, { archived: store.memory.setKnowledgeArchived(id, Date.now()) });
  }
  if (method === "POST" && action === "docs" && id && extra === "restore" && parts.length === 5) {
    const visible = queryMemoryContext(runtime, url);
    const docId = httpString(id, "docId", 128);
    if (docId.startsWith(memoryProfileDocPrefix)) throw new HttpError(400, "Managed memory profiles cannot be archived");
    if (!store.memory.getKnowledgeDocSource(visible, docId)) throw new HttpError(404, "Memory document not found");
    return respond(response, 200, { restored: store.memory.setKnowledgeArchived(id, null) });
  }
  if (method === "GET" && action === "section" && parts.length === 3) {
    const itemId = query.get("itemId");
    const docId = query.get("docId");
    const sectionPath = query.get("sectionPath");
    if ((itemId === null) === (docId === null) || sectionPath !== null && docId === null) {
      throw new HttpError(400, "Specify itemId or docId with an optional sectionPath");
    }
    const selector: MemorySectionSelector = itemId !== null ? { itemId: httpNumber(itemId, "itemId", 1) } : {
      docId: httpString(docId, "docId", 128),
      sectionPath: sectionPath === null ? undefined : httpString(sectionPath, "sectionPath", 4096),
    };
    const visible = queryMemoryContext(runtime, url);
    syncMemory(runtime, visible, "all");
    const section = store.memory.readMemorySection(visible, selector);
    if (!section) throw new HttpError(404, "Memory section not found");
    return respond(response, 200, section);
  }
  if (method === "DELETE" && id && parts.length === 4 && (action === "docs" || action === "items")) {
    const visible = queryMemoryContext(runtime, url);
    const deleted = action === "docs" ? store.memory.deleteKnowledgeDoc(visible, httpString(id, "docId", 128))
      : store.memory.deleteMemoryItem(visible, httpNumber(id, "itemId", 1));
    if (!deleted) throw new HttpError(404, "Memory entry not found");
    return respond(response, 200, { deleted: true });
  }
  return false;
}

async function handleMemoryWrites(runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[]): Promise<boolean> {
  const [, , action, id, extra] = parts;
  const store = runtime.store;
  const controller = new AbortController();
  const excludeManaged = (path: string) => runtime.memoryProfiles.isManagedPath(path);
  const cancel = () => { if (!response.writableEnded) controller.abort(); };
  response.on("close", cancel);
  try {
    if (action === "docs" && id && extra === "resync" && parts.length === 5) {
      const resynced = await resyncKnowledgeDoc(store, queryMemoryContext(runtime, url),
        httpString(id, "docId", 128), controller.signal, excludeManaged);
      return respond(response, 200, resynced);
    }
    if (parts.length === 3 && (action === "notes" || action === "import-path")) {
      const value = await readJsonBody(request, action === "notes" ? knowledgeImportLimits.bytes * 6 + 16 * 1024 : 64 * 1024);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Expected a JSON object");
      const body = value as Record<string, unknown>;
      const scope = memoryScope(body.scope, false);
      if (scope === "all") throw new HttpError(400, "Invalid import scope");
      const visible = memoryContext(runtime, body.workspaceId, body.roomId, scope);
      const target = {
        scope, workspaceId: scope === "global" ? undefined : visible.workspaceId, roomId: scope === "room" ? visible.roomId : undefined,
        tags: memoryTags(body.tags),
      };
      controller.signal.throwIfAborted();
      if (action === "notes") {
        if (typeof body.text !== "string") throw new HttpError(400, "Knowledge text is required");
        return respond(response, 201, saveKnowledgeNote(store, target, httpString(body.title, "title", 512).trim(), body.text));
      }
      if (scope === "room") throw new HttpError(400, "Invalid import scope");
      const imported = await importKnowledgePath(store, { ...target, scope }, httpString(body.path, "path", 4096), controller.signal, excludeManaged);
      return respond(response, 200, imported);
    }
    throw new HttpError(404, "Route not found");
  } finally {
    response.off("close", cancel);
  }
}

export async function handleMemoryRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  if (parts[1] !== "memory") return false;
  const action = parts[2];
  switch (action) {
    case "cases":
      return handleMemoryCases(runtime, request, response, url, parts);
    case "candidates":
      return handleMemoryCandidates(runtime, request, response, url, parts);
    case "profile":
      return handleMemoryProfile(runtime, request, response, url, parts);
    case "undo":
      return handleMemoryUndo(runtime, request, response, parts);
    case "section":
    case "items":
      return handleMemoryCollection(runtime, request, response, url, parts);
    case "docs":
      if (request.method === "POST" && parts[3] && parts[4] === "resync" && parts.length === 5) {
        return handleMemoryWrites(runtime, request, response, url, parts);
      }
      return handleMemoryCollection(runtime, request, response, url, parts);
    case "notes":
    case "import-path":
      return request.method === "POST" && parts.length === 3
        ? handleMemoryWrites(runtime, request, response, url, parts)
        : false;
    case undefined:
      return parts.length === 2 && request.method === "GET"
        ? handleMemoryCollection(runtime, request, response, url, parts)
        : false;
    default:
      return false;
  }
}
