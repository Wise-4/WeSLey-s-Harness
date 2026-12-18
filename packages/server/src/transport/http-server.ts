import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { isAbsolute, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { WebSocket, WebSocketServer } from "ws";
import { isRoomActivity, type MemoryContext, type MemoryScopeFilter, type MemorySectionSelector,
  type RoomActivityUpdate, type RoomStateChanged, type WsEnvelope } from "@myharness/shared";
import {
  decisionInput, deliveryHeadsInput, deliveryTargetInput, diffReviewCreateInput, diffReviewDeleteInput, diffReviewDispatchInput, diffReviewResolveInput, diffReviewUpdateInput,
  HttpError, endTaskInput, roomResumeInput, memoryInput, memoryProfileSaveInput, memoryProfileTarget, memoryUndoInput, messageInput, overrideInput, revertInput, roleInput, roomInput,
  operatorInstructionsInput, processAcknowledgementInput, roomUpdateInput, workerExperienceInput, workspaceInput, workspaceOpenInput, workspaceSettingsInput, worktreeRemovalInput,
} from "../runtime/inputs.js";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import type { RoomEvent, RoomRecord } from "../storage/store.js";
import { readMemoryProfile } from "../runtime/memory-context.js";
import { messageBodyLimit } from "../storage/attachments.js";
import { importKnowledgePath, knowledgeImportLimits, resyncKnowledgeDoc, saveKnowledgeNote } from "../storage/knowledge-import.js";
import { memoryProfileDocPrefix } from "../storage/knowledge.js";
import { rolePresetOptions, rolePresets } from "./role-presets.js";
import { workspaceDirectories } from "./workspace-directories.js";
import { buildSearchMatch } from "../storage/memory-tokenizer.js";
import { readRoomDirectory, readRoomFile, roomFileError, roomFileLimits, roomFileSource, searchRoomFiles, searchRoomFilesAcross } from "./room-files.js";

const bindAddress = "127.0.0.1";
const loopbackHosts = [bindAddress, "localhost", "[::1]"];
const maxBodySize = 1024 * 1024;
const expectedPauses = new Set(["Stopped by operator", "Turn stopped by operator", "Turn restored", "Daemon is shutting down"]);

function activityNotice(room: RoomRecord, event?: RoomEvent): RoomActivityUpdate["notice"] {
  switch (event?.kind) {
    case "decision_requested": return "approval";
    case "briefing":
      return room.taskState.organization?.evidence && room.taskState.finalCommitSha ? "delivery" : "completed";
    case "quota_exhausted": return "failure";
    case "agent_message": {
      const turn = event.payload as { sideDiscussion?: boolean; stopReason?: string } | undefined;
      if (turn?.sideDiscussion && turn.stopReason === "end_turn") return "reply";
      break;
    }
    case "paused":
      if ((event.payload as { sideDiscussion?: boolean } | undefined)?.sideDiscussion) return "reply_failed";
      if ((room.status === "paused" || room.status === "needs_check") && !expectedPauses.has(event.contentText ?? "")) return "failure";
  }
}

type McpHandler = (token: string, request: IncomingMessage, response: ServerResponse) => Promise<void>;

function validateRequest(request: IncomingMessage, port: number): URL {
  const host = request.headers.host?.toLowerCase();
  if (!host || !loopbackHosts.some((loopback) =>
    host === `${loopback}:${port}` || (port === 80 && host === loopback))) {
    throw new HttpError(403, "Host must name this loopback server");
  }
  const origin = new URL(`http://${host}`).origin;
  if (request.headers.origin !== undefined && request.headers.origin !== origin) {
    throw new HttpError(403, "Cross-origin requests are forbidden");
  }
  const path = request.url;
  if (!path?.startsWith("/") || path.startsWith("//")) throw new HttpError(400, "Invalid request target");
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new HttpError(400, "Invalid request target");
  return url;
}

export function readJsonBody(request: IncomingMessage, limit = maxBodySize, allowEmpty = false): Promise<unknown> {
  const tooLarge = new HttpError(413, "JSON request body exceeds the size limit");
  if (Number(request.headers["content-length"]) > limit) {
    request.resume();
    return Promise.reject(tooLarge);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    function onData(chunk: Buffer) {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        request.off("data", onData);
        request.resume();
        reject(tooLarge);
        return;
      }
      chunks.push(chunk);
    }
    request.on("data", onData);
    request.once("error", reject);
    request.once("end", () => {
      if (size > limit) return;
      try {
        if (!size && allowEmpty) return resolve({});
        resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))));
      } catch {
        reject(new HttpError(400, "Invalid JSON request body"));
      }
    });
  });
}

function respond(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value ?? null);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(status === 413 && { Connection: "close" }),
  });
  response.end(body);
}

function errorResponse(error: unknown): { status: number; error: string } {
  if (error instanceof HttpError) return { status: error.status, error: error.message };
  console.error(error);
  return { status: 500, error: "Internal server error" };
}

function rejectUpgrade(socket: Duplex, status: number, error: string): void {
  const body = JSON.stringify({ error });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\n` +
    `Content-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

function pathSegments(url: URL): string[] {
  try {
    return url.pathname.split("/").slice(1).map(decodeURIComponent);
  } catch {
    throw new HttpError(400, "Malformed path encoding");
  }
}

function memoryString(value: unknown, field: string, maxBytes: number): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > maxBytes || /[\p{Cc}\ud800-\udfff]/u.test(value)) {
    throw new HttpError(400, `Invalid ${field}`);
  }
  return value;
}

function memoryScope(value: unknown, filter = true): MemoryScopeFilter {
  if (value === "room" || value === "workspace" || value === "global" || filter && value === "all") return value;
  throw new HttpError(400, "Invalid knowledge scope");
}

function memoryContext(runtime: RoomRuntime, workspace: unknown, room: unknown, scope: MemoryScopeFilter): MemoryContext {
  const workspaceId = workspace === undefined ? undefined : memoryString(workspace, "workspaceId", 128);
  const roomId = room === undefined ? undefined : memoryString(room, "roomId", 128);
  if ((scope === "workspace" || scope === "room" || roomId) && !workspaceId) throw new HttpError(400, "workspaceId is required");
  if (scope === "room" && !roomId) throw new HttpError(400, "roomId is required");
  if (workspaceId && !runtime.store.getWorkspace(workspaceId)) throw new HttpError(404, "Memory context not found");
  if (roomId && runtime.store.getRoom(roomId)?.workspaceId !== workspaceId) throw new HttpError(404, "Memory context not found");
  return { workspaceId, roomId };
}

function memoryNumber(value: string, field: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  const number = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new HttpError(400, `Invalid ${field}`);
  }
  return number;
}

function memoryTags(input: unknown): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 16) throw new HttpError(400, "Invalid tags");
  return [...new Set(input.map((tag) => memoryString(tag, "tag", 80).trim()))];
}

async function handleKnowledgeMemory(runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[]) {
  const [, , action, id, extra] = parts;
  const query = url.searchParams;
  const method = request.method;
  const store = runtime.store;
  const context = (scope: MemoryScopeFilter = "all") => memoryContext(runtime,
    query.get("workspaceId") ?? undefined, query.get("roomId") ?? undefined, scope);
  const sync = ({ workspaceId }: MemoryContext, scope: MemoryScopeFilter) => {
    if (scope === "all" || scope === "global") readMemoryProfile(runtime.memoryProfiles, "preference");
    if (workspaceId && (scope === "all" || scope === "workspace")) readMemoryProfile(runtime.memoryProfiles, "facts", workspaceId);
  };
  if (action === "cases" && method === "GET" && parts.length === 3) {
    const workspaceId = context("workspace").workspaceId!;
    const before = query.has("beforeId") ? memoryNumber(query.get("beforeId")!, "beforeId", 1) : Number.MAX_SAFE_INTEGER;
    const limit = memoryNumber(query.get("limit") ?? "12","limit",1,50);
    const archive = query.get("archive") ?? "active";
    if (archive !== "active" && archive !== "archived" && archive !== "all") throw new HttpError(400, "Invalid work experience archive filter");
    return respond(response,200,await runtime.handoffs.list(workspaceId,before,limit,archive));
  }
  if (action === "cases" && method === "POST" && id && parts.length === 4) {
    const body = await readJsonBody(request,4096) as Record<string,unknown>;
    if (!body || typeof body.excluded!=="boolean" || Object.keys(body).length!==2) throw new HttpError(400,"Invalid task selection");
    await runtime.handoffs.memory.ready();
    const room = runtime.getRoom(memoryString(body.roomId,"roomId",128));
    if (room.archivedAt!=null || !store.tasks.setExcluded(room.id,memoryNumber(id,"id",1),body.excluded)) {
      throw new HttpError(409,"原任务已变化或房间已归档，请重新核对。");
    }
    return respond(response,200,{changed:true});
  }
  if (action === "candidates" && method === "GET" && parts.length === 3) {
    const workspaceId = context("workspace").workspaceId!;
    return respond(response, 200, { candidates: store.candidates(workspaceId), semantic: runtime.recall.state });
  }
  if (action === "candidates" && method === "POST" && id && parts.length === 4) {
    const body = await readJsonBody(request, 4096) as Record<string, unknown>;
    if (!body || (body.action !== "accept" && body.action !== "dismiss")) throw new HttpError(400, "Invalid decision");
    const room = runtime.getRoom(memoryString(body.roomId, "roomId", 128));
    const text = body.content === undefined ? undefined : memoryString(body.content, "content", 512);
    return respond(response, 200, runtime.retention.resolve(room, memoryNumber(id, "id", 1), body.action, text));
  }
  if (action === "profile" && parts.length === 3 && (method === "GET" || method === "PUT")) {
    const target = memoryProfileTarget(query.get("target"));
    if (target === "preference" && query.has("workspaceId")) throw new HttpError(400, "Personal preference is global");
    const workspaceId = target === "facts" ? context("workspace").workspaceId : undefined;
    if (method === "GET") return respond(response, 200, runtime.memoryProfiles.read(target, workspaceId));
    if (target === "preference") throw new HttpError(403, "Ask the room lead to update global preferences");
    const { markdown, expectedRevision } = memoryProfileSaveInput(await readJsonBody(request));
    return respond(response, 200, runtime.memoryProfiles.save(target, workspaceId, markdown, expectedRevision));
  }
  if (action === "undo" && parts.length === 3 && method === "POST") {
    const { roomId, eventId } = memoryUndoInput(await readJsonBody(request, 4096));
    return respond(response, 200, runtime.undoMemoryWrite(roomId, eventId));
  }
  if (method === "GET" && parts.length === 2) {
    const scope = memoryScope(query.get("scope") ?? "all");
    const visible = context(scope);
    const limit = memoryNumber(query.get("limit") ?? "20", "limit", 1, 100);
    const offset = memoryNumber(query.get("offset") ?? "0", "offset", 0);
    const search = query.get("query")?.trim();
    const archive = query.get("archive") ?? "active";
    if (archive !== "active" && archive !== "archived" && archive !== "all") throw new HttpError(400, "Invalid memory archive filter");
    sync(visible, scope);
    return respond(response, 200, search
      ? { hits: await runtime.recall.search(visible, memoryString(search, "query", 4096), scope, limit, offset,
        Number.MAX_SAFE_INTEGER, false, archive) }
      : { docs: store.listKnowledge(visible, scope, limit, offset, archive) });
  }
  if (method === "POST" && action === "docs" && id && extra === "archive" && parts.length === 5) {
    const visible = context();
    const docId = memoryString(id, "docId", 128);
    if (docId.startsWith(memoryProfileDocPrefix)) throw new HttpError(400, "Managed memory profiles cannot be archived");
    if (!store.getKnowledgeDocSource(visible, docId)) throw new HttpError(404, "Memory document not found");
    return respond(response, 200, { archived: store.setKnowledgeArchived(id, Date.now()) });
  }
  if (method === "POST" && action === "docs" && id && extra === "restore" && parts.length === 5) {
    const visible = context();
    const docId = memoryString(id, "docId", 128);
    if (docId.startsWith(memoryProfileDocPrefix)) throw new HttpError(400, "Managed memory profiles cannot be archived");
    if (!store.getKnowledgeDocSource(visible, docId)) throw new HttpError(404, "Memory document not found");
    return respond(response, 200, { restored: store.setKnowledgeArchived(id, null) });
  }
  if (method === "GET" && action === "section" && parts.length === 3) {
    const itemId = query.get("itemId");
    const docId = query.get("docId");
    const sectionPath = query.get("sectionPath");
    if ((itemId === null) === (docId === null) || sectionPath !== null && docId === null) {
      throw new HttpError(400, "Specify itemId or docId with an optional sectionPath");
    }
    const selector: MemorySectionSelector = itemId !== null ? { itemId: memoryNumber(itemId, "itemId", 1) } : {
      docId: memoryString(docId, "docId", 128),
      sectionPath: sectionPath === null ? undefined : memoryString(sectionPath, "sectionPath", 4096),
    };
    const visible = context();
    sync(visible, "all");
    const section = store.readMemorySection(visible, selector);
    if (!section) throw new HttpError(404, "Memory section not found");
    return respond(response, 200, section);
  }
  if (method === "DELETE" && id && parts.length === 4 && (action === "docs" || action === "items")) {
    const visible = context();
    const deleted = action === "docs" ? store.deleteKnowledgeDoc(visible, memoryString(id, "docId", 128))
      : store.deleteMemoryItem(visible, memoryNumber(id, "itemId", 1));
    if (!deleted) throw new HttpError(404, "Memory entry not found");
    return respond(response, 200, { deleted: true });
  }
  if (method !== "POST") throw new HttpError(404, "Route not found");

  const controller = new AbortController();
  const excludeManaged = (path: string) => runtime.memoryProfiles.isManagedPath(path);
  const cancel = () => { if (!response.writableEnded) controller.abort(); };
  response.on("close", cancel);
  try {
    if (action === "docs" && id && extra === "resync" && parts.length === 5) {
      return respond(response, 200, await resyncKnowledgeDoc(store, context(), memoryString(id, "docId", 128), controller.signal, excludeManaged));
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
        return respond(response, 201, saveKnowledgeNote(store, target, memoryString(body.title, "title", 512).trim(), body.text));
      }
      if (scope === "room") throw new HttpError(400, "Invalid import scope");
      return respond(response, 200, await importKnowledgePath(store, { ...target, scope }, memoryString(body.path, "path", 4096), controller.signal, excludeManaged));
    }
    throw new HttpError(404, "Route not found");
  } finally {
    response.off("close", cancel);
  }
}

async function handleApi(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<void> {
  const [, resource, id, action, key, subAction] = parts;
  const get = request.method === "GET";
  const post = request.method === "POST";

  if (resource === "memory") return handleKnowledgeMemory(runtime, request, response, url, parts);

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
    const whitelist = (value: unknown, field: string): string[] | undefined => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item)) throw new HttpError(400, field + " must be an explicit array of IDs");
      return value as string[];
    };
    const roomIds = whitelist(body.roomIds, "roomIds");
    const docIds = whitelist(body.docIds, "docIds");
    return respond(response, 200, runtime.archiveHistory({ before, workspaceId, roomIds, docIds }));
  }
  if (resource === "maintenance" && id === "archive-query" && post && parts.length === 3) {
    const body = await readJsonBody(request) as Record<string, unknown>;
    const path = typeof body.path === "string" && body.path.trim() ? body.path.trim() : runtime.archiveIndexPath();
    const text = typeof body.query === "string" ? body.query.trim() : "";
    if (!isAbsolute(path) || !/\.(?:sqlite|sqlite3|db)$/iu.test(path)) throw new HttpError(400, "Archive path must be an absolute SQLite file");
    if (resolve(path) === resolve(runtime.store.dbPath)) throw new HttpError(400, "Query the independent archive, not the live database");
    if (!text || Buffer.byteLength(text) > 512) throw new HttpError(400, "Archive query is required");
    if (!existsSync(path)) throw new HttpError(404, "独立归档索引尚未生成：" + path);
    const archive = new DatabaseSync(resolve(path), { readOnly: true });
    try {
      const tables = new Set(archive.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
        .map((row) => String((row as { name: unknown }).name)));
      if (!tables.has("archive_messages") || !tables.has("archive_rooms")) throw new HttpError(400, "Not a myHarness V8 archive index");
      const match = buildSearchMatch(text);
      const rows = match ? archive.prepare(`SELECT m.room_id AS roomId, r.title, m.actor_type AS actorType,
        m.created_at AS createdAt, substr(m.content, 1, 4000) AS content
        FROM archive_search JOIN archive_messages AS m ON m.id = archive_search.rowid
        JOIN archive_rooms AS r ON r.room_id = m.room_id WHERE archive_search MATCH ? ORDER BY rank LIMIT 20`).all(match)
        : archive.prepare(`SELECT m.room_id AS roomId, r.title, m.actor_type AS actorType, m.created_at AS createdAt,
          substr(m.content, 1, 4000) AS content FROM archive_messages AS m JOIN archive_rooms AS r ON r.room_id = m.room_id
          WHERE m.content LIKE ? ORDER BY m.created_at DESC LIMIT 20`).all(`%${text}%`);
      return respond(response, 200, { query: text, hits: rows });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, "Could not read the independent archive index");
    } finally {
      archive.close();
    }
  }

  if (resource === "instructions" && parts.length === 2) {
    if (get) return respond(response, 200, runtime.store.operatorInstructions());
    if (request.method === "PUT") {
      const { text, scope, expectedRevision } = operatorInstructionsInput(await readJsonBody(request));
      const saved = runtime.store.saveOperatorInstructions(text, scope, expectedRevision);
      if (!saved) throw new HttpError(409, "Personal instructions changed. Reload the latest version before saving.");
      return respond(response, 200, saved);
    }
  }

  if (resource === "workspaces") {
    if (parts.length === 2) {
      if (get) return respond(response, 200, runtime.store.listWorkspaces(url.searchParams.get("includeDeleted") === "1"));
      if (post) return respond(response, 201, await runtime.registerWorkspace(workspaceInput(await readJsonBody(request))));
    }
    if (get && id === "directories" && parts.length === 3) {
      return respond(response, 200, await workspaceDirectories(url.searchParams.get("path")));
    }
    if (id) {
      if (action === "worker-feedback" && key && parts.length === 5 && (get || request.method === "PUT")) {
        if (!runtime.store.getWorkspace(id) || !runtime.store.getRole(key)) throw new HttpError(404, "Workspace or role not found");
        if (get) return respond(response, 200, runtime.store.workerFeedback(id, key));
        const { note, expectedRevision } = workerExperienceInput(await readJsonBody(request));
        const saved = runtime.store.saveWorkerExperience(id, key, note, expectedRevision);
        if (!saved) throw new HttpError(409, "Worker experience changed. Reopen the role settings to load the current note.");
        return respond(response, 200, saved);
      }
      if (request.method === "PATCH" && parts.length === 3) {
        return respond(response, 200, await runtime.updateWorkspace(id, workspaceSettingsInput(await readJsonBody(request))));
      }
      if (request.method === "DELETE" && parts.length === 3) return respond(response, 200, runtime.deleteWorkspace(id));
      if (post && action === "restore" && parts.length === 4) return respond(response, 200, runtime.restoreWorkspace(id));
      if (post && action === "open" && parts.length === 4) {
        return respond(response, 200, await runtime.delivery.openWorkspace(id, workspaceOpenInput(await readJsonBody(request)).worktreeId));
      }
      if (action === "worktrees") {
        if (get && parts.length === 4) return respond(response, 200, await runtime.delivery.managedWorktrees(id));
        if (post && key === "prune" && parts.length === 5) {
          return respond(response, 200, await runtime.delivery.pruneWorktrees(id));
        }
        if (request.method === "DELETE" && key && parts.length === 5) {
          const { expectedHead, confirmDirty } = worktreeRemovalInput(await readJsonBody(request));
          return respond(response, 200, await runtime.delivery.removeManagedWorktree(id, key, expectedHead, confirmDirty));
        }
      }
      if (get && action === "branches" && parts.length === 4) return respond(response, 200, await runtime.delivery.listBranches(id, url.searchParams.get("project") ?? undefined));
      if (action === "rooms" && parts.length === 4) {
        if (get) {
          if (!runtime.store.getWorkspace(id)) throw new HttpError(404, "Workspace not found");
          const archive = url.searchParams.get("archive") ?? "active";
          if (archive !== "active" && archive !== "archived" && archive !== "all") throw new HttpError(400, "Invalid archive filter");
          return respond(response, 200, runtime.store.listRooms(id, archive).map(room => runtime.roomSummary(room)));
        }
        if (post) {
          const input = roomInput(await readJsonBody(request));
          return respond(response, 201, await runtime.createRoom(id, input.title, input.projectRoot));
        }
      }
      if (get && action === "room-search" && parts.length === 4) {
        if (!runtime.store.getWorkspace(id)) throw new HttpError(404, "Workspace not found");
        const query = memoryString(url.searchParams.get("query"), "query", 512);
        const beforeId = memoryNumber(url.searchParams.get("beforeId") ?? String(Number.MAX_SAFE_INTEGER), "beforeId", 1);
        const limit = memoryNumber(url.searchParams.get("limit") ?? "20", "limit", 1, 50);
        return respond(response, 200, runtime.store.searchRooms(id, query, beforeId, limit));
      }
      if (action === "memory") {
        if (get && parts.length === 4) {
          const query = url.searchParams.get("query");
          if (!query?.trim()) throw new HttpError(400, "query is required");
          return respond(response, 200, await runtime.searchMemory(id, query));
        }
        if (post && key === "import" && parts.length === 5) {
          return respond(response, 201, await runtime.importMemory(id, memoryInput(await readJsonBody(request))));
        }
      }
      if (get && action === "events" && key && parts.length === 5) {
        const eventId = Number(key);
        if (!/^\d+$/.test(key) || !Number.isSafeInteger(eventId) || eventId <= 0) {
          throw new HttpError(400, "Invalid event ID");
        }
        return respond(response, 200, await runtime.getMemorySource(id, eventId));
      }
    }
  }

  if (resource === "roles") {
    if (parts.length === 2) {
      if (get) return respond(response, 200, runtime.store.listRoles());
      if (post) return respond(response, 201, await runtime.putRole(roleInput(await readJsonBody(request))));
    }
    if (get && id === "presets" && parts.length === 3) return respond(response, 200, rolePresets().map(preset => ({
      ...preset, recent: runtime.store.recentRoleOptions(preset.acpCommand, preset.acpArgs),
    })));
    if (get && id === "presets" && action && key === "options" && parts.length === 5) {
      return respond(response, 200, await rolePresetOptions(action, url.searchParams.get("model"), url.searchParams.get("refresh") === "1"));
    }
    if (request.method === "PUT" && id && parts.length === 3) {
      return respond(response, 200, await runtime.putRole(roleInput(await readJsonBody(request)), id));
    }
    if (request.method === "DELETE" && id && parts.length === 3) return respond(response, 200, await runtime.deleteRole(id));
  }

  if (resource === "rooms" && id) {
    if (get && action === "proposal" && parts.length === 4) {
      return respond(response, 200, { proposal: await runtime.pendingProposal(id) });
    }
    if (action === "delivery" && parts.length === 5) {
      if (get && key === "preflight") return respond(response, 200, await runtime.delivery.deliveryPreflight(id));
      if (post && key === "target") return respond(response, 200, await runtime.delivery.changeDeliveryTarget(id, deliveryTargetInput(await readJsonBody(request,4096))));
      if (post && key === "merge") return respond(response, 200, await runtime.delivery.deliver(id, deliveryHeadsInput(await readJsonBody(request))));
    }
    if (get && action === "nodes" && key && subAction === "diff" && parts.length === 6) {
      return respond(response, 200, await runtime.childDiff(id, key));
    }
    if (get && action === "diffs" && parts.length === 4) {
      const source = url.searchParams.get("source");
      if (source !== "task" && source !== "working_tree" && source !== "branch") throw new HttpError(400, "Invalid diff source");
      const ref = url.searchParams.get("ref");
      if (source !== "branch" && ref !== null) throw new HttpError(400, "ref is only supported for branch diffs");
      return respond(response, 200, await runtime.delivery.inspectDiff(id, source, ref ?? undefined, url.searchParams.get("project") ?? undefined));
    }
    if (action === "diff-review") {
      if (parts.length === 4) {
        if (get) return respond(response, 200, { notes: runtime.diffReviewNotes(id) });
        if (post) return respond(response, 201, await runtime.createDiffReviewNote(id, diffReviewCreateInput(await readJsonBody(request))));
      }
      if (post && key === "dispatch" && parts.length === 5) {
        return respond(response, 202, await runtime.dispatchDiffReview(id, diffReviewDispatchInput(await readJsonBody(request))));
      }
      if (key && parts.length === 5) {
        if (request.method === "PATCH") return respond(response, 200, runtime.updateDiffReviewNote(id, key, diffReviewUpdateInput(await readJsonBody(request))));
        if (request.method === "DELETE") return respond(response, 200, runtime.deleteDiffReviewNote(id, key, diffReviewDeleteInput(await readJsonBody(request))));
      }
      if (post && key && subAction === "resolve" && parts.length === 6) {
        return respond(response, 200, await runtime.resolveDiffReviewNote(id, key, diffReviewResolveInput(await readJsonBody(request))));
      }
    }
    if (get && action === "files" && (parts.length === 4 || parts.length === 5 && key === "content")) {
      const source = roomFileSource(url.searchParams.get("source"));
      const expected = url.searchParams.get("root");
      if (expected !== null && (Buffer.byteLength(expected) > roomFileLimits.pathBytes || /\p{Cc}/u.test(expected))) {
        throw new HttpError(400, "Invalid expected file root");
      }
      const path = url.searchParams.get("path") ?? "";
      const query = url.searchParams.get("query");
      if (query !== null && (key === "content" || path)) throw new HttpError(400, "File search does not accept a path");
      const controller = new AbortController();
      const cancel = () => { if (!response.writableEnded) controller.abort(); };
      response.once("close", cancel);
      try {
        const projectParam = url.searchParams.get("project") ?? undefined;
        const room = runtime.store.getRoom(id)!;
        const workspace = runtime.store.getWorkspace(room.workspaceId)!;
        let root: string;
        let result;
        if (query !== null && !projectParam && source === "repo") {
          result = await searchRoomFilesAcross((workspace.projects ?? []).map(({ name: projectName, repoRoot: project }) => ({ project, projectName, root: project })),
            source, query, controller.signal);
          root = result.root;
        } else {
          root = await runtime.delivery.fileRoot(id, source, projectParam);
          if (expected !== null && expected !== root) throw new HttpError(409, "Room file root changed; refresh the file browser");
          result = query !== null ? await searchRoomFiles(root, source, query, controller.signal)
            : key === "content" ? await readRoomFile(root, source, path, controller.signal)
            : await readRoomDirectory(root, source, path, controller.signal);
          const member = workspace.projects?.find(({ repoRoot }) => repoRoot === root);
          result = { ...result, ...(member && { project: member.repoRoot, projectName: member.name }) };
        }
        return respond(response, 200, result);
      } catch (error) {
        roomFileError(error);
      } finally {
        response.off("close", cancel);
      }
    }
    if (get && action === "handoff" && parts.length === 4) {
      if (url.searchParams.has("preparedId")) {
        if (url.searchParams.has("replyId")) throw new HttpError(400,"Expected one handoff cursor");
        const preparedId = memoryNumber(url.searchParams.get("preparedId")!,"preparedId",1);
        return respond(response,200,await runtime.handoffPreview(id,preparedId));
      }
      const replyId = memoryNumber(url.searchParams.get("replyId")??"","replyId",1);
      return respond(response,200,await runtime.handoffs.view(runtime.getRoom(id),replyId));
    }
    if (get && action === "history-context" && parts.length === 4) {
      const ids = url.searchParams.getAll("eventId").map(value => memoryNumber(value, "eventId", 1));
      if (!ids.length || ids.length > 100 || new Set(ids).size !== ids.length) {
        throw new HttpError(400, "Expected 1 to 100 unique history event IDs");
      }
      const context = runtime.store.roomHistoryContext(id, ids);
      if (!context) throw new HttpError(404, "Decision or memory update not found in this room");
      return respond(response, 200, context);
    }
    if (get && action === "events" && parts.length === 4) {
      const cursors = (["beforeId", "aroundId", "afterId"] as const).filter(key => url.searchParams.has(key));
      const key = cursors[0];
      if (key && (cursors.length !== 1 || url.searchParams.getAll(key).length !== 1)) throw new HttpError(400, "Expected one event cursor");
      const limit = memoryNumber(url.searchParams.get("limit") ?? "50", "limit", 1, 100);
      return respond(response, 200, runtime.roomEvents(id, key && memoryNumber(url.searchParams.get(key)!, key, 1), limit, key));
    }
    if (get && action === "agent-history") {
      if (parts.length === 4) {
        const query = url.searchParams;
        const roleId = memoryString(query.get("roleId"), "roleId", 128);
        const scope = query.get("scope");
        if (scope !== "room" && scope !== "task") throw new HttpError(400, "Invalid agent history scope");
        const node = query.get("nodeId");
        if (node !== null && scope !== "task") throw new HttpError(400, "nodeId requires task scope");
        const before = query.get("beforeId");
        const limit = memoryNumber(query.get("limit") ?? "12", "limit", 1, 30);
        return respond(response, 200, runtime.agentHistory(id, roleId, scope,
          node === null ? undefined : memoryString(node, "nodeId", 128),
          before === null ? undefined : memoryNumber(before, "beforeId", 1), limit));
      }
      if (key && (parts.length === 5 || parts.length === 6 && subAction === "diff")) {
        const eventId = memoryNumber(key, "eventId", 1);
        return respond(response, 200, subAction === "diff" ? await runtime.agentHistoryDiff(id, eventId) : runtime.agentHistoryDetail(id, eventId));
      }
    }
    if (get && action === "milestones" && parts.length === 4) {
      const after = memoryNumber(url.searchParams.get("afterId") ?? "0", "afterId", 0);
      const task = url.searchParams.get("taskId");
      return respond(response, 200, runtime.roomMilestones(id, after, task === null ? undefined : memoryNumber(task, "taskId", 1)));
    }
    if (request.method === "DELETE" && action === "queue" && (parts.length === 4 || key && parts.length === 5)) {
      return respond(response, 200, runtime.cancelQueued(id, key));
    }
    if (action === "terminal" && parts.length === 5) {
      if (get && key === "state") return respond(response, 200, runtime.terminal.state(id) ?? null);
      if (post && key === "stop") return respond(response, 200, await runtime.terminal.stop(id) ?? null);
      if (post && key === "run") {
        const value = await readJsonBody(request, 32 * 1024) as { command?: unknown } | null;
        return respond(response, 202, await runtime.terminal.run(id, memoryString(value?.command, "command", 8 * 1024)));
      }
    }
    if (action === "checkpoints") {
      if (get && parts.length === 4) return respond(response, 200, runtime.delivery.checkpoints(id));
      if (post && key && subAction === "restore" && parts.length === 6) {
        return respond(response, 200, await runtime.delivery.restoreCheckpoint(id, memoryNumber(key, "checkpointId", 1)));
      }
    }
    if (get && parts.length === 3) return respond(response, 200, await runtime.readRoom(id, url.searchParams.get("includeDiff") !== "false"));
    if (get && action === "attachments" && key && parts.length === 5) {
      const { mimeType, bytes } = await runtime.readAttachment(id, key);
      response.writeHead(200, {
        "Content-Type": mimeType, "Content-Length": bytes.length, "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
      }).end(bytes);
      return;
    }
    if (request.method === "PATCH" && parts.length === 3) {
      return respond(response, 200, runtime.updateRoom(id, roomUpdateInput(await readJsonBody(request))));
    }
    if (request.method === "DELETE" && parts.length === 3) return respond(response, 200, await runtime.deleteRoom(id));
    if (post && parts.length === 4 && (action === "archive" || action === "restore")) {
      return respond(response, 200, runtime.setRoomArchived(id, action === "archive"));
    }
    if (post && action === "turns" && key && subAction === "stop" && parts.length === 6) {
      return respond(response, 200, await runtime.stopTurn(id, key));
    }
    if (post && parts.length === 4) {
      if (action === "messages") {
        return respond(response, 202, await runtime.sendMessage(id, messageInput(await readJsonBody(request, messageBodyLimit))));
      }
      if (action === "stop") return respond(response, 200, await runtime.stop(id));
      if (action === "revert-turn") {
        return respond(response, 200, await runtime.delivery.revertTurn(id, revertInput(await readJsonBody(request)).expected));
      }
    }
    if (post && action === "task" && key === "end" && parts.length === 5) {
      return respond(response, 200, await runtime.endTask(id, endTaskInput(await readJsonBody(request, 4096))));
    }
    if (post && action === "task" && key === "reset" && parts.length === 5) {
      return respond(response, 200, await runtime.delivery.resetTask(id));
    }
    if (post && action === "resume" && parts.length === 4) return respond(response, 202, await runtime.resume(id, roomResumeInput(await readJsonBody(request, 4096, true))));
    if (post && action === "dismiss-notice" && parts.length === 4) {
      return respond(response, 200, runtime.dismissNotice(id));
    }
    if (post && action === "recheck-processes" && parts.length === 4) {
      return respond(response, 200, runtime.recheckProcesses(id));
    }
    if (post && action === "acknowledge-processes" && parts.length === 4) {
      return respond(response, 200, runtime.recheckProcesses(id, processAcknowledgementInput(await readJsonBody(request))));
    }
    if (post && action === "decision" && parts.length === 4) {
      return respond(response, 202, runtime.decide(id, decisionInput(await readJsonBody(request))));
    }
    if (post && action === "roles" && key && subAction === "override" && parts.length === 6) {
      return respond(response, 200, await runtime.overrideRole(id, key, overrideInput(await readJsonBody(request))));
    }
    if (post && action === "roles" && key && subAction === "reset-session" && parts.length === 6) {
      return respond(response, 200, await runtime.resetRoleSession(id, key));
    }
  }

  throw new HttpError(404, "Route not found");
}

export async function startHttpServer(runtime: RoomRuntime, onMcp: McpHandler, { port = 0 }: { port?: number } = {}) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maxBodySize });
  const subscriptions = new Map<WebSocket, string>();
  const workspaceSubscriptions = new Map<WebSocket, string | null>();
  const server = createServer((request, response) => {
    void (async () => {
      const url = validateRequest(request, listenPort);
      const parts = pathSegments(url);
      if (parts[0] === "api") return handleApi(runtime, request, response, url, parts);
      if (parts[0] === "mcp" && parts[1] && parts.length === 2) return onMcp(parts[1], request, response);
      throw new HttpError(404, "Route not found");
    })().catch((error: unknown) => {
      if (response.writableEnded || response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const failure = errorResponse(error);
      respond(response, failure.status, { error: failure.error });
    });
  });

  server.on("upgrade", (request, socket, head) => {
    try {
      const url = validateRequest(request, listenPort);
      if (url.pathname !== "/ws") throw new HttpError(404, "Route not found");
      const roomId = url.searchParams.get("roomId");
      const workspaceId = url.searchParams.get("workspaceId");
      const workspaceActivity = url.searchParams.get("workspaceActivity");
      const allWorkspaces = workspaceActivity === "all";
      if ((workspaceActivity !== null && !allWorkspaces) || Number(!!roomId) + Number(!!workspaceId) + Number(allWorkspaces) !== 1) {
        throw new HttpError(400, "Specify exactly one roomId, workspaceId, or workspaceActivity=all");
      }
      const room = roomId ? runtime.getRoom(roomId) : undefined;
      if (workspaceId && !runtime.store.getWorkspace(workspaceId)) throw new HttpError(404, "Workspace not found");
      sockets.handleUpgrade(request, socket, head, (client) => {
        client.on("error", () => client.terminate());
        if (room) {
          subscriptions.set(client, room.id);
          client.once("close", () => subscriptions.delete(client));
          const current = runtime.getRoom(room.id);
          const initial: WsEnvelope = { type: "room.state_changed", roomId: room.id, seq: 0, ts: Date.now(),
            payload: { ...runtime.roomState(current), archivedAt: current.archivedAt } };
          client.send(JSON.stringify(initial));
        } else {
          workspaceSubscriptions.set(client, allWorkspaces ? null : workspaceId);
          client.once("close", () => workspaceSubscriptions.delete(client));
        }
      });
    } catch (error) {
      const failure = errorResponse(error);
      rejectUpgrade(socket, failure.status, failure.error);
    }
  });

  const listenPort = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindAddress, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  // 全局候选也可能在另一房间确认。只给当前打开的房间推送各自可见的数量。
  runtime.store.onCandidatesChanged = () => {
    for (const roomId of new Set(subscriptions.values())) runtime.publishCandidateCount(roomId);
  };
  const unsubscribe = runtime.subscribe((envelope) => {
    let encoded: string | undefined;
    if (envelope.type === "workspace.removed") {
      const frame = JSON.stringify(envelope);
      for (const client of subscriptions.keys()) if (client.readyState === WebSocket.OPEN) client.send(frame);
      for (const client of workspaceSubscriptions.keys()) if (client.readyState === WebSocket.OPEN) client.send(frame);
      return;
    }
    for (const [client, roomId] of subscriptions) {
      if (roomId === envelope.roomId && client.readyState === WebSocket.OPEN) {
        client.send(encoded ??= JSON.stringify(envelope));
      }
    }
    if (!workspaceSubscriptions.size) return;
    const event = envelope.type === "event.appended" ? envelope.payload as RoomEvent : undefined;
    if (envelope.type !== "room.state_changed" && (!event || !isRoomActivity(event))) return;
    const room = runtime.store.getRoom(envelope.roomId);
    if (!room) return;
    const summary = envelope.type === "room.state_changed" ? envelope.payload as RoomStateChanged : runtime.roomSummary(room);
    const activity: WsEnvelope<RoomActivityUpdate> = {
      ...envelope, type: "workspace.room_activity",
      payload: { workspaceId: room.workspaceId, title: room.title, status: room.status, inboxGroup: summary.taskState.inboxGroup, displayState: summary.displayState,
        archivedAt: room.archivedAt ?? null, updatedAt: Math.max(room.updatedAt, event?.createdAt ?? 0),
        lastActivityId: event?.id, notice: activityNotice(room, event) },
    };
    let activityFrame: string | undefined;
    for (const [client, workspaceId] of workspaceSubscriptions) {
      if ((workspaceId === null || workspaceId === room.workspaceId) && client.readyState === WebSocket.OPEN) {
        client.send(activityFrame ??= JSON.stringify(activity));
      }
    }
  });

  let closing: Promise<void> | undefined;
  return {
    url: `http://${bindAddress}:${listenPort}`,
    close(): Promise<void> {
      return closing ??= new Promise((resolve, reject) => {
        runtime.store.onCandidatesChanged = undefined;
        unsubscribe();
        for (const client of sockets.clients) client.terminate();
        sockets.close();
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
