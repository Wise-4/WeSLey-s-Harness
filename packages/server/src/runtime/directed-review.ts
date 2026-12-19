import { activeMainlineConstraints, extractProposalOptions, resolveProposalOption, type MainlineProposal, type MainlineReview, type ProposalOption,
  type MessageInput, type ReviewRequestBinding, type ReviewResolutionInput, type WorkAudit,
  type WorkProposedPayload } from "@myharness/shared";
import type { RoomEvent, RoomRecord, Store } from "../storage/store.js";
import { HttpError } from "../errors.js";
import { conflict } from "./room-state.js";

export class StaleDirectedReviewError extends Error {}

export interface DirectedReviewTarget {
  binding: ReviewRequestBinding;
  reviewEvent: RoomEvent;
  proposal: MainlineProposal;
  review: MainlineReview;
  astraRoleId: string;
}

function visibleEvent(store: Store, room: RoomRecord, id: number, message: string): RoomEvent {
  const event = store.roomEvents.getEvent(room.workspaceId, id);
  if (!event || event.roomId !== room.id || store.memory.withdrawnMessage(event) ||
      (event.payload as { externalHistory?: boolean } | undefined)?.externalHistory) conflict(message);
  return event;
}

function visible(store: Store, room: RoomRecord, id: number): boolean {
  const event = store.roomEvents.getEvent(room.workspaceId, id);
  return !!event && event.roomId === room.id && !store.memory.withdrawnMessage(event) &&
    !(event.payload as { externalHistory?: boolean } | undefined)?.externalHistory;
}

function sameBinding(left: ReviewRequestBinding, right: ReviewRequestBinding): boolean {
  return left.reviewEventId === right.reviewEventId && left.reviewRoleId === right.reviewRoleId &&
    left.reviewVerdict === right.reviewVerdict && left.astraRoleId === right.astraRoleId && left.proposalEventId === right.proposalEventId &&
    left.proposalVersion === right.proposalVersion && (left.selectedOptionId ?? "") === (right.selectedOptionId ?? "") &&
    left.taskSourceEventId === right.taskSourceEventId && left.mandateEpoch === right.mandateEpoch &&
    left.mainlineRevision === right.mainlineRevision && left.previousResolutionEventId === right.previousResolutionEventId;
}

export function resolveDirectedReview(store: Store, room: RoomRecord, input: MessageInput,
  existingBinding?: ReviewRequestBinding): DirectedReviewTarget {
  const team = room.taskState.team;
  if (!team) conflict("房间尚未配置团队，无法让 Astra 核实。");
  if (input.recipientRoleId && input.recipientRoleId !== team.astraRoleId) conflict("复核只能交给当前 Astra。");
  if (!input.reviewEventId || !input.proposalRef || input.proposalRef.version === undefined) {
    conflict("复核请求必须绑定意见、方案和版本。");
  }
  const mainline = room.taskState.mainline;
  const proposal = mainline?.proposal;
  if (!mainline || !proposal || !["open", "accepted"].includes(proposal.status)) conflict("当前没有可复核的方案。");
  if (input.proposalRef.eventId !== proposal.eventId || input.proposalRef.version !== proposal.version) {
    conflict("方案已更新，请重新查看当前版本。");
  }
  const reviewEvent = visibleEvent(store, room, input.reviewEventId, "复核意见不存在、已撤回或不属于当前房间。");
  if (reviewEvent.kind !== "work_audit") conflict("指定事件不是方案复核意见。");
  const audit = reviewEvent.payload as WorkAudit | undefined;
  if (audit?.stage !== "proposal_review") conflict("指定事件不是方案复核意见。");
  if (audit.proposalEventId !== proposal.eventId || audit.proposalVersion !== undefined && audit.proposalVersion !== proposal.version) {
    conflict("复核意见不属于当前方案版本。");
  }
  const review = mainline.reviews.find(item => item.eventId === reviewEvent.id);
  if (!review || review.status !== "open" || review.proposalEventId !== proposal.eventId) {
    conflict("该复核意见已处理、已失效或不属于当前方案。");
  }
  const proposalEvent = visibleEvent(store, room, proposal.eventId, "原方案已撤回或不可见。");
  const plan = (proposalEvent.payload ?? {}) as WorkProposedPayload;
  const options: readonly ProposalOption[] | undefined = plan.options ?? extractProposalOptions(proposalEvent.contentText ?? "") ?? proposal.options;
  const requestedOption = input.proposalRef.selectedOptionId?.trim().toUpperCase();
  const chosen = requestedOption ? resolveProposalOption(options, requestedOption).option : undefined;
  if (requestedOption && !chosen) conflict("方案中没有这个选项。");
  if (chosen && proposal.selectedOptionId && proposal.selectedOptionId.toUpperCase() !== chosen.id.toUpperCase()) {
    conflict("所选方案与当前版本不一致。");
  }
  const selectedOptionId = chosen?.id ?? proposal.selectedOptionId;
  const evidenceEventIds = [...new Set([...(audit.evidenceEventIds ?? []), ...review.evidenceEventIds])];
  for (const id of evidenceEventIds) visibleEvent(store, room, id, "原复核依据已撤回或不可见，请重新查看。");
  const taskSourceEventId = room.taskState.taskSourceEventId ?? plan.taskSourceEventId ?? plan.requestEventId ??
    plan.sourceEventIds?.[0] ?? proposal.eventId;
  const prior = review.resolution;
  let newMaterialEventIds: number[] = [];
  if (prior) {
    if (prior.verdict !== "insufficient") conflict("该复核意见已完成核实。");
    newMaterialEventIds = store.roomEvents.newReviewMaterialEventIds(room.id, prior.eventId, proposal.eventId, taskSourceEventId, 32);
    if (!newMaterialEventIds.length) conflict("证据不足后需先补充新材料，再重新核实。");
  }
  const contextIds = new Set<number>();
  const addContext = (id?: number) => { if (id !== undefined && visible(store, room, id)) contextIds.add(id); };
  addContext(reviewEvent.id);
  addContext(proposalEvent.id);
  evidenceEventIds.forEach(addContext);
  addContext(taskSourceEventId);
  addContext(plan.requestEventId);
  for (const id of plan.sourceEventIds ?? []) addContext(id);
  newMaterialEventIds.forEach(addContext);
  addContext(mainline.goal?.sourceEventId);
  for (const constraint of activeMainlineConstraints(mainline)) addContext(constraint.sourceEventId);
  const binding: ReviewRequestBinding = {
    reviewEventId: reviewEvent.id, reviewRoleId: review.roleId, reviewVerdict: review.verdict,
    astraRoleId: team.astraRoleId, proposalEventId: proposal.eventId, proposalVersion: proposal.version,
    ...(selectedOptionId && { selectedOptionId }), taskSourceEventId,
    mandateEpoch: room.taskState.mandateEpoch, mainlineRevision: mainline.revision,
    evidenceEventIds, contextEventIds: [...contextIds].slice(0, 64),
    ...(prior && { previousResolutionEventId: prior.eventId }), differences: review.differences.slice(0, 6),
    ...(review.impact && { impact: review.impact }),
  };
  if (existingBinding && !sameBinding(existingBinding, binding)) {
    conflict("排队期间方案、主线或授权已变化，本次复核未派发。");
  }
  return { binding: existingBinding ?? binding, reviewEvent, proposal, review, astraRoleId: team.astraRoleId };
}

export function validateDirectedReviewBinding(store: Store, room: RoomRecord, binding: ReviewRequestBinding): DirectedReviewTarget {
  try {
    return resolveDirectedReview(store, room, {
      text: "", reviewEventId: binding.reviewEventId,
      proposalRef: { eventId: binding.proposalEventId, version: binding.proposalVersion,
        ...(binding.selectedOptionId && { selectedOptionId: binding.selectedOptionId }) },
    }, binding);
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) throw new StaleDirectedReviewError(error.message);
    throw error;
  }
}

export function validateReviewResolutionEvidence(store: Store, room: RoomRecord, binding: ReviewRequestBinding,
  evidenceEventIds: readonly number[], verdict: ReviewResolutionInput["verdict"], jobEpoch: number,
  deliveredEventIds: ReadonlySet<number>, jobSourceEventId?: number): number[] {
  const ids = [...new Set(evidenceEventIds)];
  const latest = store.roomEvents.roomEventCursor(room.id);
  const context = new Set(binding.contextEventIds);
  const independent: number[] = [];
  for (const id of ids) {
    const event = store.roomEvents.getEvent(room.workspaceId, id);
    if (!deliveredEventIds.has(id) || !context.has(id) || !event || event.roomId !== room.id ||
        id > latest || event.mandateEpoch > jobEpoch ||
        store.memory.withdrawnMessage(event) || (event.payload as { externalHistory?: boolean } | undefined)?.externalHistory) {
      throw new StaleDirectedReviewError("复核证据必须来自本次交付上下文且当前可见、未撤回。");
    }
    const audit = event.kind === "work_audit" ? event.payload as WorkAudit | undefined : undefined;
    if (audit?.stage === "review_resolution" && audit.reviewEventId === binding.reviewEventId) {
      throw new StaleDirectedReviewError("不能用同一条复核的结论作为自身证据。");
    }
    const opinion = audit?.stage === "proposal_review" || audit?.stage === "review_resolution";
    if (id !== binding.reviewEventId && id !== binding.proposalEventId && id !== jobSourceEventId &&
        id !== binding.taskSourceEventId && id !== binding.previousResolutionEventId && !opinion) independent.push(id);
  }
  if (verdict !== "insufficient" && !independent.length) {
    throw new Error("采纳或驳回需要至少一条独立、当前轮可见的证据。");
  }
  return ids;
}

export function directedReviewPrompt(target: DirectedReviewTarget, requestEventId: number): string {
  return [
    "This is a directed read-only review requested by the operator.",
    "Bound review: " + JSON.stringify({ requestEventId, ...target.binding }),
    "Verify only the bound objection against the pinned proposal version and the sources delivered in this turn's context. Use read-only tools only. Do not modify files, dispatch work, begin engineering, publish, or start another review.",
    "Return report.reviewResolution with verdict (adopt | reject | insufficient), evidenceEventIds and optional impact. Put the conclusion and rationale in summary. Adopt or reject requires at least one evidence event delivered in this turn's context, independent of the original objection, the proposal, this request and prior conclusions. Do not cite this conclusion or the original objection as proof. If evidence is missing, use insufficient and state the gap.",
    "Do not use report.proposalReview or report.conditionCheck in this turn.",
  ].join("\n\n");
}
