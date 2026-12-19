import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { isRoomActivity, type RoomActivityUpdate, type RoomEvent, type RoomStateChanged, type RoomSyncCursor,
  type WorkspaceRoomsChanged, type WsEnvelope } from "@myharness/shared";
import { HttpError } from "../errors.js";
import { resolveRoomEventSync } from "../runtime/room-projection.js";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { validateRequest } from "./access-guard.js";
import { AttentionRouter } from "./attention-router.js";
import { DiffWatchHub } from "./diff-watch.js";
import { errorResponse, httpNumber, maxBodySize, rejectUpgrade } from "./http-common.js";

export function createHttpRealtime(runtime: RoomRuntime, getPort: () => number) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maxBodySize });
  const subscriptions = new Map<WebSocket, string>();
  const workspaceSubscriptions = new Map<WebSocket, string | null>();
  const attention = new AttentionRouter();
  const diffWatch = new DiffWatchHub(runtime);
  let unsubscribe: (() => void) | undefined;

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      const url = validateRequest(request, getPort());
      if (url.pathname !== "/ws") throw new HttpError(404, "Route not found");
      const roomId = url.searchParams.get("roomId");
      const workspaceId = url.searchParams.get("workspaceId");
      const workspaceActivity = url.searchParams.get("workspaceActivity");
      const allWorkspaces = workspaceActivity === "all";
      if ((workspaceActivity !== null && !allWorkspaces) || Number(!!roomId) + Number(!!workspaceId) + Number(allWorkspaces) !== 1) {
        throw new HttpError(400, "Specify exactly one roomId, workspaceId, or workspaceActivity=all");
      }
      const afterValues = url.searchParams.getAll("afterEventId");
      const revisionValues = url.searchParams.getAll("stateRevision");
      if ((afterValues.length === 0) !== (revisionValues.length === 0)) {
        throw new HttpError(400, "afterEventId and stateRevision must be provided together");
      }
      let cursor: RoomSyncCursor | undefined;
      if (afterValues.length) {
        if (!roomId) throw new HttpError(400, "Room cursors require roomId");
        if (afterValues.length !== 1 || revisionValues.length !== 1) throw new HttpError(400, "Duplicate room sync cursor");
        cursor = {
          afterEventId: httpNumber(afterValues[0]!, "afterEventId", 0),
          stateRevision: httpNumber(revisionValues[0]!, "stateRevision", 0),
        };
      }
      const room = roomId ? runtime.getRoom(roomId) : undefined;
      if (workspaceId && !runtime.store.workspaces.getWorkspace(workspaceId)) throw new HttpError(404, "Workspace not found");
      sockets.handleUpgrade(request, socket, head, (client) => {
        client.on("error", () => client.terminate());
        if (room) {
          subscriptions.set(client, room.id);
          const release = () => {
            subscriptions.delete(client);
            diffWatch.unsubscribe(room.id, client);
          };
          client.once("close", release);
          client.once("error", release);
          diffWatch.listen(room.id, client);
          const current = runtime.getRoom(room.id);
          const synced = cursor ? resolveRoomEventSync(runtime.store, current, cursor) : undefined;
          const initial: WsEnvelope = { type: "room.state_changed", roomId: room.id, seq: 0, ts: Date.now(),
            payload: {
              ...runtime.roomState(current), archivedAt: current.archivedAt,
              ...(synced && { sync: synced.sync, events: synced.events,
                ...(synced.historyContext && { historyContext: synced.historyContext }),
                ...(synced.hasMoreEvents !== undefined && { hasMoreEvents: synced.hasMoreEvents }) }),
            } };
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
  }

  function activate(): void {
    // 全局候选也可能在另一房间确认。只给当前打开的房间推送各自可见的数量。
    runtime.store.onCandidatesChanged = () => {
      for (const roomId of new Set(subscriptions.values())) runtime.publishCandidateCount(roomId);
    };
    unsubscribe = runtime.subscribe((envelope) => {
      let encoded: string | undefined;
      if (envelope.type === "workspace.removed") {
        const workspaceId = (envelope.payload as { workspaceId?: string }).workspaceId;
        if (workspaceId) {
          for (const roomId of new Set(subscriptions.values())) {
            if (runtime.store.rooms.getRoom(roomId)?.workspaceId === workspaceId) diffWatch.dropRoom(roomId);
          }
        }
        const frame = JSON.stringify(envelope);
        for (const client of subscriptions.keys()) if (client.readyState === WebSocket.OPEN) client.send(frame);
        for (const client of workspaceSubscriptions.keys()) if (client.readyState === WebSocket.OPEN) client.send(frame);
        return;
      }
      if (envelope.type === "workspace.rooms_changed") {
        const payload = envelope.payload as WorkspaceRoomsChanged;
        if (payload.action === "deleted") diffWatch.dropRoom(payload.roomId);
        else if (payload.action === "updated") diffWatch.reconcile(payload.roomId);
        const frame = JSON.stringify(envelope);
        for (const [client, workspaceId] of workspaceSubscriptions) {
          if ((workspaceId === null || workspaceId === payload.workspaceId) && client.readyState === WebSocket.OPEN) client.send(frame);
        }
        return;
      }
      if (envelope.type === "operator.state_changed") {
        const frame = JSON.stringify(envelope);
        for (const [client, workspaceId] of workspaceSubscriptions) {
          if (workspaceId === null && client.readyState === WebSocket.OPEN) client.send(frame);
        }
        return;
      }
      for (const [client, roomId] of subscriptions) {
        if (roomId === envelope.roomId && client.readyState === WebSocket.OPEN) {
          client.send(encoded ??= JSON.stringify(envelope));
        }
      }
      if (envelope.type === "room.state_changed" && envelope.roomId) diffWatch.reconcile(envelope.roomId);
      if (!workspaceSubscriptions.size) return;
      const event = envelope.type === "event.appended" ? envelope.payload as RoomEvent : undefined;
      if (envelope.type !== "room.state_changed" && (!event || !isRoomActivity(event))) return;
      const room = runtime.store.rooms.getRoom(envelope.roomId);
      if (!room) return;
      const summary = envelope.type === "room.state_changed" ? envelope.payload as RoomStateChanged : runtime.roomSummary(room);
      const routed = attention.route(room, event);
      const activity: WsEnvelope<RoomActivityUpdate> = {
        ...envelope, type: "workspace.room_activity",
        payload: { workspaceId: room.workspaceId, title: room.title, status: room.status, inboxGroup: summary.taskState.inboxGroup, displayState: summary.displayState,
          mainlineView: summary.mainlineView ?? runtime.roomSummary(room).mainlineView,
          archivedAt: room.archivedAt ?? null, updatedAt: Math.max(room.updatedAt, event?.createdAt ?? 0),
          lastActivityId: event?.id, ...routed },
      };
      let activityFrame: string | undefined;
      for (const [client, workspaceId] of workspaceSubscriptions) {
        if ((workspaceId === null || workspaceId === room.workspaceId) && client.readyState === WebSocket.OPEN) {
          client.send(activityFrame ??= JSON.stringify(activity));
        }
      }
    });
  }

  function close(): void {
    runtime.store.onCandidatesChanged = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    diffWatch.close();
    for (const client of sockets.clients) client.terminate();
    sockets.close();
  }

  return { upgrade, activate, close };
}
