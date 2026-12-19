import { useEffect, useEffectEvent, type RefObject } from "react";
import type { OperatorStateChange, RoomActivityUpdate, WsEnvelope } from "@myharness/shared";
import type { ObservedActivity } from "./app-model.js";

interface WorkspaceActivityOptions {
  catalogReady: boolean;
  activity: RefObject<Map<string, ObservedActivity>>;
  received: RefObject<number>;
  onReconnect(): void;
  onOperatorStateChange(change: OperatorStateChange): void;
  onWorkspaceRoomsChanged(workspace: string, room: string, action?: string): void;
  onRoomActivity(roomId: string, payload: RoomActivityUpdate, activity: ObservedActivity): void;
  onWorkspaceRemoved(workspaceId: string): void;
}

export function useWorkspaceActivity(options: WorkspaceActivityOptions) {
  const { catalogReady, activity, received } = options;
  const onReconnect = useEffectEvent(options.onReconnect);
  const onOperatorStateChange = useEffectEvent(options.onOperatorStateChange);
  const onWorkspaceRoomsChanged = useEffectEvent(options.onWorkspaceRoomsChanged);
  const onRoomActivity = useEffectEvent(options.onRoomActivity);
  const onWorkspaceRemoved = useEffectEvent(options.onWorkspaceRemoved);

  useEffect(() => {
    if (!catalogReady) return;
    let retry: number | undefined;
    let socket: WebSocket | undefined;
    let closed = false;
    let opened = false;
    let failed = false;
    function connectActivity() {
      const url = new URL("/ws", window.location.href);
      url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("workspaceActivity", "all");
      const client = new WebSocket(url);
      socket = client;
      const sequences = new Map<string, number>();
      client.onopen = () => {
        if (opened || failed) onReconnect();
        opened = true;
        failed = false;
      };
      client.onmessage = ({ data }) => {
        if (closed || socket !== client || typeof data !== "string") return;
        let envelope: WsEnvelope;
        try {
          envelope = JSON.parse(data) as WsEnvelope;
        } catch { return; }
        if (envelope?.type === "workspace.removed") {
          const removed = (envelope.payload as { workspaceId?: string } | undefined)?.workspaceId;
          if (removed) onWorkspaceRemoved(removed);
          return;
        }
        if (envelope?.type === "workspace.rooms_changed") {
          const payload = envelope.payload as { workspaceId?: string; roomId?: string; action?: string } | undefined;
          if (payload?.workspaceId) onWorkspaceRoomsChanged(payload.workspaceId, payload.roomId ?? "", payload.action);
          return;
        }
        if (envelope?.type === "operator.state_changed") {
          onOperatorStateChange(envelope.payload as OperatorStateChange);
          return;
        }
        if (envelope?.type !== "workspace.room_activity") return;
        const { roomId, seq } = envelope;
        const payload = envelope.payload as RoomActivityUpdate;
        if (!payload?.workspaceId || seq <= (sequences.get(roomId) ?? 0)) return;
        sequences.set(roomId, seq);
        const previous = activity.current.get(roomId);
        const next = { ...payload, received: ++received.current, lastActivityId: Math.max(previous?.lastActivityId ?? 0, payload.lastActivityId ?? 0) };
        activity.current.set(roomId, next);
        onRoomActivity(roomId, payload, next);
      };
      client.onclose = () => {
        failed = true;
        if (!closed && socket === client) retry = window.setTimeout(connectActivity, 4000);
      };
    }
    connectActivity();
    return () => {
      closed = true;
      window.clearTimeout(retry);
      if (socket?.readyState === WebSocket.CONNECTING) socket.onopen = () => socket?.close();
      else socket?.close();
    };
  }, [catalogReady]);
}
