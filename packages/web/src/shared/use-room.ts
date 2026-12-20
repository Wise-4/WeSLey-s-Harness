import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { appendTurnChunk, isRoomActivity, type AgentChunk, type DecisionCard, type DecisionInput, type DiffSourceResult, type LiveTurn,
  type MemoryUndonePayload, type RoomHistoryContext, type RoomQueueItem, type RoomStateChanged, type RoomSyncCursor,
  type TerminalState, type TurnProgress, type WsEnvelope } from "@myharness/shared";
import { api, ApiError, errorText, openHistory, roomEventsPath, roomPath } from "./api.js";
import { LiveDiffWatcher, type DiffInvalidatedPayload } from "./live-diff.js";
import type { GitDiff, RoomDetail, RoomEvent, RoomHistoryPage } from "./types.js";
import { timelinePosition } from "../chat/use-timeline-window.js";

type Connection = "connecting" | "online" | "reconnecting";
export type TerminalUpdate = { roomId: string; seq: number; state: TerminalState };

const cachedRooms = 8;
const cachedEvents = 120;
const bufferedFrames = 512;
type LoadHistory = (target?: number | "after" | "latest", signal?: AbortSignal) => Promise<boolean>;

function mergeContext(a?: RoomHistoryPage["historyContext"], b?: RoomHistoryPage["historyContext"]) {
  if (!a || !b) return a ?? b;
  return { answers: [...a.answers ?? [], ...b.answers ?? []], undone: [...a.undone ?? [], ...b.undone ?? []] };
}

function snapshotCursor(room: RoomDetail | undefined, roomId: string): RoomSyncCursor | undefined {
  if (!room || room.id !== roomId || room.openingHistory) return undefined;
  const stateRevision = room.stateRevision;
  if (typeof stateRevision !== "number" || !Number.isSafeInteger(stateRevision) || stateRevision < 0) return undefined;
  const afterEventId = room.events.at(-1)?.id ?? 0;
  if (!Number.isSafeInteger(afterEventId) || afterEventId < 0) return undefined;
  return { afterEventId, stateRevision };
}

function snapshotPath(roomId: string, cursor?: RoomSyncCursor): string {
  const query = new URLSearchParams({ includeDiff: "false" });
  if (cursor) {
    query.set("afterEventId", String(cursor.afterEventId));
    query.set("stateRevision", String(cursor.stateRevision));
  }
  return roomPath(roomId) + "?" + query;
}

function canMergeIncremental(previous: RoomDetail, snapshot: RoomDetail, requested?: RoomSyncCursor): boolean {
  const sync = snapshot.sync;
  if (!sync || sync.mode !== "incremental" || snapshot.id !== previous.id) return false;
  if (requested?.afterEventId !== sync.afterEventId) return false;
  if (previous.stateRevision === undefined || snapshot.stateRevision === undefined ||
      !Number.isSafeInteger(previous.stateRevision) || !Number.isSafeInteger(snapshot.stateRevision) ||
      snapshot.stateRevision < previous.stateRevision || snapshot.streamSeq < previous.streamSeq) return false;
  if (!Number.isSafeInteger(sync.throughEventId) || sync.throughEventId < (sync.afterEventId ?? 0)) return false;
  const tail = previous.events.at(-1);
  if (sync.afterEventId !== (tail?.id ?? 0)) return false;
  let sequence = tail?.seq ?? 0;
  if (tail && !Number.isSafeInteger(sequence)) return false;
  for (const event of snapshot.events) {
    if (event.roomId !== snapshot.id || !Number.isSafeInteger(event.id) || event.id <= (sync.afterEventId ?? 0)) return false;
    if (!Number.isSafeInteger(event.seq) || event.seq !== sequence + 1) return false;
    sequence = event.seq;
  }
  return (snapshot.events.at(-1)?.id ?? sync.afterEventId) === sync.throughEventId;
}

// 仅保留旧窗口里已知的答复和撤销，缺口两侧都没有结果的记录才需要补查。
function historyOutcomes(history: RoomHistoryPage, tail: RoomEvent[]) {
  const cards = new Map<string, number>();
  const updates = new Set<number>();
  for (const event of history.events) {
    if (event.kind === "decision_requested") cards.set((event.payload as DecisionCard).id, event.id);
    if (event.kind === "memory.updated") updates.add(event.id);
  }
  const pending: number[] = [];
  if (!cards.size && !updates.size) return { history, pending };
  const answers = new Map(history.historyContext?.answers?.map(answer => [answer.cardId, answer]));
  const undone = new Set(history.historyContext?.undone);
  for (const events of [history.events, tail]) for (const event of events) {
    if (event.kind === "human_message") {
      const answer = event.payload as DecisionInput | undefined;
      if (answer?.cardId && cards.has(answer.cardId)) answers.set(answer.cardId, answer);
    }
    if (event.kind === "memory.undone") {
      const { eventId } = event.payload as MemoryUndonePayload;
      if (updates.has(eventId)) undone.add(eventId);
    }
  }
  for (const [cardId, id] of cards) if (!answers.has(cardId)) pending.push(id);
  for (const id of updates) if (!undone.has(id)) pending.push(id);
  const historyContext = { answers: [...answers.values()], undone: [...undone] };
  return { history: { ...history, historyContext }, pending };
}

// 历史窗口与实时尾部独立，只有两个区间在房间内相连时才合并。
function withHistory(room: RoomDetail, history: RoomHistoryPage): RoomDetail {
  const first = room.events[0];
  const end = history.events.at(-1)!.seq;
  // 断线时按 ID 查询可能比本地尾页更新，不能用尚未对齐的尾页覆盖目标。
  if (!first || end > room.events.at(-1)!.seq) return { ...room, history };
  // 重连后原先的末页可能与当前尾部隔了整页，保留向后翻页和回到底部的入口。
  if (end + 1 < first.seq) return { ...room, history: history.hasNewerEvents ? history : { ...history, hasNewerEvents: true } };
  const earlier = history.events.filter(event => event.id < first.id);
  return { ...room, history: undefined, historyContext: mergeContext(history.historyContext, room.historyContext),
    events: [...earlier, ...room.events], hasMoreEvents: earlier.length ? history.hasMoreEvents : room.hasMoreEvents };
}

function rememberRoom(cache: Map<string, RoomDetail>, room: RoomDetail) {
  if (room.openingHistory) return;
  cache.delete(room.id);
  const { history, ...tail } = room;
  cache.set(room.id, tail.events.length > cachedEvents
    ? { ...tail, events: tail.events.slice(-cachedEvents), hasMoreEvents: true, historyContext: undefined }
    : tail);
  if (cache.size > cachedRooms) cache.delete(cache.keys().next().value!);
}

export function retainHistory(previous: RoomDetail | undefined, snapshot: RoomDetail): RoomDetail {
  const first = snapshot.events[0]?.id;
  if (!previous || first === undefined) return snapshot;
  const overlap = previous.events.findIndex((event) => event.id === first);
  const next = overlap > 0
    ? { ...snapshot, events: [...previous.events.slice(0, overlap), ...snapshot.events],
      hasMoreEvents: previous.hasMoreEvents, historyContext: previous.historyContext }
    : snapshot;
  if (previous.history) return withHistory(next, overlap < 0 && previous.events.length
    ? historyOutcomes(previous.history, previous.events).history : previous.history);
  const anchor = timelinePosition(snapshot.id);
  if (overlap < 0 && anchor && previous.events.some(event => event.id === anchor.eventId)) {
    return withHistory(next, { events: previous.events, hasMoreEvents: !!previous.hasMoreEvents,
      hasNewerEvents: true, historyContext: previous.historyContext });
  }
  return next;
}

function mergeRoomSnapshot(previous: RoomDetail | undefined, snapshot: RoomDetail, requested?: RoomSyncCursor): RoomDetail {
  if (!previous) return snapshot;
  if (!canMergeIncremental(previous, snapshot, requested)) return retainHistory(previous, snapshot);
  const archivedChanged = (previous.archivedAt ?? null) !== (snapshot.archivedAt ?? null);
  const taskLocationChanged = previous.taskState.mandateEpoch !== snapshot.taskState.mandateEpoch ||
    previous.taskState.taskBranch !== snapshot.taskState.taskBranch ||
    previous.taskState.worktreePath !== snapshot.taskState.worktreePath ||
    previous.taskState.baseCommitSha !== snapshot.taskState.baseCommitSha ||
    previous.taskState.finalCommitSha !== snapshot.taskState.finalCommitSha;
  return {
    ...previous, ...snapshot,
    events: [...previous.events, ...snapshot.events],
    hasMoreEvents: previous.hasMoreEvents,
    history: previous.history,
    historyContext: mergeContext(previous.historyContext, snapshot.historyContext),
    diff: archivedChanged || taskLocationChanged ? undefined : snapshot.diff ?? previous.diff,
  };
}

export function roomUpdate(view: RoomDetail, envelope: WsEnvelope): RoomDetail {
  if (envelope.roomId && envelope.roomId !== view.id) return view;
  if (envelope.type === "workspace.rooms_changed" || envelope.type === "operator.state_changed") return view;
  if (envelope.type === "event.appended" && (envelope.payload as RoomEvent | undefined)?.roomId &&
      (envelope.payload as RoomEvent).roomId !== view.id) return view;
  if (envelope.seq <= view.streamSeq) return view;
  const next = { ...view, streamSeq: envelope.seq };
  switch (envelope.type) {
    case "room.state_changed": {
      const { status, taskState, displayState, mainlineView, stateRevision, archivedAt, hasActiveJob, activeRoleIds, activeTurnIds,
        conversationRoleId, resumeTarget, organizationResumeRoleId } = envelope.payload as RoomStateChanged;
      if (stateRevision !== undefined && view.stateRevision !== undefined && stateRevision < view.stateRevision) return view;
      const clear = taskState.mandateEpoch !== view.taskState.mandateEpoch;
      const changedTeam = taskState.team?.astraRoleId !== view.taskState.team?.astraRoleId ||
        taskState.team?.neonRoleId !== view.taskState.team?.neonRoleId;
      const liveTurns = activeTurnIds ? view.liveTurns.filter(({ turnId }) => activeTurnIds.includes(turnId)) : clear ? [] : view.liveTurns;
      return { ...next, status, taskState, displayState, mainlineView: mainlineView ?? view.mainlineView,
        ...(stateRevision !== undefined && { stateRevision }), updatedAt: Math.max(view.updatedAt, envelope.ts),
        conversationRoleId, resumeTarget, organizationResumeRoleId, ...(clear || changedTeam ? { hasProposal: undefined } : {}),
        ...(hasActiveJob !== undefined && { hasActiveJob }),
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
      const updated = { ...next, events: [...view.events, event],
        ...(event.kind === "work_proposed" || event.kind === "agent_message" ? { hasProposal: undefined } : {}),
        lastActivityId: isRoomActivity(event)
        ? Math.max(view.lastActivityId ?? 0, event.id) : view.lastActivityId,
        agentParticipants, liveTurns: view.liveTurns.filter((turn) => turn.turnId !== turnId) };
      return view.history && view.history.events.at(-1)!.seq === event.seq ? withHistory(updated, view.history) : updated;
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
    case "memory.candidates":
      return { ...next, pendingMemoryCount: (envelope.payload as { count: number }).count };
    case "diff.updated":
      return { ...next, diff: envelope.payload as GitDiff };
    case "diff.invalidated":
      return { ...next, diff: undefined };
    default: return next;
  }
}

export function useRoom(id: string | undefined, watchDiff: boolean, target?: { roomId: string; id: number; opening?: RoomDetail }) {
  const [view, setView] = useState<RoomDetail>();
  const [connection, setConnection] = useState<Connection>("connecting");
  const [syncedId, setSyncedId] = useState<string>();
  const [error, setError] = useState("");
  const [terminalUpdate, setTerminalUpdate] = useState<TerminalUpdate>();
  const cache = useRef(new Map<string, RoomDetail>());
  const forgetActiveRoom = useRef<((roomId: string) => void) | undefined>(undefined);
  const terminalSequence = useRef(0);
  const refreshRef = useRef<((force: boolean) => void) | undefined>(undefined);
  const watchDiffRef = useRef(watchDiff);
  watchDiffRef.current = watchDiff;
  const liveDiffRef = useRef<LiveDiffWatcher | undefined>(undefined);
  const refresh = useCallback(() => refreshRef.current?.(true), []);
  const forgetRoom = useCallback((roomId: string) => {
    cache.current.delete(roomId);
    forgetActiveRoom.current?.(roomId);
  }, []);
  const historyRef = useRef<LoadHistory | undefined>(undefined);
  const loadHistory = useCallback<LoadHistory>((until, signal) => historyRef.current?.(until, signal) ?? Promise.resolve(false), []);
  const switching = id && view?.id !== id;
  const destination = switching ? (target?.roomId === id ? target.id : timelinePosition(id)?.eventId) : undefined;
  const cached = switching ? cache.current.get(id) : undefined;
  // 缓存只有尾页。锚点在缓存外时先读窗口，避免先显示尾部又由时间线重复请求同一锚点。
  const initial = (id && target?.roomId === id ? target.opening : undefined) ??
    (destination === undefined || cached?.events.some(event => event.id === destination) ? cached : undefined);
  const room = view?.id === id ? view : error ? undefined : initial;

  useLayoutEffect(() => {
    setConnection("connecting");
    setSyncedId(undefined);
    setError("");
    setTerminalUpdate(undefined);
    let current = initial;
    setView(current);
    if (!id) return;

    let disposed = false;
    let synced = false;
    let frames: WsEnvelope[] = [];
    // 快照或普通补拉期间只保留最新一条适用的失效帧，避免按旧 epoch 丢弃（含 unavailable）。
    let pendingInvalidation: DiffInvalidatedPayload | undefined;
    let request: AbortController | undefined;
    let historyRequest: AbortController | undefined;
    let contextRequest: AbortController | undefined;
    let retryContext = false;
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
        if (!disposed && current) {
          setView(current);
          setSyncedId(synced ? id : undefined);
        }
      });
    }

    // 单独补查断线期间翻出尾页的结果，不阻塞实时帧或回到最新。
    async function refreshContext(history: RoomHistoryPage, tail: RoomEvent[]) {
      contextRequest?.abort();
      retryContext = false;
      const { pending: ids } = historyOutcomes(history, tail);
      if (!ids.length) return;
      const controller = new AbortController();
      contextRequest = controller;
      try {
        for (let i = 0; i < ids.length; i += 100) {
          const query = new URLSearchParams();
          for (const eventId of ids.slice(i, i + 100)) query.append("eventId", String(eventId));
          const context = await api<RoomHistoryContext>(roomPath(id!) + "/history-context?" + query, { signal: controller.signal });
          if (controller.signal.aborted || !current?.history) return;
          const historyContext = mergeContext(current.history.historyContext, context);
          current = { ...current, history: { ...current.history, historyContext } };
          publish();
        }
      } catch (error) {
        if (!controller.signal.aborted && current?.history) {
          retryContext = true;
          setError("历史状态未同步，" + errorText(error));
        }
      }
    }

    function replaceSnapshot(force = false) {
      if (disposed || (request && !force)) return;
      diffRevision++;
      request?.abort();
      const controller = new AbortController();
      request = controller;
      const cursor = snapshotCursor(current, id!);
      void (async () => {
        let snapshot = await api<RoomDetail>(snapshotPath(id!, cursor), { signal: controller.signal });
        if (disposed || request !== controller) return;
        if (cursor && snapshot.sync?.mode === "incremental" && (!current || !canMergeIncremental(current, snapshot, cursor))) {
          snapshot = await api<RoomDetail>(snapshotPath(id!), { signal: controller.signal });
        }
        if (disposed || request !== controller) return;
        const last = current?.events.at(-1);
        current = frames.reduce(roomUpdate, mergeRoomSnapshot(current, snapshot, cursor));
        frames = [];
        synced = socket?.readyState === WebSocket.OPEN;
        setError("");
        publish();
        flushInvalidation();
        liveDiff.sync(true);
        const first = snapshot.events[0];
        if (current.history && (retryContext || (last && snapshot.sync?.mode !== "incremental" && first && first.seq > last.seq + 1))) {
          void refreshContext(current.history, current.events);
        }
      })().catch((failure: unknown) => {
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
          flushInvalidation();
        } else if (socket?.readyState === WebSocket.OPEN) {
          window.clearTimeout(scheduled);
          scheduled = window.setTimeout(() => {
            scheduled = undefined;
            replaceSnapshot();
          }, 2000);
        }
      }).finally(() => {
        if (request === controller) {
          request = undefined;
          if (!disposed) {
            flushInvalidation();
            liveDiff.sync();
          }
        }
      });
    }

    const loadPage: LoadHistory = async (to, callerSignal) => {
      if (disposed || callerSignal?.aborted || !current) return false;
      historyRequest?.abort();
      if (to === "latest" || (typeof to === "number" && current.events.some(event => event.id === to))) {
        contextRequest?.abort();
        current = { ...current, history: undefined };
        setView(current);
        return true;
      }
      const range = current.history ?? current;
      const around = typeof to === "number";
      const cursor = around ? to : (to === "after" ? range.events.at(-1) : range.events[0])?.id;
      if (cursor === undefined) return false;
      const controller = new AbortController();
      historyRequest = controller;
      const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
      try {
        const key = around ? "aroundId" : to === "after" ? "afterId" : "beforeId";
        const page = await api<RoomHistoryPage>(roomEventsPath(id!, key, cursor), { signal });
        if (disposed || signal.aborted || historyRequest !== controller) return false;
        if (around) {
          contextRequest?.abort();
          current = withHistory(current, page);
        } else {
          if (to === "after" && !current.history) return true;
          const slice = current.history ?? current;
          if ((to === "after" ? slice.events.at(-1) : slice.events[0])?.id !== cursor) return false;
          const historyContext = mergeContext(slice.historyContext, page.historyContext);
          if (current.history) current = withHistory(current, to === "after"
            ? { ...current.history, events: [...slice.events, ...page.events], hasNewerEvents: page.hasNewerEvents, historyContext }
            : { ...current.history, events: [...page.events, ...slice.events], hasMoreEvents: page.hasMoreEvents, historyContext });
          else current = { ...current, events: [...page.events, ...slice.events], hasMoreEvents: page.hasMoreEvents, historyContext };
        }
        setView(current);
        return true;
      } catch (error) {
        if (signal.aborted) return false;
        throw error;
      } finally {
        if (historyRequest === controller) historyRequest = undefined;
      }
    };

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

    const liveDiff = new LiveDiffWatcher({
      isEligible: () => !disposed && synced && watchDiffRef.current && current?.status === "coding" && !!current.taskState.worktreePath,
      canRefresh: () => !disposed && synced && !request && !!current && current.status === "coding" && !!current.taskState.worktreePath,
      currentMandateEpoch: () => current?.taskState.mandateEpoch,
      refresh: (signal) => refreshDiff(signal),
    });
    liveDiff.start();
    liveDiffRef.current = liveDiff;

    function queueInvalidation(payload: DiffInvalidatedPayload) {
      const epoch = current?.taskState.mandateEpoch;
      if (typeof payload.mandateEpoch === "number" && epoch !== undefined && payload.mandateEpoch < epoch) return;
      pendingInvalidation = payload;
    }

    function flushInvalidation() {
      const payload = pendingInvalidation;
      if (!payload || !synced) return;
      const epoch = current?.taskState.mandateEpoch;
      if (typeof payload.mandateEpoch === "number" && epoch !== undefined) {
        if (payload.mandateEpoch < epoch) {
          pendingInvalidation = undefined;
          return;
        }
        if (payload.mandateEpoch > epoch) {
          refreshSoon();
          return;
        }
      }
      pendingInvalidation = undefined;
      liveDiff.invalidated(payload);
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
      liveDiff.attach(client);
      client.onopen = () => {
        if (disposed || socket !== client) return;
        delay = 400;
        setConnection("online");
        window.clearTimeout(scheduled);
        scheduled = undefined;
        frames = [];
        pendingInvalidation = undefined;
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
        if (envelope.roomId !== id) return;
        if (envelope.type === "diff.invalidated") {
          const payload = envelope.payload as DiffInvalidatedPayload;
          if (!synced || request) {
            queueInvalidation(payload);
          } else if (typeof payload.mandateEpoch === "number" && current && payload.mandateEpoch > current.taskState.mandateEpoch) {
            queueInvalidation(payload);
            refreshSoon();
          } else {
            liveDiff.invalidated(payload);
          }
          return;
        }
        if (!envelope.seq) return;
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
          liveDiff.sync();
        }
        if (envelope.type === "event.appended") {
          const kind = (envelope.payload as RoomEvent).kind;
          if (kind === "model_switched" || kind === "role_session_reset" || kind === "commit_created") refreshSoon();
        }
      };
      client.onclose = () => {
        if (disposed || socket !== client) return;
        liveDiff.detach(client);
        socket = undefined;
        synced = false;
        frames = [];
        pendingInvalidation = undefined;
        setTerminalUpdate(undefined);
        setConnection("reconnecting");
        setSyncedId(undefined);
        replaceSnapshot(true);
        retry = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 5000);
      };
    }

    function dispose(save: boolean) {
      if (disposed) return;
      disposed = true;
      if (save && current) rememberRoom(cache.current, current);
      pendingInvalidation = undefined;
      refreshRef.current = undefined;
      liveDiff.dispose();
      liveDiffRef.current = undefined;
      historyRef.current = undefined;
      forgetActiveRoom.current = undefined;
      historyRequest?.abort();
      contextRequest?.abort();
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
    historyRef.current = loadPage;
    forgetActiveRoom.current = (roomId) => {
      if (roomId !== id) return;
      dispose(false);
      setView(undefined);
    };
    const open = () => { connect(); refreshSoon(); };
    if (destination !== undefined && !current) {
      // 首屏只请求锚点附近的记录，尾部快照和实时更新仍由正常的 WS 握手对齐。
      const controller = new AbortController();
      historyRequest = controller;
      void openHistory(id, destination, controller.signal)
        .then(found => {
          if (disposed || controller.signal.aborted) return;
          current = found;
          setView(current);
        }).catch(error => {
          if (!disposed && !controller.signal.aborted) setError(errorText(error));
        }).finally(() => {
          if (historyRequest === controller) historyRequest = undefined;
          if (!disposed) open();
        });
    } else open();
    return () => dispose(true);
  }, [id]);

  useEffect(() => {
    liveDiffRef.current?.sync();
  }, [id, room?.status, room?.taskState.worktreePath, watchDiff]);

  return { room, connection, snapshotReady: !!id && syncedId === id, error, refresh, forgetRoom, loadHistory,
    terminalUpdate: terminalUpdate?.roomId === id ? terminalUpdate : undefined };
}
