import assert from "node:assert/strict";
import type { RoomAcceptanceView, RoomEvent } from "../../packages/shared/src/index.js";
import {
  acceptanceSummary, buildReturnSummary, captureReturnWindow, attentionRooms, roomAttention,
} from "../../packages/web/src/app/attention-model.js";
import {
  expireAttentionNotices, noticeKey, noticeLevel, noticeTexts, upsertAttentionNotice, type AttentionNotice,
} from "../../packages/web/src/app/attention-notices.js";
import { mergeRoomActivity, type ObservedActivity } from "../../packages/web/src/app/app-model.js";
import type { RoomDetail, RoomSummary } from "../../packages/web/src/shared/types.js";

const roomId = "room-focus";
const workspaceId = "workspace-focus";

function event(id: number, seq: number, kind: RoomEvent["kind"], extra: Partial<RoomEvent> = {}): RoomEvent {
  return {
    id, roomId, workspaceId, seq, kind, actorType: "system", actorId: "astra", mandateEpoch: 0, createdAt: 1_000 + seq, ...extra,
  };
}

function detail(overrides: Partial<RoomDetail> = {}): RoomDetail {
  return {
    id: roomId, workspaceId, title: "验收房间", status: "idle", createdAt: 1, updatedAt: 100,
    taskState: { roomId, mandateEpoch: 0, inboxGroup: "idle" },
    events: [], sessions: [], streamSeq: 1, liveTurns: [], ...overrides,
  };
}

function summary(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    id: roomId, workspaceId, title: "验收房间", status: "idle", createdAt: 1, updatedAt: 100,
    taskState: { roomId, mandateEpoch: 0, inboxGroup: "idle" }, ...overrides,
  };
}

function observed(overrides: Partial<ObservedActivity> = {}): ObservedActivity {
  return { workspaceId, title: "验收房间", status: "idle", inboxGroup: "idle", updatedAt: 100, received: 1, ...overrides };
}

function acceptance(overrides: Partial<RoomAcceptanceView> = {}): RoomAcceptanceView {
  return {
    revision: 1, structured: true,
    rows: [
      { item: "导出列完整", stage: "local", status: "passed", evidenceEventIds: [41] },
      { item: "人工抽查", stage: "local", status: "passed", evidenceEventIds: [42] },
      { item: "预发布回归", stage: "staging", status: "pending", evidenceEventIds: [] },
    ],
    stages: [
      { stage: "local", total: 2, passed: 2, failed: 0, shelved: 0, pending: 0 },
      { stage: "staging", total: 1, passed: 0, failed: 0, shelved: 0, pending: 1 },
    ],
    summary: { total: 3, passed: 2, failed: 0, shelved: 0, pending: 1, localTotal: 2, localPassed: 2, blocked: false },
    ...overrides,
  };
}

function decisionOrganization(question: string) {
  return {
    phase: "decision" as const, nodes: [], revisionCount: 0, request: "确认范围",
    decision: { kind: "functional" as const, id: "decision-1", question, options: [] },
  };
}

// 1. A complete interval is proven by real cursor membership and contiguous room sequence, never by subtracting event IDs.
const completeEvents = [
  event(10, 1, "agent_message", { actorType: "agent", contentText: "收到，先核对原件。" }),
  event(41, 2, "test_result", { payload: { exitCode: 0 } }),
  event(70, 3, "briefing", { contentText: "本地验收完成", payload: { summary: "本地验收完成" } }),
  event(99, 4, "agent_message", { contentText: "普通回复", payload: { sideDiscussion: true, stopReason: "end_turn" } }),
];
const completeRoom = detail({ events: completeEvents, lastActivityId: 99, sync: { mode: "snapshot", throughEventId: 99 } });
const complete = buildReturnSummary(completeRoom, captureReturnWindow(completeRoom, { [roomId]: 10 }, true));
assert.equal(complete.scope, "complete");
assert.equal(complete.badge, "上次之后");
assert.equal(complete.changes, 3);
assert(complete.items.some((item) => item.label === "验证" && item.eventId === 41));
assert(complete.items.some((item) => item.label === "交付" && item.eventId === 70));

// 2. Foreign room events, sequence gaps, tail mismatches and history gaps cannot claim a complete interval.
const humanCursor = detail({ events: [event(10, 1, "human_message"), ...completeEvents.slice(1)] });
assert.equal(buildReturnSummary(humanCursor, captureReturnWindow(humanCursor, { [roomId]: 10 }, true)).scope, "partial");
const foreignRoom = detail({ events: [event(10, 1, "human_message"), { ...event(41, 2, "briefing"), roomId: "room-other" }] });
const foreign = buildReturnSummary(foreignRoom, captureReturnWindow(foreignRoom, { [roomId]: 10 }, true));
assert.equal(foreign.scope, "partial");
assert.equal(foreign.partial, true);
assert.notEqual(foreign.badge, "上次之后");

const sequenceGapRoom = detail({ events: [event(10, 1, "human_message"), event(41, 3, "briefing")] });
const sequenceGap = buildReturnSummary(sequenceGapRoom, captureReturnWindow(sequenceGapRoom, { [roomId]: 10 }, true));
assert.equal(sequenceGap.scope, "partial");
assert.notEqual(sequenceGap.badge, "上次之后");

const staleTailRoom = detail({ events: completeEvents, lastActivityId: 500, sync: { mode: "snapshot", throughEventId: 99 } });
const staleTail = buildReturnSummary(staleTailRoom, captureReturnWindow(staleTailRoom, { [roomId]: 10 }, true));
assert.equal(staleTail.scope, "partial");
assert.notEqual(staleTail.badge, "上次之后");

const afterAppend = detail({ events: completeEvents, lastActivityId: 99, sync: { mode: "snapshot", throughEventId: 70 } });
assert.equal(captureReturnWindow(afterAppend, { [roomId]: 10 }, true).scope, "complete");
const syncMismatchRoom = detail({ events: completeEvents, lastActivityId: 99, sync: { mode: "snapshot", throughEventId: 500 } });
const syncMismatch = buildReturnSummary(syncMismatchRoom, captureReturnWindow(syncMismatchRoom, { [roomId]: 10 }, true));
assert.equal(syncMismatch.scope, "partial");

const historyGapRoom = detail({
  events: [event(41, 2, "test_result", { payload: { exitCode: 0 } }), event(70, 3, "briefing")],
  history: { events: [event(10, 1, "human_message")], hasMoreEvents: false, hasNewerEvents: true },
});
const historyGap = buildReturnSummary(historyGapRoom, captureReturnWindow(historyGapRoom, { [roomId]: 10 }, true));
assert.equal(historyGap.scope, "partial");
assert.notEqual(historyGap.badge, "上次之后");

// 3. Unready read state never becomes a trusted cursor; an active task only gets current status.
const activeRoom = detail({
  status: "coding",
  mainlineView: { goal: "修复导出", stage: "implement", constraints: [], needsDecision: false, openReviewCount: 0 },
  events: [event(10, 1, "human_message"), event(41, 2, "work_progress")],
});
const unready = buildReturnSummary(activeRoom, captureReturnWindow(activeRoom, { [roomId]: 41 }, false));
assert.equal(unready.scope, "current");
assert.equal(unready.badge, "当前状态");
assert.equal(unready.show, true);
assert.notEqual(unready.badge, "上次之后");

// 4. Empty rooms and intervals with no substantive change do not cover the conversation.
assert.equal(buildReturnSummary(detail(), captureReturnWindow(detail(), {}, true)).show, false);
const quietRoom = detail({ events: [event(10, 1, "agent_message", { payload: { sideDiscussion: true, stopReason: "end_turn" } }), event(41, 2, "context_prepared")] });
assert.equal(buildReturnSummary(quietRoom, captureReturnWindow(quietRoom, { [roomId]: 10 }, true)).show, false);

// 5. Reading a decision does not resolve it; a later ordinary reply cannot replace the pending decision.
const decisionRoom = detail({
  status: "awaiting_approval",
  taskState: { roomId, mandateEpoch: 0, inboxGroup: "decision", organization: decisionOrganization("是否扩大范围？") },
  mainlineView: { goal: "确认范围", stage: "decision", constraints: [], needsDecision: true, openReviewCount: 0 },
  events: [
    event(12, 1, "decision_requested", { contentText: "是否扩大范围？", payload: { kind: "functional", id: "decision-1", question: "是否扩大范围？", options: [] } }),
    event(20, 2, "agent_message", { contentText: "普通回复", payload: { sideDiscussion: true, stopReason: "end_turn" } }),
  ],
});
const readDecision = buildReturnSummary(decisionRoom, captureReturnWindow(decisionRoom, { [roomId]: 20 }, true));
assert.equal(readDecision.show, true);
assert.equal(readDecision.badge, "当前状态");
assert(readDecision.items.some((item) => item.label === "待决定" && item.text.includes("扩大范围")));
assert.equal(roomAttention(decisionRoom).needsAttention, true);

const pendingSummary = summary({
  updatedAt: 100,
  taskState: { roomId, mandateEpoch: 0, inboxGroup: "decision", organization: decisionOrganization("是否扩大范围？") },
  mainlineView: { goal: "确认范围", stage: "decision", constraints: [], needsDecision: true, openReviewCount: 1 },
});
const ordinaryReply = observed({
  notice: "reply", attention: "P0", updatedAt: 101, received: 2, inboxGroup: "idle",
  mainlineView: { goal: "确认范围", stage: "implement", constraints: [], needsDecision: false, openReviewCount: 0 },
});
const mergedReply = mergeRoomActivity(pendingSummary, ordinaryReply);
assert.equal(mergedReply.mainlineView?.needsDecision, true);
assert.equal(mergedReply.mainlineView?.openReviewCount, 1);
assert.equal(mergedReply.taskState.inboxGroup, "decision");

const staleReply = mergeRoomActivity(pendingSummary, { ...ordinaryReply, received: 1 }, 1);
assert.equal(staleReply.mainlineView?.needsDecision, true);

const resolvedState = mergeRoomActivity(pendingSummary, observed({
  notice: undefined, attention: "P2", updatedAt: 102, received: 3, inboxGroup: "idle",
  mainlineView: { goal: "确认范围", stage: "done", constraints: [], needsDecision: false, openReviewCount: 0 },
}));
assert.equal(resolvedState.mainlineView?.needsDecision, false);
assert.equal(resolvedState.taskState.inboxGroup, "idle");
assert.equal(roomAttention(resolvedState).needsAttention, false, "a newer server projection clears a stale cached decision");

const freshProjection = mergeRoomActivity(summary(), observed({
  updatedAt: 101, received: 1, mainlineView: { goal: "新目标", stage: "verify", constraints: [], needsDecision: false, openReviewCount: 0 },
}));
assert.equal(freshProjection.mainlineView?.goal, "新目标");

// 6. Acceptance summarizes local and later environments without turning a local pass into full delivery.
const localOnly = acceptanceSummary(acceptance(), false);
assert(localOnly?.text.includes("本地 2/2"));
assert(localOnly?.text.includes("预发布 待验 1"));
assert.notEqual(localOnly?.tone, "good");
const back = { ...completeRoom, mainlineView: { ...pendingSummary.mainlineView!, needsDecision: false,
  openReviewCount: 0, acceptance: acceptance() } };
const changed = buildReturnSummary(back, captureReturnWindow(back, { [roomId]: 10 }, true));
assert(changed.items.some(row => row.text.includes("本地 2/2") && row.text.includes("预发布 待验 1")));
const oldMerge = summary({taskState:{roomId, mandateEpoch:1, inboxGroup:"idle", finalCommitSha:"a", deliveredTaskSha:"a"}});
const newDelivery = mergeRoomActivity(oldMerge, observed({updatedAt: 101, notice:"delivery", received:2, inboxGroup:"merge"}));
assert.equal(roomAttention(newDelivery).needsAttention, true);
const blockedAcceptance = acceptanceSummary(acceptance({
  summary: { total: 2, passed: 1, failed: 1, shelved: 0, pending: 0, localTotal: 2, localPassed: 1, blocked: true, gap: "本地失败 1 项" },
}), true);
assert(blockedAcceptance?.text.includes("验收未完成"));

// 7. Pending inbox count uses current room state, ignores archived rooms and never relies on read state.
const failureSummary = summary({ id: "failure", status: "needs_check", taskState: { roomId: "failure", mandateEpoch: 0, inboxGroup: "decision" } });
const deliverySummary = summary({
  id: "delivery", taskState: { roomId: "delivery", mandateEpoch: 0, inboxGroup: "merge", finalCommitSha: "abc123" },
});
const idleSummary = summary({ id: "idle", taskState: { roomId: "idle", mandateEpoch: 0, inboxGroup: "idle" } });
const archivedSummary = summary({
  id: "archived", archivedAt: 123,
  taskState: { roomId: "archived", mandateEpoch: 0, inboxGroup: "decision", organization: decisionOrganization("旧决定") },
});
assert.equal(attentionRooms([pendingSummary, failureSummary, deliverySummary, idleSummary, archivedSummary]).size, 3);
assert.equal(roomAttention(archivedSummary).needsAttention, false);
assert.equal(roomAttention(idleSummary).needsAttention, false);

// 8. Notifications: P2 replies stay quiet, P0/P1 are event-deduplicated, ordinary replies cannot cover a decision,
// later real blockers are not swallowed, and resolved/archived reminders expire.
assert.equal(noticeLevel("approval"), "P0");
assert.equal(noticeLevel("failure"), "P0");
assert.equal(noticeLevel("reply_failed"), "P0");
assert.equal(noticeLevel("delivery"), "P1");
assert.equal(noticeLevel("completed"), "P1");
assert.equal(noticeLevel("reply"), undefined);

const approval: AttentionNotice = {
  roomId, workspaceId, title: "验收房间", text: noticeTexts.approval, level: "P0", notice: "approval", eventId: 26, order: 1,
};
assert.equal(noticeKey(roomId, "approval", 26), noticeKey(roomId, "approval", 26));
assert.notEqual(noticeKey(roomId, "approval", 26), noticeKey(roomId, "failure", 27));
assert.notEqual(noticeKey("room-other", "approval", 26), noticeKey(roomId, "approval", 26));

const afterReply = expireAttentionNotices([approval], roomId, {
  notice: "reply", attention: "P0", status: "awaiting_approval", inboxGroup: "decision",
});
assert.deepEqual(afterReply, [approval]);

const deliveryNotice: AttentionNotice = {
  ...approval, notice: "delivery", level: "P1", text: noticeTexts.delivery, eventId: 30, order: 2,
};
assert.equal(upsertAttentionNotice([approval], deliveryNotice)[0]?.notice, "approval");

const laterFailure: AttentionNotice = {
  ...approval, notice: "failure", text: noticeTexts.failure, eventId: 40, order: 3,
};
const replaced = upsertAttentionNotice([approval], laterFailure);
assert.equal(replaced.length, 1);
assert.equal(replaced[0]?.notice, "failure");
assert.notEqual(noticeKey(roomId, "failure", 40), noticeKey(roomId, "approval", 26));

assert.equal(expireAttentionNotices([approval], roomId, { notice: undefined, attention: "P2", status: "idle", inboxGroup: "idle" }).length, 0);
assert.equal(expireAttentionNotices([laterFailure], roomId, { attention: "P2", status: "idle", inboxGroup: "idle",
  displayState: { status: "paused", inboxGroup: "decision", conversationRoleId: "astra" } }).length, 1);
assert.equal(expireAttentionNotices([laterFailure], roomId, { notice: undefined, attention: "P2", status: "paused", inboxGroup: "decision" }).length, 1);
assert.equal(expireAttentionNotices([deliveryNotice], roomId, { notice: undefined, attention: "P2", status: "idle", inboxGroup: "merge" }).length, 1);
assert.equal(expireAttentionNotices([deliveryNotice], roomId, { notice: undefined, attention: "P2", status: "idle", inboxGroup: "idle" }).length, 0);
assert.equal(expireAttentionNotices([approval], roomId, { notice: undefined, attention: "P2", status: "idle", inboxGroup: "idle", archivedAt: 123 }).length, 0);
assert.equal(upsertAttentionNotice([deliveryNotice], approval)[0]?.level, "P0");

console.log("Phase 3 attention: return window, inbox pending, low-distraction notices and stale activity merge passed");
