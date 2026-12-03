import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { WsEnvelope } from "@myharness/shared";
import {
  approvalInput, deliveryHeadsInput, HttpError, memoryInput, messageInput, overrideInput, planInput, revertInput, roleInput, roomInput,
  retryTurnInput, roomUpdateInput, workspaceInput, workspaceOpenInput, workspaceSettingsInput, worktreeRemovalInput,
} from "../runtime/inputs.js";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { messageBodyLimit } from "../storage/attachments.js";
import { rolePresetOptions, rolePresets } from "./role-presets.js";
import { workspaceDirectories } from "./workspace-directories.js";
import { readRoomDirectory, readRoomFile, roomFileError, roomFileLimits, roomFileSource, searchRoomFiles } from "./room-files.js";

const bindAddress = "127.0.0.1";
const loopbackHosts = [bindAddress, "localhost", "[::1]"];
const maxBodySize = 1024 * 1024;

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

export function readJsonBody(request: IncomingMessage, limit = maxBodySize): Promise<unknown> {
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
        resolve(JSON.parse(Buffer.concat(chunks, size).toString("utf8")));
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

async function handleApi(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<void> {
  const [, resource, id, action, key, subAction] = parts;
  const get = request.method === "GET";
  const post = request.method === "POST";

  if (resource === "workspaces") {
    if (parts.length === 2) {
      if (get) return respond(response, 200, runtime.store.listWorkspaces());
      if (post) return respond(response, 201, await runtime.registerWorkspace(workspaceInput(await readJsonBody(request))));
    }
    if (get && id === "directories" && parts.length === 3) {
      return respond(response, 200, await workspaceDirectories(url.searchParams.get("path")));
    }
    if (id) {
      if (request.method === "PATCH" && parts.length === 3) {
        return respond(response, 200, runtime.updateWorkspace(id, workspaceSettingsInput(await readJsonBody(request))));
      }
      if (post && action === "open" && parts.length === 4) {
        return respond(response, 200, await runtime.openWorkspace(id, workspaceOpenInput(await readJsonBody(request)).worktreeId));
      }
      if (action === "worktrees") {
        if (get && parts.length === 4) return respond(response, 200, await runtime.managedWorktrees(id));
        if (request.method === "DELETE" && key && parts.length === 5) {
          const { expectedHead, confirmDirty } = worktreeRemovalInput(await readJsonBody(request));
          return respond(response, 200, await runtime.removeManagedWorktree(id, key, expectedHead, confirmDirty));
        }
      }
      if (action === "tool-grants" && parts.length === 4 && (get || request.method === "DELETE")) {
        if (!runtime.store.getWorkspace(id)) throw new HttpError(404, "Workspace not found");
        if (get) return respond(response, 200, runtime.store.listWorkspaceToolGrants(id));
        const grantKey = url.searchParams.get("grantKey");
        if (!grantKey || Buffer.byteLength(grantKey) > 8192 || /\p{Cc}/u.test(grantKey)) throw new HttpError(400, "Invalid grant key");
        return respond(response, 200, { grantKey, deleted: runtime.store.deleteWorkspaceToolGrant(id, grantKey) });
      }
      if (action === "rooms" && parts.length === 4) {
        if (get) {
          if (!runtime.store.getWorkspace(id)) throw new HttpError(404, "Workspace not found");
          return respond(response, 200, runtime.store.listRooms(id));
        }
        if (post) return respond(response, 201, await runtime.createRoom(id, roomInput(await readJsonBody(request)).title));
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
    if (get && id === "presets" && parts.length === 3) return respond(response, 200, rolePresets());
    if (get && id === "presets" && action && key === "options" && parts.length === 5) {
      return respond(response, 200, await rolePresetOptions(action, url.searchParams.get("model"), url.searchParams.get("refresh") === "1"));
    }
    if (request.method === "PUT" && id && parts.length === 3) {
      return respond(response, 200, await runtime.putRole(roleInput(await readJsonBody(request)), id));
    }
    if (request.method === "DELETE" && id && parts.length === 3) return respond(response, 200, await runtime.deleteRole(id));
  }

  if (resource === "rooms" && id) {
    if (action === "delivery" && parts.length === 5) {
      if (get && key === "preflight") return respond(response, 200, await runtime.deliveryPreflight(id));
      if (post && key === "merge") return respond(response, 200, await runtime.deliver(id, deliveryHeadsInput(await readJsonBody(request))));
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
        const root = await runtime.fileRoot(id, source);
        if (expected !== null && expected !== root) throw new HttpError(409, "Room file root changed; refresh the file browser");
        const result = query !== null ? await searchRoomFiles(root, source, query, controller.signal)
          : key === "content" ? await readRoomFile(root, source, path, controller.signal)
          : await readRoomDirectory(root, source, path, controller.signal);
        if (await runtime.fileRoot(id, source) !== root ||
            (source === "task" && runtime.getRoom(id).taskState.worktreePath !== root)) {
          throw new HttpError(409, "Room file root changed during reading");
        }
        return respond(response, 200, result);
      } catch (error) {
        roomFileError(error);
      } finally {
        response.off("close", cancel);
      }
    }
    if (get && parts.length === 3) return respond(response, 200, await runtime.readRoom(id));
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
    if (post && action === "turns" && key && subAction === "stop" && parts.length === 6) {
      return respond(response, 200, await runtime.stopTurn(id, key));
    }
    if (post && action === "turns" && key && subAction === "retry" && parts.length === 6) {
      const { trustGrantKey } = retryTurnInput(await readJsonBody(request));
      return respond(response, 202, runtime.retryTurn(id, key, trustGrantKey));
    }
    if (post && parts.length === 4) {
      if (action === "messages") {
        return respond(response, 202, await runtime.sendMessage(id, messageInput(await readJsonBody(request, messageBodyLimit))));
      }
      if (action === "stop") return respond(response, 200, await runtime.stop(id));
      if (action === "revert-turn") {
        return respond(response, 200, await runtime.revertTurn(id, revertInput(await readJsonBody(request)).expected));
      }
    }
    if (post && action === "plans" && key === "adopt" && parts.length === 5) {
      return respond(response, 202, await runtime.adoptPlan(id, planInput(await readJsonBody(request))));
    }
    if (post && action === "approvals" && key && parts.length === 5) {
      const { decision, scope } = approvalInput(await readJsonBody(request));
      return respond(response, 200, await runtime.resolveApproval(id, key, decision, scope));
    }
    if (post && action === "roles" && key && subAction === "override" && parts.length === 6) {
      return respond(response, 200, await runtime.overrideRole(id, key, overrideInput(await readJsonBody(request))));
    }
  }

  throw new HttpError(404, "Route not found");
}

export async function startHttpServer(runtime: RoomRuntime, onMcp: McpHandler, { port = 0 }: { port?: number } = {}) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maxBodySize });
  const subscriptions = new Map<WebSocket, string>();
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
      if (!roomId) throw new HttpError(400, "roomId is required");
      const { status, taskState } = runtime.getRoom(roomId);
      sockets.handleUpgrade(request, socket, head, (client) => {
        subscriptions.set(client, roomId);
        client.on("error", () => client.terminate());
        client.once("close", () => subscriptions.delete(client));
        const initial: WsEnvelope = { type: "room.state_changed", roomId, seq: 0, ts: Date.now(), payload: { status, taskState } };
        client.send(JSON.stringify(initial));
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
  const unsubscribe = runtime.subscribe((envelope) => {
    let encoded: string | undefined;
    for (const [client, roomId] of subscriptions) {
      if (roomId === envelope.roomId && client.readyState === WebSocket.OPEN) {
        client.send(encoded ??= JSON.stringify(envelope));
      }
    }
  });

  let closing: Promise<void> | undefined;
  return {
    url: `http://${bindAddress}:${listenPort}`,
    close(): Promise<void> {
      return closing ??= new Promise((resolve, reject) => {
        unsubscribe();
        for (const client of sockets.clients) client.terminate();
        sockets.close();
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
