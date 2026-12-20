import type { HandoffSelection, HandoffView, TurnActivity, TurnTiming } from "@myharness/shared";
import { ArrowDown, ArrowRight, ListChecks, MessageSquare, X } from "lucide-react";
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from "react";
import { findRoleMentions, hasExplicitRecipient, normalizeRoleHandle, type DecisionCard, type DecisionInput,
  type MemoryUndonePayload, type OrganizationState, type RoleProfile } from "@myharness/shared";
import { ActivityRail, LiveElapsed } from "../shared/ActivityRail.js";
import { errorText } from "../shared/api.js";
import { AnswerActions, HandoffActions, matchBriefings, type AnswerControls } from "./Answer.js";
import { memorySources } from "../memory/MemorySourceBadges.js";
import { defaultOperatorProfile, type OperatorProfile } from "../shared/preferences.js";
import { RoomNavigator } from "./RoomNavigator.js";
import type { ConfigOption, LiveTurn, MemorySource, MessageDraft, RoomDetail, RoomEvent } from "../shared/types.js";
import { timelineEntryId, timelinePosition, useTimelineWindow, type TimelineEntry } from "./use-timeline-window.js";
import type { ChatDisplay, CollapseAllSignal, Decide, MessageFolds, ProcessPayload, TimelineSharedProps } from "./timeline-types.js";
import "../styles/chat.css";
import { ChatMessage, TimelineEvent, ProcessCapsule, DecisionNotice,
  BackgroundTurns, Handoff, turnLabel, LiveMessage } from "./TimelineMessages.js";

const visibleEvents = new Set<RoomEvent["kind"]>([
  "human_message", "agent_message", "test_result", "commit_created", "technical_result", "work_proposed", "work_audit", "acp_setup_retry", "decision_requested", "briefing",
  "restart_detected", "previous_processes_detached", "quota_exhausted", "paused", "stopped",
  "tool_denied", "attachment_notice", "worktree_missing", "memory.updated", "agent_silent",
]);

// 只记正在查阅的工作原件和行内偏移。对话位置仍由独立的虚拟列表管理。
const recordPositions = new Map<string, { id: number; offset: number }>();

export interface ChatTimelineProps extends TimelineSharedProps {
  onCancelQueued?(id?: string): void;
  toolbar?: ReactNode;
  appearance?: ReactNode;
  recordsOpen?: boolean;
  inspectorOpen?: boolean;
  renderLayout?(slots: { timeline: ReactNode; workTop: ReactNode; workRecords: ReactNode }): ReactNode;
  onRecords?(): void;
  onQuote?: AnswerControls["onQuote"];
  onSend?(draft: MessageDraft): Promise<void>;
  onTaskDiff?(): void;
  onOpenDelivery?(): void;
  onTailRead?(): void;
  onLatest?(): void;
  proposalId?: number;
  room: RoomDetail;
  roles: RoleProfile[];
  display?: ChatDisplay;
  operator?: OperatorProfile;
  focusedSource?: RoomEvent;
  historyTarget?: { roomId: string; id: number };
  onOpenSource: (hit: MemorySource) => void;
  busy: boolean;
  onLoadHistory?(until?: number | "after" | "latest", signal?: AbortSignal): Promise<boolean>;
  onDecide?: Decide;
  collapseAllSignal?: CollapseAllSignal;
}

export function ChatTimeline(props: ChatTimelineProps) {
  return <RoomTimeline key={props.room.id} {...props} />;
}

function RoomTimeline({ room, roles, onCancelQueued, toolbar, appearance, recordsOpen, inspectorOpen, renderLayout, onRecords, proposalId, onShowPlan, onQuote, onSend, onTaskDiff, onOpenDelivery, onTailRead, onLatest, display = "briefing", operator = defaultOperatorProfile, focusedSource, historyTarget,
  onOpenSource, onStopTurn, stoppingTurnIds, busy, onLoadHistory, onDecide, onOpenStage, collapseAllSignal }: ChatTimelineProps) {
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<{ message: string; until?: number | "after" }>();
  const [expandedProcesses, setExpandedProcesses] = useState<ReadonlySet<number>>(() => new Set());
  const historyRequest = useRef<AbortController | undefined>(undefined);
  const autoHistory = useRef<number | undefined>(undefined);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [folds] = useState<MessageFolds>(() => new Map());
  const [previews] = useState(() => new Map<string, HandoffView>());
  const [recordFocus, setRecordFocus] = useState<{ id: number; offset?: number } | undefined>(() => recordPositions.get(room.id));
  const recordsRef = useRef<HTMLDivElement>(null);
  const freshInspect = useRef<number | undefined>(undefined);
  const inspected = recordFocus?.id;
  const slice = room.history ?? room;
  const [restored] = useState(() => timelinePosition(room.id));
  const source = focusedSource?.roomId === room.id ? focusedSource : undefined;
  const stageTarget = historyTarget?.roomId === room.id ? historyTarget : undefined;
  const external = stageTarget ?? source;
  const [localNavigation, setLocalNavigation] = useState<{ id?: number; external: typeof external }>();
  const navigation = (localNavigation?.external === external ? localNavigation : undefined) ?? stageTarget;
  const destinationId = navigation ? navigation.id : source?.id;
  const revealId = destinationId ?? (!navigation && restored?.reveal ? restored.eventId : undefined);
  const target = useMemo(() => revealId === undefined ? undefined :
    slice.events.find(({ id }) => id === revealId) ??
    (!navigation && (historyError?.until === revealId || !room.history && !room.hasMoreEvents) ? source : undefined),
  [slice.events, revealId, navigation, room.history, room.hasMoreEvents, historyError?.until, source]);
  const cancelHistory = useCallback(() => {
    historyRequest.current?.abort();
    historyRequest.current = undefined;
    autoHistory.current = undefined;
    setLoadingHistory(false);
    setHistoryError(undefined);
  }, []);
  const jump = useCallback((id: number) => {
    cancelHistory();
    setLocalNavigation({ id, external });
  }, [cancelHistory, external]);
  const retryHistory = useCallback(() => {
    cancelHistory();
    setHistoryAttempt((value) => value + 1);
  }, [cancelHistory]);
  useLayoutEffect(cancelHistory, [cancelHistory, external]);
  const roleById = useMemo(() => new Map(roles.map((role) => [role.id, role])), [roles]);
  const roleByHandle = useMemo(() => new Map(roles.map((role) => [normalizeRoleHandle(role.handle), role])), [roles]);
  const { organization, team, mandateEpoch, taskSourceEventId, finalCommitSha, taskBranch } = room.taskState;
  const activeCard = organization?.decision;
  const astraRole = team && roleById.get(team.astraRoleId);
  const partnerId = room.conversationRoleId ?? team?.astraRoleId;
  const partner = partnerId && roleById.get(partnerId);
  const [accepted, setAccepted] = useState<DecisionInput>();
  const [submitting, setSubmitting] = useState(false);
  const deciding = useRef(false);
  const choose = useCallback(async (input: DecisionInput) => {
    if (!onDecide || deciding.current) return;
    deciding.current = true;
    setSubmitting(true);
    try {
      await onDecide(input);
      setAccepted(input);
    } catch { /* The room reports the failed request. */ }
    finally {
      deciding.current = false;
      setSubmitting(false);
    }
  }, [onDecide]);

  const { events, undoneMemory, answers, selections, activeCardEvent } = useMemo(() => {
    const list: RoomEvent[] = [];
    const undoneMemory = new Set(slice.historyContext?.undone);
    const answers = new Map(slice.historyContext?.answers?.map(answer => [answer.cardId, answer]));
    const selections = new Map<number, number>();
    let activeCardEvent: RoomEvent | undefined;
    function trackResult(event: RoomEvent) {
      if (event.kind === "memory.undone") undoneMemory.add((event.payload as MemoryUndonePayload).eventId);
      if (event.kind === "human_message") {
        const answer = event.payload as (DecisionInput & { handoff?: HandoffSelection | true }) | undefined;
        if (answer?.handoff && answer.handoff !== true) selections.set(answer.handoff.replyEventId, answer.handoff.sourceEventId);
        if (answer?.cardId && (answer.optionId || answer.text)) answers.set(answer.cardId, answer);
      }
    }
    if (room.history) room.events.forEach(trackResult);
    for (const event of slice.events) {
      trackResult(event);
      if (activeCard && event.kind === "decision_requested" && (event.payload as DecisionCard).id === activeCard.id) {
        activeCardEvent = event;
      } else if (visibleEvents.has(event.kind) || event.id === target?.id ||
          event.kind === "work_progress" && ["ended","withdrawn","retargeted","review_stale"].includes((event.payload as {stage:string}).stage)) list.push(event);
    }
    if (target && target.id !== activeCardEvent?.id && !list.some(({ id }) => id === target.id)) {
      if (activeCard && target.kind === "decision_requested" && (target.payload as DecisionCard).id === activeCard.id) activeCardEvent = target;
      else {
        list.push(target);
        list.sort((left, right) => left.seq - right.seq);
      }
    }
    return { events: list, undoneMemory, answers, selections, activeCardEvent };
  }, [room.events, room.history, slice.events, slice.historyContext, target, activeCard]);

  const { linked, narrated } = useMemo(() => matchBriefings(events), [events]);
  const { entries: recordEntries, omitBriefingIds } = useMemo(() => {
    const omitBriefingIds = new Set<number>();
    if (recordsOpen === false) return { entries: [] as TimelineEntry[], omitBriefingIds };
    if (display !== "briefing") {
      const agentTexts = new Set(events
        .filter((event) => event.kind === "agent_message" && event.contentText?.trim())
        .map(({ mandateEpoch, contentText }) => `${mandateEpoch}:${contentText!.trim()}`));
      const filtered = events.filter((event) => {
        if (event.kind !== "briefing" || event.id === target?.id) return true;
        const brief = event.payload as OrganizationState["briefing"] | undefined;
        const summary = brief?.summary?.trim() ?? "";
        if (!summary || !agentTexts.has(`${event.mandateEpoch}:${summary}`)) return true;
        if (!brief?.verification && !brief?.files?.length) return false;
        omitBriefingIds.add(event.id);
        return true;
      });
      return { entries: filtered as TimelineEntry[], omitBriefingIds };
    }
    const result: TimelineEntry[] = [];
    const directRequests = new Set(events.filter((event) => event.kind === "human_message" &&
      findRoleMentions(event.contentText?.trimStart() ?? "")[0]?.start === 0).map(({ id }) => id));
    const briefs = new Map<number, Set<string>>();
    for (const event of events) {
      if (event.kind !== "briefing") continue;
      const texts = briefs.get(event.mandateEpoch) ?? new Set<string>();
      texts.add((event.payload as OrganizationState["briefing"])?.summary.trim() ?? "");
      briefs.set(event.mandateEpoch, texts);
    }
    let previousProcess: string | undefined;
    for (const event of events) {
      const payload = event.payload as ProcessPayload | undefined;
      const focused = target?.id === event.id || inspected === event.id;
      if (!focused && (event.kind === "work_audit" || (event.payload as {audience?:string} | undefined)?.audience === "progress")) continue;
      if (!focused && event.kind === "technical_result" && narrated.has(event.id)) continue;
      if (target && event.kind === "briefing" && linked.get(event.id)?.id === target.id) continue;
      const isAgent = event.kind === "agent_message";
      const role = roleById.get(event.actorId);
      const astra = event.actorId === team?.astraRoleId || role?.handle === "astra";
      const direct = payload?.sideDiscussion || payload?.handoff || !payload?.instanceId && payload?.requestEventId !== undefined && directRequests.has(payload.requestEventId);
      const agentError = payload?.emptyFailure || payload?.stopReason && payload.stopReason !== "end_turn";
      const brief = isAgent && !direct && !agentError ? briefs.get(event.mandateEpoch) : undefined;
      if (!focused && (event.kind === "human_message" && payload?.cardId ||
        brief?.has((event.contentText ?? "").trim()))) continue;
      const verification = event.kind === "commit_created" ||
        event.kind === "test_result" && !payload?.timedOut && !payload?.signal && !payload?.code;
      const process = verification ? `${event.mandateEpoch}:delivery`
        : isAgent && !direct && !agentError && (payload?.instanceId || brief || astra && payload?.requestEventId !== undefined)
          ? `${event.mandateEpoch}:background`
          : undefined;
      if (process && !focused) {
        const previous = result.at(-1);
        if (previousProcess === process && Array.isArray(previous)) previous.push(event);
        else result.push([event]);
        previousProcess = process;
      } else {
        result.push(event);
        previousProcess = undefined;
      }
    }
    return { entries: result, omitBriefingIds };
  }, [recordsOpen, display, events, roleById, team, target, narrated, linked, inspected]);

  // 对话与工作记录共享事件窗口，原件只在所属面板定位。生成中的增量不重分历史消息。
  const { entries, publicIds, work } = useMemo(() => {
    const entries: RoomEvent[] = [];
    const publicIds = new Set<number>();
    const summaries = new Set<string>();
    const delivered = new Set<number>();
    for (const event of events) if (event.kind === "briefing") {
      const data = event.payload as {summary:string; taskSourceEventId?: number};
      summaries.add(event.mandateEpoch + ":" + data.summary.trim());
      if (data.taskSourceEventId) delivered.add(data.taskSourceEventId);
    }
    const addressed = new Set(events.filter(e => e.kind === "human_message" &&
      hasExplicitRecipient(e.contentText ?? "")).map(e => e.id));
    for (const event of events) {
      const info = event.payload as (ProcessPayload & {audience?: string}) | undefined;
      if (event.kind === "human_message") {
        if (info?.cardId && event.id !== target?.id) continue;
      } else if (event.kind === "agent_message") {
        if (!event.contentText?.trim() || info?.audience === "progress" || info?.instanceId) continue;
        if (!info?.sideDiscussion && !info?.handoff &&
            (info?.nodeId || info?.requestEventId && event.actorId === team?.astraRoleId && !addressed.has(info.requestEventId) ||
             summaries.has(event.mandateEpoch + ":" + event.contentText.trim()))) continue;
      } else if (event.kind === "technical_result") {
        const task = (event.payload as {taskSourceEventId?:number}).taskSourceEventId;
        if ((narrated.has(event.id) || task && delivered.has(task)) && target?.id !== event.id) continue;
      } else if (event.kind === "briefing") {
        if (target && linked.get(event.id)?.id === target.id) continue;
      } else if (event.kind !== "work_progress" || (event.payload as { stage: string }).stage !== "review_stale") continue;
      publicIds.add(event.id);
      entries.push(event);
    }
    const work = recordEntries.filter(entry => {
      if (Array.isArray(entry)) return true;
      if (entry.kind === "human_message" || entry.kind === "work_progress" && publicIds.has(entry.id)) return false;
      if (entry.kind === "agent_message" && entry.id !== target?.id &&
          summaries.has(entry.mandateEpoch + ":" + entry.contentText?.trim()) && !publicIds.has(entry.id)) return false;
      if (entry.kind !== "agent_message" || !publicIds.has(entry.id)) return true;
      const data = entry.payload as (ProcessPayload & {activity?:TurnActivity; timing?:TurnTiming; configOptions?:ConfigOption[]}) | undefined;
      return data?.activity || data?.timing || data?.handoff || data?.configOptions?.length || memorySources(entry).length ||
        data?.stopReason && data.stopReason !== "end_turn";
    });
    return { entries, publicIds, work };
  }, [recordEntries, events, narrated, linked, target, team?.astraRoleId]);
  const workTarget = target && !publicIds.has(target.id) ? target : undefined;
  const [recordLimit, setRecordLimit] = useState(12);
  const inspect = useCallback((id: number) => {
    freshInspect.current = id;
    setRecordFocus({ id });
    onRecords?.();
  }, [onRecords]);
  useLayoutEffect(() => {
    if (!workTarget) return;
    if (workTarget.kind === "decision_requested" && activeCardEvent?.id === workTarget.id) onShowPlan?.();
    else inspect(workTarget.id);
  }, [workTarget?.id, activeCardEvent?.id, inspect, onShowPlan, navigation]);
  useLayoutEffect(() => {
    if (recordsOpen === false || !inspected) return;
    const root = recordsRef.current;
    if (!root) return;
    const current = root.querySelector<HTMLElement>(`[data-work-id="${inspected}"] #event-${inspected}, [data-work-id="${inspected}"] #receipt-${inspected}`)
      ?? root.querySelector<HTMLElement>(`[data-work-id="${inspected}"]`);
    if (!current) return;
    const saved = recordPositions.get(room.id);
    const fresh = freshInspect.current === inspected;
    if (fresh) freshInspect.current = undefined;
    const targetOffset = fresh ? undefined : saved?.id === inspected ? saved.offset : recordFocus?.offset;
    const scroller = current.closest<HTMLElement>(".mh-inspector-scroll");
    if (targetOffset === undefined) current.scrollIntoView({ block: "nearest" });
    if (recordFocus?.offset === undefined && !document.activeElement?.closest('[role="listbox"]')) current.focus({ preventScroll: true });
    if (!scroller) return;
    const offset = () => current.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (targetOffset !== undefined) scroller.scrollTop += offset() - targetOffset;
    function save() {
      recordPositions.delete(room.id);
      recordPositions.set(room.id, { id: inspected!, offset: offset() });
      if (recordPositions.size > 80) recordPositions.delete(recordPositions.keys().next().value!);
    }
    save();
    scroller.addEventListener("scroll", save, { passive: true });
    return () => scroller.removeEventListener("scroll", save);
  }, [room.id, recordsOpen, recordFocus, inspected]);
  // 定位工作原件时，对话窗口停在同一段对话，焦点则留在工作面板。
  const focusMessage = workTarget ? entries.find(event => event.id > workTarget.id) ?? entries.at(-1) : target;
  const timeline = useTimelineWindow(room.id, display, entries, destinationId !== undefined ? focusMessage : undefined,
    navigation ?? workTarget);
  // Restored anchors and explicit evidence jumps may have an unread tail below them.
  const atTail = !timeline.showLatest && !room.history?.hasNewerEvents && destinationId === undefined;
  const scroller = timeline.view;
  useEffect(() => {
    if (!atTail || !onTailRead) return;
    const read = () => {
      const view = scroller.current;
      if (view && view.clientHeight && document.visibilityState === "visible" &&
          view.scrollHeight - view.clientHeight - view.scrollTop < 64) onTailRead();
    };
    const frame = requestAnimationFrame(read);
    document.addEventListener("visibilitychange", read);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", read);
    };
  }, [atTail, scroller, onTailRead]);
  const destination = navigation ? navigation.id : destinationId ?? timeline.restoreEventId;
  const until = onLoadHistory && destination !== undefined && !target && (room.history || room.hasMoreEvents) &&
    !slice.events.some(event => event.id === destination) ? destination : undefined;
  async function readMore(to?: number | "after") {
    if (!onLoadHistory || to === undefined && !slice.hasMoreEvents || historyRequest.current) return;
    const request = new AbortController();
    historyRequest.current = request;
    if (typeof to !== "number") timeline.holdPosition();
    setLoadingHistory(true);
    setHistoryError(undefined);
    try {
      const loaded = await onLoadHistory(to, request.signal);
      if (!loaded && to !== undefined && !request.signal.aborted) {
        setHistoryError({ message: "历史加载已中断，请重试。", until: to });
      }
    } catch (error) {
      if (!request.signal.aborted) setHistoryError({ message: errorText(error), until: to });
    } finally {
      if (historyRequest.current === request) historyRequest.current = undefined;
      if (!request.signal.aborted) setLoadingHistory(false);
    }
  }

  useLayoutEffect(() => () => historyRequest.current?.abort(), []);
  useEffect(() => {
    if (until === undefined) {
      autoHistory.current = undefined;
      return;
    }
    if (loadingHistory || autoHistory.current === until) return;
    const timer = window.setTimeout(() => {
      autoHistory.current = until;
      void readMore(until);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [until, loadingHistory, onLoadHistory, historyAttempt, navigation]);

  function trackScroll({ currentTarget }: UIEvent<HTMLDivElement>) {
    if (!timeline.trackScroll(currentTarget) || historyError || until !== undefined) return;
    if (currentTarget.scrollTop < 72 && slice.hasMoreEvents) void readMore();
    else if (room.history?.hasNewerEvents && currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 72) void readMore("after");
  }

  const disabled = submitting || busy || !!room.hasActiveJob || !onDecide;
  const decisionProps = useCallback((cardId: string) => {
    return {
      active: activeCard?.id === cardId,
      answer: answers.get(cardId) ?? (accepted?.cardId === cardId ? accepted : undefined),
      disabled,
      onDecide: choose,
    };
  }, [activeCard?.id, accepted, answers, disabled, choose]);
  const { start, end } = timeline.range;
  const toggleProcess = useCallback((id: number) => setExpandedProcesses((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  }), []);
  const historyRows = useMemo(() => entries.slice(start, end).map(event => {
    if (event.kind === "work_progress") {
      const notice = event.payload as { reason?: string };
      return <div key={event.id} data-timeline-row={event.id} className="mh-timeline-row">
        <p id={`event-${event.id}`} tabIndex={-1} role="status" className="mh-pending-coverage">
          复核未写回 · {notice.reason ?? event.contentText}
        </p>
      </div>;
    }
    const data = event.payload as { recipientRoleId?: string; authorRoleId?: string } | undefined;
    const result = linked.get(event.id);
    const author = event.kind === "technical_result" || result ? astraRole :
      roleById.get(data?.authorRoleId ?? event.actorId);
    return <div key={event.id} data-timeline-row={event.id} className="mh-timeline-row">
      <ChatMessage event={event} role={author} recipient={data?.recipientRoleId ? roleById.get(data.recipientRoleId) : undefined}
        rolesByHandle={roleByHandle} operator={operator} display={display} focused={event.id === target?.id}
        folds={folds} resultEvent={result} collapseAllSignal={collapseAllSignal} />
    </div>;
  }), [entries, start, end, linked, astraRole, roleById, roleByHandle, operator, display, target?.id, folds, collapseAllSignal]);

  const workRows = useMemo(() => {
    if (recordsOpen === false) return [];
    // 深跳后展示同一时段的相邻工作，避免把过去的决定和最新一轮混排。
    const selected = inspected ? work.findIndex(entry => timelineEntryId(entry) === inspected) : -1;
    const first = Math.max(0, Math.min(work.length - recordLimit, selected === -1 ? work.length : selected - Math.floor(recordLimit / 2)));
    const latest = work.slice(first, first + recordLimit).reverse();
    return latest.map(entry => {
      const id = timelineEntryId(entry);
      const renderEvent = (event: RoomEvent, mode = display) =>
        <TimelineEvent key={event.id} event={event} roles={roleById} rolesByHandle={roleByHandle} display={mode}
          operator={operator} isReply={publicIds.has(event.id)} focused={event.id === target?.id}
          currentBranch={event.kind === "commit_created" && event.contentText === finalCommitSha ? taskBranch : undefined}
          onOpenSource={onOpenSource} undoneMemory={undoneMemory.has(event.id)}
          decision={event.kind === "decision_requested" ? decisionProps((event.payload as DecisionCard).id) : undefined}
          resultEvent={linked.get(event.id)}
          omitBriefingSummary={omitBriefingIds.has(event.id)} folds={folds} collapseAllSignal={collapseAllSignal} />;
      if (Array.isArray(entry)) {
        const agent = entry[0]!.kind === "agent_message" ? entry[0] : undefined;
        const grouped = agent && entry.some(event => event.actorId !== agent.actorId ||
          (event.payload as ProcessPayload)?.instanceId !== (agent.payload as ProcessPayload)?.instanceId);
        const label = grouped ? "并行执行" : agent ? `@${roleById.get(agent.actorId)?.handle ?? agent.actorId}` : "验证与交付";
        const last = entry.at(-1)!;
        const payload = last.payload as ProcessPayload | undefined;
        const currentTask = payload?.requestEventId !== undefined ? payload.requestEventId === taskSourceEventId : last.mandateEpoch === mandateEpoch;
        const nodeId = payload?.nodeId ?? payload?.instanceId;
        const node = currentTask ? organization?.nodes.find(({ id, tier, roleId }) => nodeId
          ? id === nodeId : tier !== "subagent" && roleId === last.actorId) : undefined;
        const stage = node || currentTask && !agent && organization ? onOpenStage : undefined;
        const expanded = expandedProcesses.has(id);
        return <div key={id} data-work-id={id} data-selected={id === inspected || undefined} tabIndex={-1} className="mh-work-row">
          <ProcessCapsule label={`${label} · ${entry.length} 条执行记录`}
            onOpenStage={grouped && currentTask ? onShowPlan : stage} nodeId={node?.id} expanded={expanded} onToggle={() => toggleProcess(id)} />
          {expanded && <div className="mh-process-history">{entry.map((event) => renderEvent(event, "timeline"))}</div>}
        </div>;
      }
      return <div key={id} data-work-id={id} data-selected={id === inspected || undefined} tabIndex={-1} className="mh-work-row">
        {renderEvent(entry)}
        {id === proposalId && onShowPlan && <button type="button" className="mh-review-plan" onClick={onShowPlan}>
          <ListChecks size={15} /> 核对方案 #{entry.seq} 和执行目标 <ArrowRight size={14} />
        </button>}
      </div>;
    });
  }, [work, recordsOpen, recordLimit, inspected, publicIds, roleById, roleByHandle, organization, mandateEpoch, taskSourceEventId, onOpenStage,
    display, operator, target?.id, finalCommitSha, taskBranch, onOpenSource, undoneMemory, decisionProps, omitBriefingIds,
    linked, folds, collapseAllSignal, expandedProcesses, toggleProcess, proposalId, onShowPlan]);
  const historyBusy = loadingHistory || until !== undefined && autoHistory.current !== until;
  const background: LiveTurn[] = [];
  const foreground: LiveTurn[] = [];
  for (const turn of room.liveTurns) {
    const inBackground = !!turn.nodeId;
    (inBackground ? background : foreground).push(turn);
  }
  const controls = useMemo<AnswerControls>(() => ({
    onQuote, onLocate: jump, onRecords: inspect, onTaskDiff, onOpenDelivery, taskSourceEventId, diffCommit: room.taskState.worktreePath ? finalCommitSha : undefined,
    neonId: team?.neonRoleId ?? roleByHandle.get("neon")?.id,
    astraId: team?.astraRoleId ?? roleByHandle.get("astra")?.id,
    archived: room.archivedAt != null,
    panelCommit: inspectorOpen ? organization?.engineering?.result?.commit : undefined,
  }), [onQuote, jump, inspect, onTaskDiff, onOpenDelivery, taskSourceEventId, room.taskState.worktreePath, finalCommitSha,
    team?.neonRoleId, team?.astraRoleId, room.archivedAt, roleByHandle, inspectorOpen, organization?.engineering?.result?.commit]);
  const blocked = room.archivedAt != null || !onSend ? "房间已归档，恢复后可接手。"
    : busy || room.hasActiveJob || room.liveTurns.length || room.queue?.length || room.status !== "idle" ||
      activeCard || room.taskState.processCheck ? "房间空闲后可选择接手。" : undefined;
  const liveHandoff = foreground.find(turn => turn.handoff);
  const recent = room.events.findLast(event => event.kind === "human_message" || event.kind === "agent_message" &&
    !(event.payload as ProcessPayload | undefined)?.instanceId);
  const receipt = recent?.kind === "agent_message" && (recent.payload as ProcessPayload | undefined)?.handoff;
  const current = <div className="mh-work-current">
    {!!room.queue?.length && onCancelQueued && <section className="mh-queued-messages" aria-label="消息队列">
      <div><strong>排队 {room.queue.length}</strong>
        <button type="button" className="button secondary" disabled={busy} onClick={() => onCancelQueued()}>清空队列</button>
      </div>
      <ol>{room.queue.map((item) => <li key={item.id}>
        <span title={item.text}>{item.text || "含附件的消息"}</span>
        <small>{item.roleIds.map((id) => `@${roles.find((role) => role.id === id)?.handle ?? id}`).join("、")}</small>
        <button type="button" className="icon-button" disabled={busy} aria-label={`取消排队消息 ${item.text || "含附件的消息"}`}
          title="取消排队" onClick={() => onCancelQueued(item.id)}><X size={13} aria-hidden="true" /></button>
      </li>)}</ol>
    </section>}
    {activeCard && <DecisionNotice key={activeCard.id} card={activeCard} event={activeCardEvent}
      focused={!!activeCardEvent && activeCardEvent.id === target?.id} {...decisionProps(activeCard.id)} />}
    {background.length > 0 && <BackgroundTurns turns={background} roles={roleById} organization={organization}
      onShowPlan={onShowPlan} onOpenStage={onOpenStage} onStopTurn={onStopTurn} stoppingTurnIds={stoppingTurnIds} />}
    {liveHandoff?.handoff ? <Suspense fallback={null}><Handoff turnId={liveHandoff.turnId} receipt={liveHandoff.handoff} /></Suspense> :
      recordsOpen !== true && recent && receipt && <Suspense fallback={null}><Handoff reply={recent} receipt={receipt} /></Suspense>}
    {foreground.map(turn => <div key={turn.turnId} className="mh-active-work">
      <div className="mh-stage-state" data-active-turn={turn.turnId}><span>{turnLabel(turn)}</span><LiveElapsed startedAt={turn.startedAt} /></div>
      {!turn.phase && <ActivityRail activity={turn} live startedAt={turn.startedAt} expanded={display === "full"} />}
    </div>)}
  </div>;
  const records = recordsOpen === false ? null : <div className="mh-activity-log" aria-label="工作记录" ref={recordsRef}>
    {workRows}
    {work.length > recordLimit ? <button type="button" className="button secondary" onClick={() => setRecordLimit(n => n + 12)}>查看更多记录</button>
      : slice.hasMoreEvents && onLoadHistory ? <button type="button" className="button secondary" disabled={historyBusy} onClick={() => void readMore()}>加载更早记录</button>
      : !workRows.length && <p className="mh-inspector-empty">暂无执行记录。</p>}
  </div>;
  const navigator = <RoomNavigator roomId={room.id} latestEventId={room.events.at(-1)?.id} prefetch={room.hasMoreEvents && !room.history}
    readingEventId={workTarget && timeline.readingEventId === focusMessage?.id ? workTarget.id : timeline.readingEventId}
    onJump={jump} pendingId={navigation && !target ? until : undefined}
    failure={navigation && !target ? historyError?.message : undefined} onRetry={retryHistory} />;
  const timelineNode = <>
    {toolbar && <div className="mh-talk-heading">{toolbar}{navigator}{appearance}</div>}
    <section className="mh-timeline" aria-label="房间消息" data-display={display}>
    <div className="mh-timeline-scroll" ref={timeline.view} onScroll={trackScroll} tabIndex={0}>
      <div className="mh-timeline-content" ref={timeline.content}>
        {slice.hasMoreEvents && onLoadHistory && <div className="mh-history-start">
          <button type="button" className="button secondary" disabled={historyBusy} onClick={() => { void readMore(until); }}>
            {historyBusy ? "正在加载历史…" : "加载更早消息"}
          </button>
          {historyError && historyError.until !== "after" && <p role="alert">{historyError.message}</p>}
        </div>}
        {room.openingHistory && !room.history && <p role="status">正在加载最新消息…</p>}
        {!room.openingHistory && entries.length === 0 && !activeCard && room.liveTurns.length === 0 && <div className="mh-chat-empty">
          <span><MessageSquare size={22} aria-hidden="true" /></span>
          <strong>{room.archivedAt ? "已归档的会话" : partner ? "和 " + partner.displayName + " 开始对话" : "开始对话"}</strong>
          {room.archivedAt ? <p>恢复会话后可以继续发送消息。</p> : <>
            <p>{partner ? "说说这次的目标，或接着上次的工作。" : "输入 @ 点名角色，或在团队配置里选定负责人。"}</p>
            {astraRole && <p>例如「{partnerId !== astraRole.id && "@" + astraRole.handle + " "}继续昨天的报表排查，下一步做什么？」</p>}
            <div className="mh-chat-empty-hints">
              <span><kbd>@</kbd> 点名角色</span>
              <span><kbd>Enter</kbd> 发送</span>
              <span><kbd>Shift</kbd> + <kbd>Enter</kbd> 换行</span>
            </div>
          </>}
        </div>}
        <div className="mh-timeline-history" ref={timeline.history}>
          {timeline.before > 0 && <div style={{ height: timeline.before }} aria-hidden="true" />}
          {historyRows}
          {timeline.after > 0 && <div style={{ height: timeline.after }} aria-hidden="true" />}
        </div>
        {room.history?.hasNewerEvents && onLoadHistory && <div className="mh-history-start">
          <button type="button" className="button secondary" disabled={historyBusy} onClick={() => { void readMore("after"); }}>
            {historyBusy ? "正在加载历史…" : "加载较新消息"}
          </button>
          {historyError?.until === "after" && <p role="alert">{historyError.message}</p>}
        </div>}
        {foreground.map(turn => <LiveMessage key={turn.turnId} turn={turn} role={roleById.get(turn.roleId)}
          rolesByHandle={roleByHandle} stopping={stoppingTurnIds?.has(turn.turnId) ?? false}
          onStop={onStopTurn} collapseAllSignal={collapseAllSignal} />)}
      </div>
    </div>
    {!toolbar && navigator}
    {!atTail && <button type="button" className="button secondary mh-latest-button" aria-label="滚动到底部" title="滚动到底部" onClick={() => {
      cancelHistory();
      setLocalNavigation({ external: onLatest ? undefined : external });
      onLatest?.();
      if (room.history) void onLoadHistory?.("latest");
      timeline.jumpToLatest();
    }}>
      <ArrowDown size={16} aria-hidden="true" />
    </button>}
  </section>
  </>;
  const layout = renderLayout
    ? renderLayout({ timeline: timelineNode, workTop: current, workRecords: records })
    : <>{timelineNode}<aside aria-label="工作面板">{current}{records}</aside></>;
  return <HandoffActions.Provider value={{ roomId: room.id, previews, astraId: astraRole?.id, onOpen: onOpenSource,
    onSend, blocked, selections, holdPosition: timeline.holdPosition }}>
    <AnswerActions.Provider value={controls}>
    {layout}
    </AnswerActions.Provider>
  </HandoffActions.Provider>;
}
