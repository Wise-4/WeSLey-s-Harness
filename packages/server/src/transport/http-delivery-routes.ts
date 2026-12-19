import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "../errors.js";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { deliveryHeadsInput, deliveryTargetInput, revertInput, workspaceOpenInput, worktreeRemovalInput } from "../runtime/inputs.js";
import { httpNumber, readJsonBody, respond } from "./http-common.js";

async function handleWorkspaceDelivery(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  const [, resource, id, action, key] = parts;
  if (resource !== "workspaces" || !id) return false;
  const get = request.method === "GET";
  const post = request.method === "POST";
  if (post && action === "open" && parts.length === 4) {
    const input = workspaceOpenInput(await readJsonBody(request));
    const opened = await runtime.delivery.openWorkspace(id, input.worktreeId);
    return respond(response, 200, opened);
  }
  if (action === "worktrees") {
    if (get && parts.length === 4) {
      return respond(response, 200, await runtime.delivery.managedWorktrees(id));
    }
    if (post && key === "prune" && parts.length === 5) {
      return respond(response, 200, await runtime.delivery.pruneWorktrees(id));
    }
    if (request.method === "DELETE" && key && parts.length === 5) {
      const { expectedHead, confirmDirty } = worktreeRemovalInput(await readJsonBody(request));
      const removed = await runtime.delivery.removeManagedWorktree(id, key, expectedHead, confirmDirty);
      return respond(response, 200, removed);
    }
  }
  if (get && action === "branches" && parts.length === 4) {
    return respond(response, 200, await runtime.delivery.listBranches(id, url.searchParams.get("project") ?? undefined));
  }
  return false;
}

async function handleRoomDelivery(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  const [, resource, id, action, key, subAction] = parts;
  if (resource !== "rooms" || !id) return false;
  const get = request.method === "GET";
  const post = request.method === "POST";
  if (action === "delivery" && parts.length === 5) {
    if (get && key === "preflight") {
      return respond(response, 200, await runtime.delivery.deliveryPreflight(id));
    }
    if (post && key === "target") {
      const input = deliveryTargetInput(await readJsonBody(request, 4096));
      const changed = await runtime.delivery.changeDeliveryTarget(id, input);
      return respond(response, 200, changed);
    }
    if (post && key === "merge") {
      const input = deliveryHeadsInput(await readJsonBody(request));
      const delivered = await runtime.delivery.deliver(id, input);
      return respond(response, 200, delivered);
    }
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
  if (action === "checkpoints") {
    if (get && parts.length === 4) {
      return respond(response, 200, runtime.delivery.checkpoints(id));
    }
    if (post && key && subAction === "restore" && parts.length === 6) {
      const checkpointId = httpNumber(key, "checkpointId", 1);
      const restored = await runtime.delivery.restoreCheckpoint(id, checkpointId);
      return respond(response, 200, restored);
    }
  }
  if (post && action === "revert-turn" && parts.length === 4) {
    const { expected } = revertInput(await readJsonBody(request));
    const reverted = await runtime.delivery.revertTurn(id, expected);
    return respond(response, 200, reverted);
  }
  if (post && action === "task" && key === "reset" && parts.length === 5) {
    return respond(response, 200, await runtime.delivery.resetTask(id));
  }
  return false;
}

export async function handleDeliveryRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  switch (parts[1]) {
    case "workspaces":
      return handleWorkspaceDelivery(runtime, request, response, url, parts);
    case "rooms":
      return handleRoomDelivery(runtime, request, response, url, parts);
    default:
      return false;
  }
}
