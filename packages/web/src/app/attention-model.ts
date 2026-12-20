import {
  acceptanceStageLabels, isRoomActivity,
  type RoomAcceptanceView, type RoomEvent, type RoomStatus,
} from "@myharness/shared";
import type { NoticeLevel } from "./attention-notices.js";
import type { RoomDetail, RoomSummary } from "../shared/types.js";

export type AttentionTone = "danger" | "warning" | "good" | "muted";

const expectedPauses = new Set(["Stopped by operator", "Turn stopped by operator", "Turn restored", "Daemon is shutting down"]);
const stageLabels: Record<string, string> = {
  understand: "分析方案", implement: "实现中", verify: "验证中", audit: "独立审查", accept: "验收中", communicate: "整理结论",
  decision: "待决定", done: "已完成", archived: "已归档", astra: "分析方案", review: "复核",
  coding: "编码中", auditing: "终审中", discussing: "讨论中", idle: "空闲", paused: "已暂停",
  awaiting_approval: "等待处理", interrupted_on_restart: "重启中断", stopping: "停止中", needs_check: "待核对",
  merged: "已整合", conflict: "整合冲突", ended: "任务已结束", retargeted: "调整交付目标", withdrawn: "方案已撤回",
  review_stale: "复核未写回",
};

export interface AttentionRoom {
  status: RoomStatus;
  taskState: RoomSummary["taskState"];
  mainlineView?: RoomSummary["mainlineView"];
  displayState?: RoomSummary["displayState"];
  archivedAt?: number | null;
  hasActiveJob?: boolean;
  events?: readonly RoomEvent[];
}

export interface RoomAttentionReason {
  key: "decision" | "failure" | "delivery" | "review";
  level: NoticeLevel;
  label: string;
  text: string;
  tone: AttentionTone;
  eventId?: number;
  action?: "progress";
}

export interface RoomAttention {
  needsAttention: boolean;
  level: "P0" | "P1" | "P2";
  label: string;
  reasons: RoomAttentionReason[];
}

export interface ReturnWindow {
  roomId: string;
  workspaceId: string;
  scope: "complete" | "partial" | "current";
  changes: ReturnSummaryItem[];
}

export interface ReturnSummaryItem {
  key: string;
  label: string;
  text: string;
  eventId?: number;
  tone?: AttentionTone;
  action?: "progress";
}

export interface ReturnSummaryModel {
  show: boolean;
  scope: "complete" | "partial" | "current";
  badge: "上次之后" | "当前状态";
  partial: boolean;
  changes: number;
  items: ReturnSummaryItem[];
}

function safeId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function oneLine(value: string | undefined, limit = 96): string | undefined {
  if (!value) return undefined;
  const line = value.split(/\r?\n/u, 1)[0]!.replace(/^#{1,6}\s+/u, "").replace(/\*\*/gu, "").trim();
  if (!line) return undefined;
  return line.length > limit ? line.slice(0, Math.max(1, limit - 1)).trimEnd() + "…" : line;
}

function lastMatching(events: readonly RoomEvent[] | undefined, predicate: (event: RoomEvent) => boolean): RoomEvent | undefined {
  if (!events) return undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (predicate(event)) return event;
  }
  return undefined;
}

function pauseReason(room: AttentionRoom): string | undefined {
  return room.taskState.pauseReason?.split("\nACP stderr:")[0]?.trim();
}

function decisionEventId(room: AttentionRoom, events?: readonly RoomEvent[]): number | undefined {
  const decision = room.taskState.organization?.decision;
  if (decision) {
    const matching = lastMatching(events, (event) => event.kind === "decision_requested" &&
      (event.payload as { id?: string } | undefined)?.id === decision.id);
    return matching?.id ?? safeId(room.taskState.taskSourceEventId);
  }
  const proposal = room.taskState.mainline?.proposal;
  if (proposal?.status === "open") return safeId(proposal.eventId) ?? lastMatching(events, (event) => event.kind === "decision_requested")?.id;
  const check = room.taskState.mainline?.pendingConditional;
  if (check?.status === "blocked") return safeId(check.requestEventId) ?? lastMatching(events, (event) => event.kind === "decision_requested")?.id;
  return lastMatching(events, (event) => event.kind === "decision_requested")?.id ?? safeId(room.taskState.taskSourceEventId);
}

function failureEventId(room: AttentionRoom, events?: readonly RoomEvent[]): number | undefined {
  const event = lastMatching(events, (item) => item.kind === "quota_exhausted" || item.kind === "paused" ||
    item.kind === "restart_detected" || item.kind === "worktree_missing" || item.kind === "tool_denied");
  return event?.id ?? safeId(room.taskState.taskSourceEventId);
}

function deliveryEventId(room: AttentionRoom, events?: readonly RoomEvent[]): number | undefined {
  const event = lastMatching(events, (item) => item.kind === "briefing") ??
    lastMatching(events, (item) => item.kind === "technical_result" || item.kind === "commit_created");
  return event?.id ?? safeId(room.taskState.taskSourceEventId);
}

function reviewEventId(room: AttentionRoom): number | undefined {
  const viewReview = room.mainlineView?.reviews?.find((review) => safeId(review.eventId));
  if (viewReview) return viewReview.eventId;
  const proposal = room.taskState.mainline?.proposal;
  const reviews = room.taskState.mainline?.reviews ?? [];
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index]!;
    if (review.status === "open" && (!proposal || review.proposalEventId === proposal.eventId)) return safeId(review.eventId);
  }
  return safeId(proposal?.eventId);
}

export function roomAttention(room: AttentionRoom, events?: readonly RoomEvent[]): RoomAttention {
  if (room.archivedAt != null) return { needsAttention: false, level: "P2", label: "", reasons: [] };
  const org = room.taskState.organization;
  const proposal = room.taskState.mainline?.proposal;
  const check = room.taskState.mainline?.pendingConditional;
  const decision = org?.decision;
  const pause = pauseReason(room);
  const pauseExpected = !!pause && expectedPauses.has(pause);
  const stalled = room.status === "paused" || room.status === "needs_check" || room.status === "interrupted_on_restart" ||
    room.status === "awaiting_approval";
  const failedNode = stalled ? org?.nodes?.findLast((node) => node.status === "failed" || node.workerStage === "failed" || node.workerStage === "conflict") : undefined;
  const needsCheck = room.status === "needs_check";
  const interrupted = room.status === "interrupted_on_restart";
  const directPaused = room.status === "idle" && room.displayState?.status === "paused" && room.displayState.inboxGroup === "decision";
  const failure = needsCheck || interrupted || !!failedNode || (room.status === "paused" && !!pause && !pauseExpected) ||
    (room.status === "awaiting_approval" && !org?.decision && !!pause && !pauseExpected) || directPaused;
  const explicitDecision = room.mainlineView?.needsDecision ?? (!!decision || proposal?.status === "open" || check?.status === "blocked");
  const awaitingDecision = room.status === "awaiting_approval";
  const expectedStop = room.status === "paused" && pauseExpected && !explicitDecision;
  const openReviews = room.mainlineView?.openReviewCount ?? room.taskState.mainline?.reviews?.filter((review) => review.status === "open").length ?? 0;
  const reasons: RoomAttentionReason[] = [];

  if ((explicitDecision || (awaitingDecision && !failure)) && !expectedStop) {
    const text = decision?.question ? oneLine(decision.question) ?? "需要你决定"
      : proposal?.status === "open" ? oneLine(proposal.title) ?? "方案待确认"
      : check?.status === "blocked" ? oneLine(check.premises[0]) ?? "前提未满足"
      : room.status === "awaiting_approval" ? "任务等待你处理" : "需要你决定";
    reasons.push({ key: "decision", level: "P0", label: "待决定", text, tone: "warning", action: "progress", eventId: decisionEventId(room, events) });
  }
  if (failure) {
    const text = needsCheck ? oneLine(pause) ?? "需要核对进程与工作树"
      : interrupted ? "服务重启后中断，等待恢复"
      : failedNode ? (failedNode.workerStage === "conflict" ? "子任务存在冲突" : "子任务失败")
      : directPaused ? "直聊回合中断" : oneLine(pause) ?? "任务异常暂停";
    reasons.push({ key: "failure", level: "P0", label: "异常", text, tone: "danger", action: "progress", eventId: failureEventId(room, events) });
  }
  if (openReviews > 0) {
    reasons.push({ key: "review", level: "P1", label: "待复核", text: `${openReviews} 条复核未决`, tone: "muted", action: "progress", eventId: reviewEventId(room) });
  }

  // The workspace WS replaces the inbox group, but an inactive room may still carry the prior commit IDs.
  const merge = room.taskState.inboxGroup === "merge" || room.displayState?.inboxGroup === "merge";
  if (merge) {
    const acceptance = room.mainlineView?.acceptance;
    const blocked = !!acceptance?.summary.blocked;
    const localDone = !!acceptance && acceptance.summary.localTotal > 0 && acceptance.summary.localPassed === acceptance.summary.localTotal;
    const text = blocked ? "验收未完成，暂不可合入" : localDone ? "本地结果待确认合入" : "待确认交付";
    reasons.push({ key: "delivery", level: "P1", label: "待合入", text, tone: blocked ? "warning" : "muted", action: "progress", eventId: deliveryEventId(room, events) });
  }
  if (!reasons.length && (room.taskState.inboxGroup === "decision" || room.displayState?.inboxGroup === "decision") && !expectedStop) {
    reasons.push({ key: "decision", level: "P0", label: "待处理", text: "房间有事项等待你处理", tone: "warning", action: "progress", eventId: decisionEventId(room, events) });
  }
  const level = reasons.some((reason) => reason.level === "P0") ? "P0" : reasons.some((reason) => reason.level === "P1") ? "P1" : "P2";
  return { needsAttention: reasons.length > 0, level, label: reasons[0]?.label ?? "", reasons };
}

export function attentionRooms(rooms: readonly RoomSummary[]) {
  const result = new Map<string, RoomAttention>();
  for (const room of rooms) {
    const state = roomAttention(room);
    if (state.needsAttention) result.set(room.id, state);
  }
  return result;
}

export function isActiveRoom(room: AttentionRoom): boolean {
  return !!room.hasActiveJob || room.status === "discussing" || room.status === "coding" || room.status === "auditing" ||
    room.status === "stopping" || room.displayState?.status === "discussing";
}

export function acceptanceSummary(view: RoomAcceptanceView | undefined, taskDone = false): { text: string; tone: AttentionTone; eventId?: number } | undefined {
  if (!view) return undefined;
  const { rows, stages, summary } = view;
  if (!rows.length) return summary.blocked ? { text: "验收清单为空", tone: "warning" } : undefined;
  const local = stages.find((stage) => stage.stage === "local");
  const laterUnpassed = stages.filter((stage) => stage.stage !== "local")
    .reduce((count, stage) => count + stage.pending + stage.failed + stage.shelved, 0);
  const parts: string[] = [];
  let tone: AttentionTone = "muted";
  if (local) {
    parts.push(`本地 ${local.passed}/${local.total}`);
    if (local.failed) { parts.push(`${local.failed} 项失败`); tone = "danger"; }
    if (local.shelved) { parts.push(`${local.shelved} 项搁置`); if (tone !== "danger") tone = "warning"; }
    if (local.pending) { parts.push(`${local.pending} 项待验`); if (tone === "muted") tone = "warning"; }
    if (!local.failed && !local.shelved && !local.pending && local.passed === local.total && !laterUnpassed) tone = "good";
  } else if (summary.localTotal === 0) {
    parts.push("缺少本地验证项");
    tone = "warning";
  }
  for (const stage of stages) {
    if (stage.stage === "local") continue;
    const label = acceptanceStageLabels[stage.stage];
    const counts = [stage.pending && `待验 ${stage.pending}`, stage.shelved && `搁置 ${stage.shelved}`,
      stage.failed && `失败 ${stage.failed}`].filter(Boolean);
    parts.push(`${label} ${counts.join("，") || stage.passed + "/" + stage.total}`);
  }
  let text = parts.join(" · ");
  if (taskDone && summary.blocked) {
    text = "验收未完成" + (summary.gap ? " · " + summary.gap : "");
    tone = "warning";
  }
  const candidateRow = rows.find((row) => row.status === "failed" && (safeId(row.observationEventId) ?? safeId(row.evidenceEventIds[0])))
    ?? rows.find((row) => row.status !== "passed" && (safeId(row.observationEventId) ?? safeId(row.evidenceEventIds[0])))
    ?? rows.find((row) => safeId(row.observationEventId) ?? safeId(row.evidenceEventIds[0]));
  const eventId = safeId(candidateRow?.observationEventId) ?? safeId(candidateRow?.evidenceEventIds[0]);
  return { text, tone, ...(eventId !== undefined && { eventId }) };
}

function stageLabel(stage: string | undefined): string | undefined {
  return stage ? stageLabels[stage] ?? stage : undefined;
}

function taskSummary(room: AttentionRoom): { text: string; tone: AttentionTone; eventId?: number } | undefined {
  const org = room.taskState.organization;
  const mainline = room.taskState.mainline;
  const hasTask = !!room.taskState.taskSourceEventId || !!org || !!room.mainlineView?.goal || !!mainline?.goal;
  if (!hasTask) return undefined;
  const goal = room.mainlineView?.goal ?? org?.engineering?.result?.summary ?? org?.briefing?.summary ?? org?.assignment?.goal ?? org?.request ?? mainline?.goal?.title;
  const stage = stageLabel(room.mainlineView?.stage ?? room.displayState?.status ?? room.status);
  const text = [goal ? oneLine(goal, 72) : undefined, stage].filter(Boolean).join(" · ");
  if (!text) return undefined;
  const eventId = safeId(room.taskState.taskSourceEventId) ?? safeId(mainline?.goal?.sourceEventId) ?? safeId(mainline?.proposal?.eventId);
  return { text, tone: "muted", ...(eventId !== undefined && { eventId }) };
}

function eventItem(key: string, label: string, text: string, eventId: number, tone: AttentionTone): ReturnSummaryItem {
  return { key, label, text, eventId, tone };
}

function changeFromEvent(event: RoomEvent): ReturnSummaryItem | undefined {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const content = event.contentText;
  switch (event.kind) {
    case "decision_requested": {
      const question = typeof payload.question === "string" ? payload.question : content;
      return eventItem("decision", "曾请求决定", oneLine(question) ?? "请求你决定", event.id, "warning");
    }
    case "quota_exhausted":
      return eventItem("failure", "异常", oneLine(content) ?? "模型额度受限", event.id, "danger");
    case "paused": {
      if (payload.sideDiscussion === true) return eventItem("failure", "异常", oneLine(content) ?? "直聊回合异常结束", event.id, "danger");
      const reason = content?.split("\nACP stderr:")[0]?.trim();
      if (reason && expectedPauses.has(reason)) return undefined;
      return eventItem("failure", "暂停", oneLine(reason) ?? "任务已暂停", event.id, "danger");
    }
    case "restart_detected":
      return eventItem("failure", "异常", "服务重启后中断", event.id, "danger");
    case "worktree_missing":
      return eventItem("failure", "异常", oneLine(content) ?? "任务工作树缺失", event.id, "danger");
    case "tool_denied":
      return eventItem("failure", "受限", oneLine(content) ?? "工具调用被拒绝", event.id, "warning");
    case "work_progress":
      if (payload.stage === "conflict") return eventItem("failure", "整合", "子任务存在冲突", event.id, "warning");
      if (payload.stage === "review_stale") return eventItem("review", "复核", "复核未写回", event.id, "warning");
      return undefined;
    case "work_audit": {
      const stage = payload.stage;
      const verdict = payload.verdict;
      if (stage === "proposal_review") {
        const text = verdict === "disagree" ? "方案复核有异议" : verdict === "uncertain" ? "方案复核证据不足" : "方案复核已记录";
        return eventItem("review", "复核", text, event.id, verdict === "agree" ? "muted" : "warning");
      }
      if (stage === "review_resolution") {
        const text = verdict === "adopt" ? "复核已采纳" : verdict === "reject" ? "复核已驳回" : verdict === "insufficient" ? "复核证据不足" : "复核已记录";
        return eventItem("review", "复核", text, event.id, verdict === "adopt" ? "good" : verdict === "reject" ? "warning" : "muted");
      }
      if (stage === "condition_check") {
        const satisfied = payload.satisfied === true;
        return eventItem("decision", "前提", satisfied ? "前提已满足" : "前提未满足", event.id, satisfied ? "good" : "warning");
      }
      const text = verdict === "pass" ? "独立审查通过" : verdict === "revise" ? "独立审查要求修改" : oneLine(content) ?? "审查已记录";
      return eventItem("verification", "审查", text, event.id, verdict === "pass" ? "good" : verdict === "revise" ? "warning" : "muted");
    }
    case "test_result": {
      const exit = typeof payload.exitCode === "number" ? payload.exitCode : typeof payload.code === "number" ? payload.code : undefined;
      const timedOut = payload.timedOut === true;
      const interrupted = typeof payload.signal === "string" && payload.signal.length > 0;
      const text = timedOut ? "验证超时" : interrupted ? "验证被中断" : exit === 0 ? "命令成功"
        : exit !== undefined ? `命令失败（退出码 ${exit}）` : "验证已记录";
      return eventItem("verification", "验证", text, event.id, exit === 0 && !timedOut && !interrupted ? "good" : timedOut || interrupted || exit !== undefined ? "danger" : "muted");
    }
    case "technical_result": {
      const summary = typeof payload.summary === "string" ? payload.summary : content;
      return eventItem("result", "结论", oneLine(summary) ?? "技术结论已记录", event.id, "good");
    }
    case "briefing": {
      const summary = typeof payload.summary === "string" ? payload.summary : content;
      return eventItem("delivery", "交付", oneLine(summary) ?? "任务简报已生成", event.id, "good");
    }
    case "commit_created":
      return eventItem("commit", "提交", "本地提交已生成", event.id, "muted");
    case "agent_message": {
      const failed = payload.emptyFailure !== undefined || (typeof payload.stopReason === "string" && payload.stopReason !== "end_turn");
      if (failed) return eventItem("failure", "回复异常", oneLine(content) ?? "回复异常结束", event.id, "danger");
      if (!content && payload.sideDiscussion !== true) return undefined;
      return eventItem("reply", "回复", oneLine(content) ?? "收到新回复", event.id, "muted");
    }
    default:
      return undefined;
  }
}

function summarizeChanges(events: readonly RoomEvent[], attention: RoomAttention): ReturnSummaryItem[] {
  const drafts = new Map<string, { item: ReturnSummaryItem; index: number }>();
  for (let index = 0; index < events.length; index += 1) {
    const candidate = changeFromEvent(events[index]!);
    if (!candidate) continue;
    const existing = drafts.get(candidate.key);
    if (!existing || index >= existing.index) drafts.set(candidate.key, { item: candidate, index });
  }
  if (!attention.reasons.some((reason) => reason.key === "failure")) {
    const failure = drafts.get("failure");
    if (failure) {
      const recovered = [...drafts.entries()].some(([key, entry]) => key !== "failure" && entry.index > failure.index && entry.item.tone === "good");
      if (recovered) drafts.delete("failure");
    }
  }
  const priority: Record<string, number> = { failure: 0, decision: 1, review: 2, verification: 3, result: 4, delivery: 5, commit: 6, reply: 7 };
  return [...drafts.values()]
    .sort((left, right) => (priority[left.item.key] ?? 99) - (priority[right.item.key] ?? 99) || right.index - left.index)
    .slice(0, 3)
    .map((entry) => entry.item);
}

function verificationSummary(room: RoomDetail, events: readonly RoomEvent[]): { text: string; tone: AttentionTone; eventId?: number } | undefined {
  const taskDone = room.mainlineView?.stage === "done" || room.taskState.organization?.phase === "done";
  const acceptance = acceptanceSummary(room.mainlineView?.acceptance, taskDone);
  if (acceptance) return acceptance;
  const taskId = room.taskState.taskSourceEventId;
  const event = lastMatching(events, (item) => (item.kind === "test_result" || item.kind === "work_audit") &&
    (taskId === undefined || (item.payload as { taskSourceEventId?: number } | undefined)?.taskSourceEventId === taskId));
  if (!event) return undefined;
  const item = changeFromEvent(event);
  if (!item || item.key !== "verification") return undefined;
  return { text: item.text, tone: item.tone ?? "muted", ...(item.eventId !== undefined && { eventId: item.eventId }) };
}

function deliverySummary(room: RoomDetail, events: readonly RoomEvent[]): { text: string; tone: AttentionTone; eventId?: number } | undefined {
  const finalCommit = room.taskState.finalCommitSha;
  const delivered = !!finalCommit && room.taskState.deliveredTaskSha === finalCommit;
  if (delivered) return { text: "已合入目标分支", tone: "good" };
  const merge = room.taskState.inboxGroup === "merge" || room.displayState?.inboxGroup === "merge";
  if (!merge) return undefined;
  const acceptance = room.mainlineView?.acceptance;
  const blocked = !!acceptance?.summary.blocked;
  const localDone = !!acceptance && acceptance.summary.localTotal > 0 && acceptance.summary.localPassed === acceptance.summary.localTotal;
  const text = blocked ? "验收未完成，暂不可合入" : localDone ? "本地结果待确认合入" : "待确认交付";
  const event = lastMatching(events, (item) => item.kind === "briefing" || item.kind === "technical_result");
  return { text, tone: blocked ? "warning" : "muted", ...(event && { eventId: event.id }) };
}

// Freeze the observed interval once per entry. A WS append may follow the last HTTP snapshot.
export function captureReturnWindow(room: RoomDetail, readActivity: Record<string, number>, ready: boolean): ReturnWindow {
  const entry = { roomId: room.id, workspaceId: room.workspaceId };
  const cursor = ready && readActivity[room.id];
  if (!cursor) return { ...entry, scope: "current", changes: [] };
  const partial: ReturnWindow = { ...entry, scope: "partial", changes: [] };
  const { events, sync } = room;
  const start = events.findIndex(e => e.id === cursor && isRoomActivity(e));
  const tail = events.at(-1);
  if (start < 0 || !tail || room.openingHistory || room.history?.hasNewerEvents ||
      (room.lastActivityId ?? 0) > tail.id || (sync && (sync.throughEventId > tail.id ||
        (sync.afterEventId ?? 0) > sync.throughEventId))) return partial;
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!;
    const previous = events[index - 1];
    if (event.roomId !== room.id || event.workspaceId !== room.workspaceId ||
        !safeId(event.id) || !safeId(event.seq) ||
        (previous && (event.id <= previous.id || event.seq !== previous.seq + 1))) return partial;
  }
  return { ...entry, scope: "complete", changes: summarizeChanges(events.slice(start + 1), roomAttention(room)) };
}

export function buildReturnSummary(room: RoomDetail, window: ReturnWindow): ReturnSummaryModel {
  const matches = room.id === window.roomId && room.workspaceId === window.workspaceId;
  const scope = matches ? window.scope : "partial";
  const events = room.events;
  const attention = roomAttention(room, events);
  const changes = matches ? window.changes : [];
  const task = taskSummary(room);
  const verification = verificationSummary(room, events);
  const delivery = deliverySummary(room, events);
  const items: ReturnSummaryItem[] = [];
  const seen = new Set<string>();
  const push = (candidate: ReturnSummaryItem | undefined) => {
    if (!candidate || items.length >= 4 || seen.has(candidate.key)) return;
    seen.add(candidate.key);
    items.push(candidate);
  };
  const changed = scope === "complete" && changes.length > 0;
  const attentionBudget = changed ? 1 : 2;
  for (const reason of attention.reasons) {
    if (items.length >= attentionBudget) break;
    push({ key: reason.key, label: reason.label, text: reason.text, tone: reason.tone,
      ...(reason.eventId !== undefined && { eventId: reason.eventId }), ...(reason.action && { action: reason.action }) });
  }
  if (changed && verification && room.mainlineView?.acceptance) {
    push({ key: "verification", label: "验收", ...verification });
  }
  for (const change of changes) {
    if (items.length >= 3) break;
    push(change);
  }
  if (changed) {
    if (verification && items.length < 4) push({ key: "verification", label: "验证", ...verification });
    if (task && items.length < 4) push({ key: "task", label: "任务", ...task });
  } else {
    if (task) push({ key: "task", label: "任务", ...task });
    if (verification) push({ key: "verification", label: "验证", ...verification });
    if (delivery) push({ key: "delivery", label: "交付", ...delivery });
  }
  const active = isActiveRoom(room);
  const hasTask = !!room.taskState.taskSourceEventId || !!room.taskState.organization || !!room.mainlineView?.goal || !!room.taskState.mainline?.goal;
  const empty = events.length === 0 && !hasTask && attention.reasons.length === 0;
  let show = false;
  if (!empty) {
    if (room.archivedAt != null) show = scope === "complete" && changes.length > 0;
    else if (attention.reasons.length > 0) show = true;
    else if (scope === "complete" && changes.length > 0) show = true;
    else if (scope === "partial" && (hasTask || active)) show = true;
    else if (scope === "current" && active) show = true;
  }
  return {
    show,
    scope,
    badge: scope === "complete" && changes.length > 0 ? "上次之后" : "当前状态",
    partial: scope === "partial",
    changes: changes.length,
    items: show ? items : [],
  };
}
