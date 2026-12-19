import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { HttpError } from "../errors.js";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { bindAddress, errorResponse, pathSegments, respond, validateRequest, type McpHandler } from "./http-common.js";
import { handleDeliveryRoutes } from "./http-delivery-routes.js";
import { handleMaintenanceRoutes } from "./http-maintenance-routes.js";
import { handleMemoryRoutes } from "./http-memory-routes.js";
import { handleOperatorRoutes } from "./http-operator-routes.js";
import { handleRoleRoutes } from "./http-role-routes.js";
import { handleRoomRoutes } from "./http-room-routes.js";
import { createHttpRealtime } from "./http-websocket.js";
import { handleWorkspaceRoutes } from "./http-workspace-routes.js";

export { readJsonBody } from "./http-common.js";

function usesWorkspaceDelivery(parts: string[]): boolean {
  return parts[1] === "workspaces" && !!parts[2] &&
    (parts[3] === "open" || parts[3] === "worktrees" || parts[3] === "branches");
}

function usesRoomDelivery(parts: string[]): boolean {
  const [, resource, id, action, key] = parts;
  if (resource !== "rooms" || !id) return false;
  return action === "delivery" || action === "nodes" || action === "diffs" || action === "checkpoints" ||
    action === "revert-turn" || action === "task" && key === "reset";
}

async function handleApi(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<void> {
  let handled = false;
  switch (parts[1]) {
    case "memory":
      handled = await handleMemoryRoutes(runtime, request, response, url, parts);
      break;
    case "maintenance":
    case "instructions":
      handled = await handleMaintenanceRoutes(runtime, request, response, url, parts);
      break;
    case "operator-state":
      handled = await handleOperatorRoutes(runtime, request, response, parts);
      break;
    case "workspaces":
      handled = usesWorkspaceDelivery(parts)
        ? await handleDeliveryRoutes(runtime, request, response, url, parts)
        : await handleWorkspaceRoutes(runtime, request, response, url, parts);
      break;
    case "roles":
      handled = await handleRoleRoutes(runtime, request, response, url, parts);
      break;
    case "rooms":
      handled = usesRoomDelivery(parts)
        ? await handleDeliveryRoutes(runtime, request, response, url, parts)
        : await handleRoomRoutes(runtime, request, response, url, parts);
      break;
  }
  if (!handled) throw new HttpError(404, "Route not found");
}

export async function startHttpServer(runtime: RoomRuntime, onMcp: McpHandler, { port = 0 }: { port?: number } = {}) {
  const realtime = createHttpRealtime(runtime, () => listenPort);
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

  server.on("upgrade", (request, socket, head) => realtime.upgrade(request, socket, head));

  const listenPort = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindAddress, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  realtime.activate();

  let closing: Promise<void> | undefined;
  return {
    url: `http://${bindAddress}:${listenPort}`,
    close(): Promise<void> {
      return closing ??= new Promise((resolve, reject) => {
        realtime.close();
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
