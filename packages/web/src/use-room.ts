import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { appendTurnChunk, type AgentChunk, type ContinueTarget, type DiffSourceResult, type LiveTurn, type RoomStatus, type TaskState, type WsEnvelope } from "@myharness/shared";
import { api, errorText, roomPath } from "./api.js";
import type { Approval, GitDiff, RoomDetail, RoomEvent } from "./types.js";

type Connection = "connecting" | "online" | "reconnecting";
export type RoomObservation = { room: RoomDetail } | { envelope: WsEnvelope };

function roomUpdate(view: RoomDetail, envelope: WsEnvelope): RoomDetail {
  if (envelope.seq <= view.streamSeq) return view;
  const next = { ...view, streamSeq: envelope.seq };
  switch (envelope.type) {
    case "room.state_changed": {
      const { status, taskState, continueTarget, hasActiveJob } = envelope.payload as {
        status: RoomStatus; taskState: TaskState; continueTarget?: ContinueTarget; hasActiveJob?: boolean;
      };
      const clear = taskState.mandateEpoch !== view.taskState.mandateEpoch ||
        status === "idle" || status === "paused" || status === "needs_check" || status === "interrupted_on_restart";
      const routing = hasActiveJob === undefined ? {} : { continueTarget, hasActiveJob };
      return { ...next, status, taskState, ...routing, liveTurns: clear ? [] : view.liveTurns };
    }
    case "event.appended": {
      const event = envelope.payload as RoomEvent;
      const turnId = event.kind === "agent_message" ? (event.payload as { turnId?: string } | undefined)?.turnId : undefined;
      if (view.events.some(({ id }) => id === event.id)) return next;
      return { ...next, events: [...view.events, event], liveTurns: view.liveTurns.filter((turn) => turn.turnId !== turnId) };
    }
    case "agent.chunk": {
      const chunk = envelope.payload as AgentChunk;
      const previous = view.liveTurns.find((turn) => turn.turnId === chunk.turnId);
      const initial: LiveTurn = previous ?? {
        turnId: chunk.turnId, roleId: chunk.roleId, startedAt: chunk.startedAt ?? envelope.ts, lastSeq: 0,
        text: "", thought: "", tool: [], configOptions: chunk.configOptions ?? [],
      };
      const turn = appendTurnChunk(initial, chunk, envelope.seq);
      return { ...next, liveTurns: previous
        ? view.liveTurns.map((item) => item.turnId === turn.turnId ? turn : item)
        : [...view.liveTurns, turn] };
    }
    case "diff.updated":
      return { ...next, diff: envelope.payload as GitDiff };
    case "turn.retries_changed": {
      const { retryableTurnIds } = envelope.payload as { retryableTurnIds: string[] };
      return { ...next, retryableTurnIds };
    }
    case "approval.requested": {
      const approval = envelope.payload as Approval;
      return { ...next, pendingApprovals: [...view.pendingApprovals.filter(({ id }) => id !== approval.id), approval] };
    }
    case "approval.resolved": {
      const { id } = envelope.payload as { id: string };
      return { ...next, pendingApprovals: view.pendingApprovals.filter((item) => item.id !== id) };
    }
  }
}

export function useRoom(id: string | undefined, watchDiff: boolean, observe?: (observation: RoomObservation) => void) {
  const [view, setView] = useState<RoomDetail>();
  const [connection, setConnection] = useState<Connection>("connecting");
  const [error, setError] = useState("");
  const refreshRef = useRef<() => void>(() => {});
  const refreshDiffRef = useRef<((signal: AbortSignal) => Promise<void>) | undefined>(undefined);
  const refresh = useCallback(() => refreshRef.current(), []);
  const room = view?.id === id ? view : undefined;
  const observer = useRef(observe);

  useLayoutEffect(() => { observer.current = observe; }, [observe]);

  useEffect(() => {
    setConnection("connecting");
    setError("");
    if (!id) return;

    let disposed = false;
    let current: RoomDetail | undefined;
    let frames: WsEnvelope[] = [];
    let request: AbortController | undefined;
    let socket: WebSocket | undefined;
    let retry: number | undefined;
    let scheduled: number | undefined;
    let paint: number | undefined;
    let delay = 400;
    let diffRevision = 0;

    function publish() {
      if (paint !== undefined) return;
      paint = window.requestAnimationFrame(() => {
        paint = undefined;
        if (!disposed && current) setView(current);
      });
    }

    function replaceSnapshot(force = false) {
      if (disposed || (request && !force)) return;
      diffRevision++;
      request?.abort();
      const controller = new AbortController();
      request = controller;
      void api<RoomDetail>(roomPath(id!), { signal: controller.signal }).then((snapshot) => {
        if (disposed || request !== controller) return;
        current = frames.reduce(roomUpdate, snapshot);
        frames = [];
        observer.current?.({ room: current });
        setError("");
        publish();
      }).catch((failure: unknown) => {
        if (disposed || request !== controller) return;
        setError(errorText(failure));
        if (current) {
          current = frames.reduce(roomUpdate, current);
          frames = [];
          publish();
        }
      }).finally(() => {
        if (request === controller) request = undefined;
      });
    }

    async function refreshDiff(signal: AbortSignal): Promise<void> {
      if (disposed || request || !current || current.status !== "coding") return;
      const { worktreePath, mandateEpoch } = current.taskState;
      if (!worktreePath) return;
      const revision = diffRevision;
      const { files, stat, patch } = await api<DiffSourceResult>(roomPath(id!) + "/diffs?source=task", { signal });
      if (disposed || signal.aborted || revision !== diffRevision || !current || current.status !== "coding" ||
        current.taskState.worktreePath !== worktreePath || current.taskState.mandateEpoch !== mandateEpoch) return;
      const previous = current.diff;
      if (previous && "patch" in previous && previous.patch === patch && previous.stat === stat) return;
      current = { ...current, diff: { files, stat, patch } };
      publish();
    }

    function refreshSoon() {
      if (scheduled !== undefined) return;
      scheduled = window.setTimeout(() => {
        scheduled = undefined;
        replaceSnapshot();
      }, 150);
    }

    function connect() {
      const url = new URL("/ws", window.location.href);
      url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("roomId", id!);
      const client = new WebSocket(url);
      socket = client;
      client.onopen = () => {
        if (disposed || socket !== client) return;
        delay = 400;
        setConnection("online");
        frames = [];
        replaceSnapshot(true);
      };
      client.onmessage = ({ data }) => {
        if (disposed || socket !== client || typeof data !== "string") return;
        let envelope: WsEnvelope;
        try {
          envelope = JSON.parse(data) as WsEnvelope;
        } catch {
          return;
        }
        if (envelope.roomId !== id || !envelope.seq) return;
        if (envelope.type === "diff.updated") diffRevision++;
        if (envelope.type === "event.appended" || envelope.type === "room.state_changed") observer.current?.({ envelope });
        if (!current || request) frames.push(envelope);
        else {
          current = roomUpdate(current, envelope);
          publish();
        }
        if (envelope.type === "event.appended") {
          const kind = (envelope.payload as RoomEvent).kind;
          if (kind === "plan_adopted" || kind === "model_switched" || kind === "direct_start" || kind === "commit_created") refreshSoon();
        }
      };
      client.onclose = () => {
        if (disposed || socket !== client) return;
        setConnection("reconnecting");
        replaceSnapshot();
        retry = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 5000);
      };
    }

    refreshRef.current = replaceSnapshot;
    refreshDiffRef.current = refreshDiff;
    connect();
    return () => {
      disposed = true;
      refreshRef.current = () => {};
      refreshDiffRef.current = undefined;
      request?.abort();
      window.clearTimeout(retry);
      window.clearTimeout(scheduled);
      if (paint !== undefined) window.cancelAnimationFrame(paint);
      if (socket) {
        socket.onclose = null;
        if (socket.readyState === WebSocket.CONNECTING) socket.onopen = () => socket?.close();
        else socket.close();
      }
    };
  }, [id]);

  useEffect(() => {
    if (!watchDiff || !room?.taskState.worktreePath || room.status !== "coding") return;
    let request: AbortController | undefined;
    let timer: number | undefined;
    function poll() {
      const refreshDiff = refreshDiffRef.current;
      if (!refreshDiff || request || document.visibilityState === "hidden") return;
      const controller = new AbortController();
      request = controller;
      void refreshDiff(controller.signal).catch(() => {}).finally(() => {
        if (request === controller) request = undefined;
      });
    }
    function updatePolling(event?: Event) {
      window.clearInterval(timer);
      if (document.visibilityState === "hidden") {
        request?.abort();
        request = undefined;
        return;
      }
      if (event) poll();
      timer = window.setInterval(poll, 4500);
    }
    updatePolling();
    document.addEventListener("visibilitychange", updatePolling);
    return () => {
      request?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", updatePolling);
    };
  }, [id, room?.status, room?.taskState.worktreePath, watchDiff]);

  return { room, connection, error, refresh };
}
