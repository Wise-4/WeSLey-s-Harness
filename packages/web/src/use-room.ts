import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { appendTurnChunk, isRoomActivity, type AgentChunk, type DiffSourceResult, type LiveTurn, type RoomQueueItem, type RoomStateChanged, type TerminalState, type TurnProgress, type WsEnvelope } from "@myharness/shared";
import { api, ApiError, errorText, roomEventsPath, roomPath } from "./api.js";
import type { GitDiff, RoomDetail, RoomEvent, RoomHistoryPage } from "./types.js";

type Connection = "connecting" | "online" | "reconnecting";
export type TerminalUpdate = { roomId: string; seq: number; state: TerminalState };

const cachedRooms = 8;
const cachedEvents = 120;
const bufferedFrames = 512;

function rememberRoom(cache: Map<string, RoomDetail>, room: RoomDetail) {
  cache.delete(room.id);
  cache.set(room.id, room.events.length > cachedEvents
    ? { ...room, events: room.events.slice(-cachedEvents), hasMoreEvents: true }
    : room);
  if (cache.size > cachedRooms) cache.delete(cache.keys().next().value!);
}

export function retainHistory(previous: RoomDetail | undefined, snapshot: RoomDetail): RoomDetail {
  const first = snapshot.events[0]?.id;
  if (!previous || first === undefined) return snapshot;
  const overlap = previous.events.findIndex((event) => event.id === first);
  return overlap > 0
    ? { ...snapshot, events: [...previous.events.slice(0, overlap), ...snapshot.events], hasMoreEvents: previous.hasMoreEvents }
    : snapshot;
}

export function roomUpdate(view: RoomDetail, envelope: WsEnvelope): RoomDetail {
  if (envelope.seq <= view.streamSeq) return view;
  const next = { ...view, streamSeq: envelope.seq };
  switch (envelope.type) {
    case "room.state_changed": {
      const { status, taskState, displayState, archivedAt, hasActiveJob, activeRoleIds, activeTurnIds,
        messageFlowVersion, conversationRoleId, resumeTarget, organizationResumeRoleId } = envelope.payload as RoomStateChanged;
      const clear = taskState.mandateEpoch !== view.taskState.mandateEpoch;
      const routing = hasActiveJob === undefined ? {} : { hasActiveJob };
      const liveTurns = activeTurnIds ? view.liveTurns.filter(({ turnId }) => activeTurnIds.includes(turnId)) : clear ? [] : view.liveTurns;
      return { ...next, status, taskState, displayState, updatedAt: Math.max(view.updatedAt, envelope.ts),
        ...routing, ...(messageFlowVersion !== undefined && { messageFlowVersion, conversationRoleId, resumeTarget, organizationResumeRoleId }),
        ...(archivedAt !== undefined && { archivedAt }),
        ...(archivedAt !== undefined && archivedAt !== (view.archivedAt ?? null) && { diff: undefined }), ...(activeRoleIds && { activeRoleIds }), liveTurns };
    }
    case "event.appended": {
      const event = envelope.payload as RoomEvent;
      const turnId = event.kind === "agent_message" ? (event.payload as { turnId?: string } | undefined)?.turnId : undefined;
      if (view.events.some(({ id }) => id === event.id)) return next;
      const participation = event.kind === "agent_message" || event.kind === "agent_assigned" || event.kind === "agent_artifact" || event.kind === "tool_denied";
      const prior = participation ? view.agentParticipants?.find(({ roleId }) => roleId === event.actorId) : undefined;
      const agentParticipants = participation ? [{
        roleId: event.actorId, turns: (prior?.turns ?? 0) + Number(event.kind === "agent_message"), lastAt: event.createdAt,
      }, ...(view.agentParticipants ?? []).filter(({ roleId }) => roleId !== event.actorId)] : view.agentParticipants;
      return { ...next, events: [...view.events, event], lastActivityId: isRoomActivity(event)
        ? Math.max(view.lastActivityId ?? 0, event.id) : view.lastActivityId,
        agentParticipants, liveTurns: view.liveTurns.filter((turn) => turn.turnId !== turnId) };
    }
    case "turn.progress": {
      const turn = envelope.payload as TurnProgress;
      if (turn.phase === "ended") return { ...next, liveTurns: view.liveTurns.filter(item => item.turnId !== turn.turnId) };
      return { ...next, liveTurns: view.liveTurns.some(item => item.turnId === turn.turnId)
        ? view.liveTurns.map(item => item.turnId === turn.turnId ? turn : item)
        : [...view.liveTurns, turn] };
    }
    case "agent.chunk": {
      const chunk = envelope.payload as AgentChunk;
      const previous = view.liveTurns.find((turn) => turn.turnId === chunk.turnId);
      const initial: LiveTurn = previous ?? {
        turnId: chunk.turnId, roleId: chunk.roleId, profileVersion: chunk.profileVersion,
        startedAt: chunk.startedAt ?? envelope.ts, lastSeq: 0,
        nodeId: chunk.nodeId, requestEventId: chunk.requestEventId,
        text: "", thought: "", tool: [], configOptions: chunk.configOptions ?? [],
      };
      const turn = appendTurnChunk(initial, chunk, envelope.seq);
      return { ...next, liveTurns: previous
        ? view.liveTurns.map((item) => item.turnId === turn.turnId ? turn : item)
        : [...view.liveTurns, turn] };
    }
    case "room.queue_changed":
      return { ...next, queue: (envelope.payload as { queue: RoomQueueItem[] }).queue };
    case "diff.updated":
      return { ...next, diff: envelope.payload as GitDiff };
    case "turn.retries_changed": {
      const { retryableTurnIds } = envelope.payload as { retryableTurnIds: string[] };
      return { ...next, retryableTurnIds };
    }
    default: return next;
  }
}

export function useRoom(id: string | undefined, watchDiff: boolean) {
  const [view, setView] = useState<RoomDetail>();
  const [connection, setConnection] = useState<Connection>("connecting");
  const [error, setError] = useState("");
  const [terminalUpdate, setTerminalUpdate] = useState<TerminalUpdate>();
  const cache = useRef(new Map<string, RoomDetail>());
  const forgetActiveRoom = useRef<((roomId: string) => void) | undefined>(undefined);
  const terminalSequence = useRef(0);
  const refreshRef = useRef<((force: boolean) => void) | undefined>(undefined);
  const refreshDiffRef = useRef<((signal: AbortSignal) => Promise<void>) | undefined>(undefined);
  const refresh = useCallback(() => refreshRef.current?.(true), []);
  const forgetRoom = useCallback((roomId: string) => {
    cache.current.delete(roomId);
    forgetActiveRoom.current?.(roomId);
  }, []);
  const historyRef = useRef<((until?: number, signal?: AbortSignal) => Promise<boolean>) | undefined>(undefined);
  const loadHistory = useCallback((until?: number, signal?: AbortSignal) =>
    historyRef.current?.(until, signal) ?? Promise.resolve(false), []);
  const room = view?.id === id ? view : id ? cache.current.get(id) : undefined;

  useLayoutEffect(() => {
    setConnection("connecting");
    setError("");
    setTerminalUpdate(undefined);
    let current = id ? cache.current.get(id) : undefined;
    setView(current);
    if (!id) return;

    let disposed = false;
    let synced = false;
    let frames: WsEnvelope[] = [];
    let request: AbortController | undefined;
    let historyRequest: AbortController | undefined;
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
      void api<RoomDetail>(roomPath(id!) + "?includeDiff=false", { signal: controller.signal }).then((snapshot) => {
        if (disposed || request !== controller) return;
        current = frames.reduce(roomUpdate, retainHistory(current, snapshot));
        frames = [];
        synced = socket?.readyState === WebSocket.OPEN;
        setError("");
        publish();
      }).catch((failure: unknown) => {
        if (disposed || request !== controller) return;
        setError(errorText(failure));
        if (failure instanceof ApiError && failure.status === 404) {
          cache.current.delete(id!);
          dispose(false);
          setView(undefined);
        } else if (current && synced) {
          current = frames.reduce(roomUpdate, current);
          frames = [];
          publish();
        } else if (socket?.readyState === WebSocket.OPEN) {
          window.clearTimeout(scheduled);
          scheduled = window.setTimeout(() => {
            scheduled = undefined;
            replaceSnapshot();
          }, 2000);
        }
      }).finally(() => {
        if (request === controller) request = undefined;
      });
    }

    async function loadEarlier(until?: number, callerSignal?: AbortSignal): Promise<boolean> {
      const first = current?.events[0]?.id;
      if (disposed || callerSignal?.aborted || first === undefined || !current?.hasMoreEvents ||
        (until !== undefined && until >= first)) return false;
      historyRequest?.abort();
      const controller = new AbortController();
      historyRequest = controller;
      const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
      let beforeId = first;
      let remaining: boolean = true;
      const pages: RoomEvent[][] = [];
      try {
        do {
          const page = await api<RoomHistoryPage>(roomEventsPath(id!, beforeId, until === undefined ? 50 : 100), { signal });
          if (disposed || signal.aborted) return false;
          if (page.events.length) {
            pages.push(page.events);
            beforeId = page.events[0]!.id;
          }
          remaining = page.hasMoreEvents && page.events.length > 0;
        } while (until !== undefined && remaining && beforeId > until);
        if (!current || historyRequest !== controller || current.events[0]?.id !== first) return false;
        current = { ...current, events: [...pages.reverse().flat(), ...current.events], hasMoreEvents: remaining };
        publish();
        return true;
      } catch (error) {
        if (signal.aborted) return false;
        throw error;
      } finally {
        if (historyRequest === controller) historyRequest = undefined;
      }
    }

    async function refreshDiff(signal: AbortSignal): Promise<void> {
      if (disposed || !synced || request || !current || current.status !== "coding") return;
      const { worktreePath, mandateEpoch } = current.taskState;
      if (!worktreePath) return;
      const revision = diffRevision;
      const { files, stat, patch, review } = await api<DiffSourceResult>(roomPath(id!) + "/diffs?source=task", { signal });
      if (disposed || signal.aborted || revision !== diffRevision || !current || current.status !== "coding" ||
        current.taskState.worktreePath !== worktreePath || current.taskState.mandateEpoch !== mandateEpoch) return;
      const previous = current.diff;
      if (previous && "patch" in previous && previous.patch === patch && previous.stat === stat && previous.review?.id === review?.id) return;
      current = { ...current, diff: { files, stat, patch, review } };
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
        window.clearTimeout(scheduled);
        scheduled = undefined;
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
        if (envelope.type === "terminal.updated") {
          setTerminalUpdate({ roomId: id!, seq: ++terminalSequence.current, state: envelope.payload as TerminalState });
          return;
        }
        if (!synced || request) {
          if (frames.length === bufferedFrames) {
            frames = [];
            synced = false;
            replaceSnapshot(true);
          }
          frames.push(envelope);
        } else if (current && envelope.seq > current.streamSeq) {
          current = roomUpdate(current, envelope);
          publish();
        }
        if (envelope.type === "event.appended") {
          const kind = (envelope.payload as RoomEvent).kind;
          if (kind === "model_switched" || kind === "role_session_reset" || kind === "commit_created") refreshSoon();
        }
      };
      client.onclose = () => {
        if (disposed || socket !== client) return;
        socket = undefined;
        synced = false;
        frames = [];
        historyRequest?.abort();
        setTerminalUpdate(undefined);
        setConnection("reconnecting");
        replaceSnapshot(true);
        retry = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 5000);
      };
    }

    function dispose(save: boolean) {
      if (disposed) return;
      disposed = true;
      if (save && current) rememberRoom(cache.current, current);
      refreshRef.current = undefined;
      refreshDiffRef.current = undefined;
      historyRef.current = undefined;
      forgetActiveRoom.current = undefined;
      historyRequest?.abort();
      request?.abort();
      window.clearTimeout(retry);
      window.clearTimeout(scheduled);
      if (paint !== undefined) window.cancelAnimationFrame(paint);
      if (socket) {
        socket.onclose = null;
        socket.onmessage = null;
        socket.close();
      }
    }
    refreshRef.current = replaceSnapshot;
    refreshDiffRef.current = refreshDiff;
    historyRef.current = loadEarlier;
    forgetActiveRoom.current = (roomId) => {
      if (roomId !== id) return;
      dispose(false);
      setView(undefined);
    };
    connect();
    refreshSoon();
    return () => dispose(true);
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

  return { room, connection, error, refresh, forgetRoom, loadHistory,
    terminalUpdate: terminalUpdate?.roomId === id ? terminalUpdate : undefined };
}
