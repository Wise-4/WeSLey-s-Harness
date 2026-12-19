import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { isRoomActivity, type RoomActivityUpdate, type RoomEvent, type RoomRecord, type RoomStateChanged, type WsEnvelope } from "@myharness/shared";
import { HttpError } from "../errors.js";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { errorResponse, maxBodySize, rejectUpgrade, validateRequest } from "./http-common.js";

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

export function createHttpRealtime(runtime: RoomRuntime, getPort: () => number) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maxBodySize });
  const subscriptions = new Map<WebSocket, string>();
  const workspaceSubscriptions = new Map<WebSocket, string | null>();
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
      const room = roomId ? runtime.getRoom(roomId) : undefined;
      if (workspaceId && !runtime.store.workspaces.getWorkspace(workspaceId)) throw new HttpError(404, "Workspace not found");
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
  }

  function activate(): void {
    // 全局候选也可能在另一房间确认。只给当前打开的房间推送各自可见的数量。
    runtime.store.onCandidatesChanged = () => {
      for (const roomId of new Set(subscriptions.values())) runtime.publishCandidateCount(roomId);
    };
    unsubscribe = runtime.subscribe((envelope) => {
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
      const room = runtime.store.rooms.getRoom(envelope.roomId);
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
  }

  function close(): void {
    runtime.store.onCandidatesChanged = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    for (const client of sockets.clients) client.terminate();
    sockets.close();
  }

  return { upgrade, activate, close };
}
