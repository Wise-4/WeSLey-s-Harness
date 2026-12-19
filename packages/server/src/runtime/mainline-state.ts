import { activeMainlineConstraints, extractProposalOptions, type OrganizationState, type MainlineConstraint,
  type MainlineProposal, type MainlineReview, type MainlineReviewResolution, type ProposalReviewInput,
  type ReviewResolutionInput, type RoomMainline, type WorkAudit, type WorkProposedPayload } from "@myharness/shared";
import type { RoomEvent, RoomRecord, Store } from "../storage/store.js";

export function normalizeMainline(mainline?: RoomMainline): RoomMainline {
  return mainline ?? { revision: 0, constraints: [], reviews: [], updatedAt: 0 };
}

export function nextMainline(mainline: RoomMainline | undefined, patch: Partial<RoomMainline>, eventId: number, now = Date.now()): RoomMainline {
  const current = normalizeMainline(mainline);
  return { ...current, ...patch, revision: current.revision + 1, updatedAt: now, updatedEventId: eventId };
}

function shortTitle(text: string) {
  return text.trim().split(/\r?\n/u, 1)[0]!.replace(/\s+/gu, " ").slice(0, 120);
}

export function addMainlineConstraints(mainline: RoomMainline | undefined, values: readonly string[], sourceEventId: number,
  kind: MainlineConstraint["kind"] = "constraint", now = Date.now()) {
  const active = new Map(activeMainlineConstraints(mainline).map(item => [item.text, item]));
  for (const [index, value] of values.entries()) {
    const instruction = value.trim();
    // 明确点名旧限制时才替换，其他要求（例如不推送）继续有效。
    const change = /^(?:@[^，,\s]+[，,\s]+)?(?:把|将)?[“「]?(.+?)[”」]?\s*(?:改成|改为|替换为)\s*(.+)$/u.exec(instruction);
    const replaced = change && active.get(change[1]!.trim());
    const text = replaced ? change![2]!.trim() : instruction;
    if (replaced) active.delete(replaced.text);
    if (!text || active.has(text)) continue;
    active.set(text, { id: `${sourceEventId}:${index}`, text, sourceEventId, kind, status: "active", createdAt: now,
      ...(replaced && { replaces: replaced.sourceEventId }) });
  }
  return [...active.values()];
}

export function reviseMainline(mainline: RoomMainline | undefined, text: string, eventId: number) {
  const goal = /^(?:@[^，,\s]+[，,\s]+)?(?:把|将)?(?:当前)?目标(?:改为|改成|换成|调整为)\s*(.+)/u.exec(text.trim())?.[1];
  const pending = mainline?.pendingConditional;
  return nextMainline(mainline, {
    constraints: goal ? activeMainlineConstraints(mainline) : addMainlineConstraints(mainline, [text], eventId, "decision"),
    ...(goal && { goal: { title: shortTitle(goal), sourceEventId: eventId, createdAt: Date.now() } }),
    pendingConditional: pending && { ...pending, status: "superseded" },
  }, eventId);
}

export function recordMainlineProposal(mainline: RoomMainline | undefined, event: RoomEvent, payload: WorkProposedPayload, now = Date.now()) {
  const current = normalizeMainline(mainline);
  const previous = current.proposal;
  if (payload.status === "superseded" || payload.status === "withdrawn" ||
      previous && payload.basedOnEventId !== undefined && payload.basedOnEventId !== previous.eventId) {
    return { mainline: current, applied: false };
  }
  // 完整选项和分工保留在事件原件。模型的推荐不代表操作者已选。
  const options = payload.options ?? extractProposalOptions(event.contentText ?? "");
  const header = shortTitle(payload.summary ?? event.contentText ?? "");
  const title = payload.goal ? shortTitle(payload.goal) : options?.some(o => header.includes(o.label)) ? "待选方案" : header;
  const proposal: MainlineProposal = {
    eventId: event.id, version: (previous?.version ?? 0) + 1, title, status: "open", createdAt: now,
    options: options?.map(({ id, label }) => ({ id, label: label.slice(0, 160) })),
    unresolved: payload.unresolved?.slice(0, 6).map(item => item.slice(0, 200)),
  };
  return { applied: true, mainline: nextMainline(current, {
    proposal, reviews: [], pendingConditional: undefined, authorization: undefined,
    goal: current.goal && previous?.status !== "withdrawn" ? current.goal : { title, sourceEventId: payload.requestEventId ?? payload.sourceEventIds?.[0] ?? event.id, createdAt: now },
  }, event.id, now) };
}

function reviewStatus(mainline: RoomMainline | undefined, input: ProposalReviewInput): MainlineReview["status"] {
  const proposal = mainline?.proposal;
  if (!proposal || proposal.eventId !== input.proposalEventId || !["open", "accepted"].includes(proposal.status)) return "superseded";
  return input.verdict === "agree" && !input.differences?.length ? "adopted" : "open";
}

export function reviewSnapshot(mainline: RoomMainline | undefined, event: RoomEvent, input: ProposalReviewInput, roleId: string): MainlineReview {
  const proposal = mainline?.proposal?.eventId === input.proposalEventId ? mainline.proposal : undefined;
  return {
    eventId: event.id, proposalEventId: input.proposalEventId, proposalVersion: input.proposalVersion ?? proposal?.version,
    roleId, verdict: input.verdict,
    status: reviewStatus(mainline, input), createdAt: event.createdAt,
    differences: (input.differences ?? []).slice(0, 2).map(item => item.slice(0, 200)),
    impact: input.impact?.slice(0, 200), evidenceEventIds: input.evidenceEventIds?.slice(0, 8) ?? [],
  };
}

export function recordMainlineReview(mainline: RoomMainline | undefined, event: RoomEvent, input: ProposalReviewInput, roleId: string) {
  const current = normalizeMainline(mainline);
  const review = reviewSnapshot(current, event, input, roleId);
  if (review.status !== "open") return { mainline: current, review };
  return { mainline: nextMainline(current, { reviews: [...current.reviews, review] }, event.id, event.createdAt), review };
}

export function recordMainlineReviewResolution(mainline: RoomMainline | undefined, event: RoomEvent,
  input: Extract<WorkAudit, { stage: "review_resolution" }>) {
  const current = normalizeMainline(mainline);
  const proposal = current.proposal;
  if (!proposal || proposal.eventId !== input.proposalEventId || proposal.version !== input.proposalVersion ||
      !["open", "accepted"].includes(proposal.status)) return { applied: false as const, mainline: current };
  const index = current.reviews.findIndex(review => review.eventId === input.reviewEventId &&
    review.proposalEventId === proposal.eventId && review.status === "open");
  if (index < 0) return { applied: false as const, mainline: current };
  const original = current.reviews[index]!;
  if (!original.resolution && input.previousResolutionEventId !== undefined) return { applied: false as const, mainline: current };
  if (original.resolution && (original.resolution.verdict !== "insufficient" ||
      input.previousResolutionEventId !== original.resolution.eventId)) return { applied: false as const, mainline: current };
  const status: MainlineReview["status"] = input.verdict === "adopt" ? "adopted" : input.verdict === "reject" ? "rejected" : "open";
  const resolution: MainlineReviewResolution = {
    eventId: event.id, verdict: input.verdict as ReviewResolutionInput["verdict"],
    summary: event.contentText ?? "", evidenceEventIds: [...new Set(input.evidenceEventIds)].slice(0, 50),
    ...(input.impact && { impact: input.impact }), roleId: input.roleId, createdAt: event.createdAt,
  };
  const review: MainlineReview = { ...original, status, resolution };
  const reviews = current.reviews.map((item, currentIndex) => currentIndex === index ? review : item);
  return { applied: true as const, mainline: nextMainline(current, { reviews }, event.id, event.createdAt), review };
}

export function markMainlineProposal(mainline: RoomMainline | undefined, eventId: number,
  status: MainlineProposal["status"], sourceEventId: number, now = Date.now()) {
  const current = normalizeMainline(mainline);
  if (current.proposal?.eventId !== eventId) return current;
  return nextMainline(current, { proposal: { ...current.proposal, status }, reviews: [] }, sourceEventId, now);
}

export function recordMainlineAuthorization(mainline: RoomMainline | undefined, task: OrganizationState, id: number, now = Date.now()) {
  const current = normalizeMainline(mainline);
  const { conversationPlanEventId: proposalEventId, selectedOptionId, operatorConstraints = [] } = task;
  const pending = current.pendingConditional;
  return nextMainline(current, {
    goal: current.goal ?? { title: shortTitle(task.request), sourceEventId: id, createdAt: now },
    proposal: current.proposal && current.proposal.eventId === proposalEventId
      ? { ...current.proposal, status: "accepted", selectedOptionId } : current.proposal,
    constraints: addMainlineConstraints(current, operatorConstraints, id, "decision", now),
    authorization: { requestEventId: id, taskSourceEventId: id, proposalEventId, selectedOptionId, status: "active", createdAt: now },
    pendingConditional: pending && { ...pending, status: pending.requestEventId === id ? "satisfied" : "superseded" },
  }, id, now);
}

export function blockPending(mainline: RoomMainline | undefined, eventId: number) {
  const pending = mainline?.pendingConditional;
  return pending?.status === "pending"
    ? nextMainline(mainline, { pendingConditional: { ...pending, status: "blocked" } }, eventId) : mainline;
}

export function setAuthorizationStatus(mainline: RoomMainline | undefined, status: "completed" | "withdrawn",
  sourceEventId: number, now = Date.now()) {
  const current = normalizeMainline(mainline);
  if (!current.authorization) return current;
  const proposal = current.proposal;
  return nextMainline(current, {
    authorization: { ...current.authorization, status }, reviews: [],
    ...(proposal?.status === "accepted" && { proposal: { ...proposal, status } }),
  }, sourceEventId, now);
}

export function setPendingConditional(mainline: RoomMainline | undefined, value: NonNullable<RoomMainline["pendingConditional"]>) {
  return nextMainline(mainline, { pendingConditional: value }, value.requestEventId, value.createdAt);
}

export function proposalEligible(store: Store, room: RoomRecord, event: RoomEvent | undefined, allowLegacyAgent = false): event is RoomEvent {
  if (!event || event.roomId !== room.id || event.kind !== "work_proposed" && !(allowLegacyAgent && event.kind === "agent_message")) return false;
  if (event.id <= (room.taskState.proposalsClearedThrough ?? 0)) return false;
  const payload = event.payload as WorkProposedPayload | undefined;
  if (payload?.externalHistory || payload?.status === "superseded" || payload?.status === "withdrawn") return false;
  if (store.memory.withdrawnMessage(event)) return false;
  if (payload?.requestEventId) {
    const request = store.roomEvents.getEvent(room.workspaceId, payload.requestEventId);
    if (request && store.memory.withdrawnMessage(request)) return false;
  }
  return true;
}
