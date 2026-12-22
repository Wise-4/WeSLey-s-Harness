import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "../errors.js";
import { readAcceptanceFile } from "../runtime/acceptance-file.js";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { decisionInput, diffReviewCreateInput, diffReviewDeleteInput, diffReviewDispatchInput, diffReviewResolveInput,
  diffReviewUpdateInput, endTaskInput, messageInput, overrideInput, processAcknowledgementInput, roomResumeInput,
  roomUpdateInput } from "../runtime/inputs.js";
import { messageBodyLimit } from "../storage/attachments.js";
import { httpNumber, httpString, readJsonBody, respond } from "./http-common.js";
import { readRoomDirectory, readRoomFile, roomFileError, roomFileLimits, roomFileSource, searchRoomFiles, searchRoomFilesAcross } from "./room-files.js";

async function handleExternalSessionRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  const [, , id, action, key] = parts;
  if (!id || action !== "external-session") return false;
  if (request.method === "GET" && parts.length === 4) {
    return respond(response, 200, url.searchParams.get("wait") === "1"
      ? await runtime.waitExternalSession(id)
      : runtime.externalSession(id));
  }
  if (request.method === "POST" && parts.length === 4) {
    const body = await readJsonBody(request, 4096);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object");
    const input = body as Record<string, unknown>;
    const keys = Object.keys(input);
    if (keys.length !== 1 || keys[0] !== "reference") throw new HttpError(400, "Only reference is accepted");
    return respond(response, 200, await runtime.bindExternalSession(id, input.reference));
  }
  if (request.method === "POST" && key === "refresh" && parts.length === 5) {
    return respond(response, 200, await runtime.refreshExternalSession(id));
  }
  if (request.method === "DELETE" && parts.length === 4) {
    return respond(response, 200, await runtime.unbindExternalSession(id));
  }
  return false;
}

async function handleDiffReviewRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, parts: string[],
): Promise<boolean> {
  const [, , id, action, key, subAction] = parts;
  if (action !== "diff-review" || !id) return false;
  const get = request.method === "GET";
  const post = request.method === "POST";
  if (parts.length === 4) {
    if (get) {
      return respond(response, 200, { notes: runtime.diffReviewNotes(id) });
    }
    if (post) {
      const input = diffReviewCreateInput(await readJsonBody(request));
      const created = await runtime.createDiffReviewNote(id, input);
      return respond(response, 201, created);
    }
  }
  if (post && key === "dispatch" && parts.length === 5) {
    const input = diffReviewDispatchInput(await readJsonBody(request));
    const dispatched = await runtime.dispatchDiffReview(id, input);
    return respond(response, 202, dispatched);
  }
  if (key && parts.length === 5) {
    if (request.method === "PATCH") {
      const input = diffReviewUpdateInput(await readJsonBody(request));
      const updated = await runtime.updateDiffReviewNote(id, key, input);
      return respond(response, 200, updated);
    }
    if (request.method === "DELETE") {
      const revision = diffReviewDeleteInput(await readJsonBody(request));
      const deleted = await runtime.deleteDiffReviewNote(id, key, revision);
      return respond(response, 200, deleted);
    }
  }
  if (post && key && subAction === "resolve" && parts.length === 6) {
    const input = diffReviewResolveInput(await readJsonBody(request));
    const resolved = await runtime.resolveDiffReviewNote(id, key, input);
    return respond(response, 200, resolved);
  }
  return false;
}

async function handleRoomFileRead(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  const [, , id, action, key] = parts;
  if (request.method !== "GET" || action !== "files" || !id || !(parts.length === 4 || parts.length === 5 && key === "content")) return false;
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
    const room = runtime.getRoom(id);
    const workspace = runtime.projectWorkspace(room);
    let root: string;
    let result;
    if (query !== null && !projectParam && source === "repo") {
      result = await searchRoomFilesAcross((workspace.projects ?? []).map(({ name: projectName, repoRoot: project, defaultBranch }) =>
        ({ project, projectName, root: project, folder: !defaultBranch })),
        source, query, controller.signal);
      root = result.root;
    } else {
      root = await runtime.delivery.fileRoot(id, source, projectParam);
      if (expected !== null && expected !== root) throw new HttpError(409, "Room file root changed; refresh the file browser");
      const member = workspace.projects?.find(({ repoRoot }) => repoRoot === root);
      const folder = source === "repo" && member?.defaultBranch === "";
      result = query !== null ? await searchRoomFiles(root, source, query, controller.signal, folder)
        : key === "content" ? await readRoomFile(root, source, path, controller.signal, folder)
        : await readRoomDirectory(root, source, path, controller.signal, folder);
      result = { ...result, ...(member && { project: member.repoRoot, projectName: member.name }) };
    }
    return respond(response, 200, result);
  } catch (error) {
    roomFileError(error);
    return false;
  } finally {
    response.off("close", cancel);
  }
}

async function handleRoomReadRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  const [, , id, action, key, subAction] = parts;
  if (!id) return false;
  const get = request.method === "GET";
  if (get && action === "acceptance-file" && parts.length === 4) {
    const query = (name: string) => {
      const values = url.searchParams.getAll(name);
      if (values.length !== 1) throw new HttpError(400, "Expected " + name);
      return values[0]!;
    };
    const input = {
      taskSourceEventId: httpNumber(query("taskSourceEventId"), "taskSourceEventId", 1),
      revision: httpNumber(query("revision"), "revision", 0),
      candidate: query("candidate"),
      path: query("path"),
    };
    const controller = new AbortController();
    const cancel = () => { if (!response.writableEnded) controller.abort(new HttpError(409, "File request cancelled")); };
    response.once("close", cancel);
    try {
      return respond(response, 200, await readAcceptanceFile(runtime, id, input, controller.signal));
    } catch (error) {
      roomFileError(error);
      return false;
    } finally {
      response.off("close", cancel);
    }
  }
  if (get && action === "proposal" && parts.length === 4) {
    return respond(response, 200, { proposal: await runtime.pendingProposal(id) });
  }
  if (action === "files") return handleRoomFileRead(runtime, request, response, url, parts);
  if (get && action === "handoff" && parts.length === 4) {
    if (url.searchParams.has("preparedId")) {
      if (url.searchParams.has("replyId")) throw new HttpError(400, "Expected one handoff cursor");
      const preparedId = httpNumber(url.searchParams.get("preparedId")!, "preparedId", 1);
      return respond(response, 200, await runtime.handoffPreview(id, preparedId));
    }
    const replyId = httpNumber(url.searchParams.get("replyId") ?? "", "replyId", 1);
    return respond(response, 200, await runtime.handoffs.view(runtime.getRoom(id), replyId));
  }
  if (get && action === "history-context" && parts.length === 4) {
    const ids = url.searchParams.getAll("eventId").map(value => httpNumber(value, "eventId", 1));
    if (!ids.length || ids.length > 100 || new Set(ids).size !== ids.length) {
      throw new HttpError(400, "Expected 1 to 100 unique history event IDs");
    }
    const context = runtime.store.roomEvents.roomHistoryContext(id, ids);
    if (!context) throw new HttpError(404, "Decision or memory update not found in this room");
    return respond(response, 200, context);
  }
  if (get && action === "events" && parts.length === 4) {
    const cursors = (["beforeId", "aroundId", "afterId"] as const).filter(key => url.searchParams.has(key));
    const cursorKey = cursors[0];
    if (cursorKey && (cursors.length !== 1 || url.searchParams.getAll(cursorKey).length !== 1)) throw new HttpError(400, "Expected one event cursor");
    const limit = httpNumber(url.searchParams.get("limit") ?? "50", "limit", 1, 100);
    return respond(response, 200, runtime.roomEvents(id, cursorKey && httpNumber(url.searchParams.get(cursorKey)!, cursorKey, 1), limit, cursorKey));
  }
  if (get && action === "agent-history") {
    if (parts.length === 4) {
      const query = url.searchParams;
      const roleId = httpString(query.get("roleId"), "roleId", 128);
      const scope = query.get("scope");
      if (scope !== "room" && scope !== "task") throw new HttpError(400, "Invalid agent history scope");
      const node = query.get("nodeId");
      if (node !== null && scope !== "task") throw new HttpError(400, "nodeId requires task scope");
      const before = query.get("beforeId");
      const limit = httpNumber(query.get("limit") ?? "12", "limit", 1, 30);
      return respond(response, 200, runtime.agentHistory(id, roleId, scope,
        node === null ? undefined : httpString(node, "nodeId", 128),
        before === null ? undefined : httpNumber(before, "beforeId", 1), limit));
    }
    if (key && (parts.length === 5 || parts.length === 6 && subAction === "diff")) {
      const eventId = httpNumber(key, "eventId", 1);
      const detail = subAction === "diff" ? await runtime.agentHistoryDiff(id, eventId) : runtime.agentHistoryDetail(id, eventId);
      return respond(response, 200, detail);
    }
  }
  if (get && action === "milestones" && parts.length === 4) {
    const after = httpNumber(url.searchParams.get("afterId") ?? "0", "afterId", 0);
    const task = url.searchParams.get("taskId");
    return respond(response, 200, runtime.roomMilestones(id, after, task === null ? undefined : httpNumber(task, "taskId", 1)));
  }
  if (get && parts.length === 3) {
    const afterValues = url.searchParams.getAll("afterEventId");
    const revisionValues = url.searchParams.getAll("stateRevision");
    if ((afterValues.length === 0) !== (revisionValues.length === 0)) {
      throw new HttpError(400, "afterEventId and stateRevision must be provided together");
    }
    let cursor;
    if (afterValues.length) {
      if (afterValues.length !== 1 || revisionValues.length !== 1) throw new HttpError(400, "Duplicate room sync cursor");
      cursor = {
        afterEventId: httpNumber(afterValues[0]!, "afterEventId", 0),
        stateRevision: httpNumber(revisionValues[0]!, "stateRevision", 0),
      };
    }
    return respond(response, 200, await runtime.readRoom(id, url.searchParams.get("includeDiff") !== "false", cursor));
  }
  if (get && action === "attachments" && key && parts.length === 5) {
    const { mimeType, bytes } = await runtime.readAttachment(id, key);
    response.writeHead(200, {
      "Content-Type": mimeType, "Content-Length": bytes.length, "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
    }).end(bytes);
    return true;
  }
  return false;
}

async function handleRoomQueueRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, parts: string[],
): Promise<boolean> {
  const [, , id, action, key] = parts;
  if (!id) return false;
  if (request.method === "DELETE" && action === "queue" && (parts.length === 4 || key && parts.length === 5)) {
    return respond(response, 200, await runtime.cancelQueued(id, key));
  }
  if (action === "terminal" && parts.length === 5) {
    if (request.method === "GET" && key === "state") {
      return respond(response, 200, runtime.terminal.state(id) ?? null);
    }
    if (request.method === "POST" && key === "stop") {
      return respond(response, 200, (await runtime.terminal.stop(id)) ?? null);
    }
    if (request.method === "POST" && key === "run") {
      const value = await readJsonBody(request, 32 * 1024) as { command?: unknown } | null;
      const command = httpString(value?.command, "command", 8 * 1024);
      return respond(response, 202, await runtime.terminal.run(id, command));
    }
  }
  return false;
}

async function handleRoomMutationRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, parts: string[],
): Promise<boolean> {
  const [, , id, action, key, subAction] = parts;
  if (!id) return false;
  const post = request.method === "POST";
  if (request.method === "PATCH" && parts.length === 3) {
    const before = runtime.getRoom(id);
    const input = roomUpdateInput(await readJsonBody(request));
    const updated = await runtime.updateRoom(id, input);
    const current = runtime.getRoom(id);
    if (input.title !== undefined && updated.title !== before.title) {
      runtime.broadcast("workspace.rooms_changed", { workspaceId: current.workspaceId, roomId: id, action: "updated" });
    }
    return respond(response, 200, runtime.roomSummary(current));
  }
  if (request.method === "DELETE" && parts.length === 3) {
    const room = runtime.getRoom(id);
    const deleted = await runtime.deleteRoom(id);
    runtime.broadcast("workspace.rooms_changed", { workspaceId: room.workspaceId, roomId: id, action: "deleted" });
    return respond(response, 200, deleted);
  }
  if (post && parts.length === 4 && (action === "archive" || action === "restore")) {
    const before = runtime.getRoom(id);
    await runtime.setRoomArchived(id, action === "archive");
    const current = runtime.getRoom(id);
    if ((before.archivedAt ?? null) !== (current.archivedAt ?? null)) {
      runtime.broadcast("workspace.rooms_changed", { workspaceId: current.workspaceId, roomId: id, action: "updated" });
    }
    return respond(response, 200, runtime.roomSummary(current));
  }
  if (post && action === "turns" && key && subAction === "stop" && parts.length === 6) {
    return respond(response, 200, await runtime.stopTurn(id, key));
  }
  if (post && parts.length === 4) {
    if (action === "messages") {
      const input = messageInput(await readJsonBody(request, messageBodyLimit));
      return respond(response, 202, await runtime.sendMessage(id, input));
    }
    if (action === "stop") {
      return respond(response, 200, await runtime.stop(id));
    }
  }
  if (post && action === "task" && key === "end" && parts.length === 5) {
    const input = endTaskInput(await readJsonBody(request, 4096));
    return respond(response, 200, await runtime.endTask(id, input));
  }
  if (post && action === "resume" && parts.length === 4) {
    const input = roomResumeInput(await readJsonBody(request, 4096, true));
    return respond(response, 202, await runtime.resume(id, input));
  }
  if (post && action === "dismiss-notice" && parts.length === 4) {
    return respond(response, 200, await runtime.dismissNotice(id));
  }
  if (post && action === "recheck-processes" && parts.length === 4) {
    return respond(response, 200, await runtime.recheckProcesses(id));
  }
  if (post && action === "acknowledge-processes" && parts.length === 4) {
    const acknowledgement = processAcknowledgementInput(await readJsonBody(request));
    return respond(response, 200, await runtime.recheckProcesses(id, acknowledgement));
  }
  if (post && action === "decision" && parts.length === 4) {
    const input = decisionInput(await readJsonBody(request));
    return respond(response, 202, await runtime.decide(id, input));
  }
  if (post && action === "roles" && key && subAction === "override" && parts.length === 6) {
    const input = overrideInput(await readJsonBody(request));
    return respond(response, 200, await runtime.overrideRole(id, key, input));
  }
  if (post && action === "roles" && key && subAction === "reset-session" && parts.length === 6) {
    return respond(response, 200, await runtime.resetRoleSession(id, key));
  }
  return false;
}

export async function handleRoomRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  const [, resource, id, action, key] = parts;
  if (resource !== "rooms" || !id) return false;
  if (action === "external-session") return handleExternalSessionRoutes(runtime, request, response, url, parts);
  if (action === "diff-review") return handleDiffReviewRoutes(runtime, request, response, parts);
  if (action === "queue" || action === "terminal") return handleRoomQueueRoutes(runtime, request, response, parts);
  if (action === "acceptance-file" || action === "files" || action === "proposal" || action === "handoff" || action === "history-context" ||
      action === "events" || action === "agent-history" || action === "milestones" || action === "attachments" ||
      parts.length === 3 && request.method === "GET") {
    return handleRoomReadRoutes(runtime, request, response, url, parts);
  }
  if (parts.length === 3 || action === "archive" || action === "restore" || action === "turns" || action === "messages" ||
      action === "stop" || action === "task" && key === "end" || action === "resume" || action === "dismiss-notice" ||
      action === "recheck-processes" || action === "acknowledge-processes" || action === "decision" || action === "roles") {
    return handleRoomMutationRoutes(runtime, request, response, parts);
  }
  return false;
}
