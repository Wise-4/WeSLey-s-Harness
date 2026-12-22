import { randomUUID } from "node:crypto";
import {
  delegationIntent, dialogueText, hasExplicitRecipient, parseWorkIntent, requestsReadOnly, resolveMessageRoutePreview, resolveProposalOption,
  type MessageImage, type MessageInput, type MessageMedia, type ReviewRequestBinding, type RoomConversation, type RoomFileReference,
  type RoomQueueItem, type WorkIntent,
} from "@myharness/shared";
import { HttpError } from "../errors.js";
import type { RoomRecord } from "../storage/store.js";
import { blockPending, markMainlineProposal, setAuthorizationStatus } from "./mainline-state.js";
import {
  maximumQueuedImageBytes, maximumQueueSize, hasUnfinishedTask, messageContextChanged, requireUnarchived,
  replayMessage, writeReceipt, type DispatchOutcome, type MessageResult, type MessageRoute, type QueuedConversation, type QueueDrain,
  type QueuedMessageInput, type RoutedMessage, type TargetPlan,
} from "./room-context.js";
import type { RoomCore } from "./room-core.js";
import { roomFileError } from "./room-files.js";
import { conflict, errorMessage, system } from "./room-state.js";
import type { WorkAuthorization } from "./work-authorization.js";
import { directedReviewPrompt, resolveDirectedReview, type DirectedReviewTarget } from "./directed-review.js";

type PrepareOutcome =
  | { kind: "done"; result: MessageResult; after?: () => Promise<void> }
  | { kind: "media"; opening: RoomRecord }
  | { kind: "target"; plan: TargetPlan };

type QueueStep =
  | { kind: "stop" }
  | { kind: "invalid"; opening: RoomRecord; headId: string; message: string; side: boolean }
  | { kind: "head"; opening: RoomRecord; head: { id: string; input: string }; input: MessageInput; route: MessageRoute;
      queuedConversation?: QueuedConversation; queuedTarget?: { taskSourceEventId?: number };
      queuedReviewBinding?: ReviewRequestBinding; side: boolean; routed: RoutedMessage };

export class MessageDispatcher {
  constructor(
    private readonly core: RoomCore,
    private readonly work: WorkAuthorization,
    private readonly validateFileReference: (roomId: string, reference: RoomFileReference, signal?: AbortSignal) => Promise<void>,
  ) {}

  async sendMessage(roomId: string, input: MessageInput): Promise<MessageResult> {
    const first = await this.core.queue.run(roomId, () => this.prepareMessage(roomId, input));
    if (first.kind === "done") {
      await first.after?.();
      return first.result;
    }
    if (first.kind === "target") {
      const outcome = await this.resolveAndCommitTarget(first.plan);
      if (outcome.kind !== "done") return conflict("消息未能发送，请重试。");
      await outcome.after?.();
      return outcome.result ?? conflict("消息未能发送，请重试。");
    }
    const files = await this.prepareMedia(roomId, input, first.opening);
    let recorded = false;
    try {
      const second = await this.core.queue.run(roomId, () => this.commitPreparedMedia(roomId, input, first.opening, files, () => { recorded = true; }));
      const outcome = second.kind === "target"
        ? await this.resolveAndCommitTarget(second.plan, () => { recorded = true; })
        : second;
      if (outcome.kind !== "done") return conflict("消息未能发送，请重试。");
      await outcome.after?.();
      return outcome.result ?? conflict("消息未能发送，请重试。");
    } finally {
      if (!recorded) await this.core.attachments.discard(roomId, files);
    }
  }

  startQueuedMessages(): void {
    this.core.markQueuesReady();
    for (const roomId of this.core.store.queue.queuedRoomIds()) this.drainQueue(roomId);
  }

  async cancelQueued(roomId: string, id?: string): Promise<{ queue: RoomQueueItem[] }> {
    return this.core.queue.run(roomId, () => {
      this.core.getRoom(roomId);
      const deleted = this.core.store.queue.deleteQueuedMessages(roomId, id);
      if (id !== undefined && !deleted) throw new HttpError(404, "Queued message not found");
      const queue = this.core.publishQueue(roomId);
      this.core.scheduleDrain(roomId);
      return { queue };
    });
  }

  private prepareMessage(roomId: string, input: MessageInput): PrepareOutcome {
    const room = this.core.getRoom(roomId);
    requireUnarchived(room);
    const existing = replayMessage(this.core.store, roomId, input);
    if (existing) return { kind: "done", result: existing };
    if (input.mode === "queue" && !this.core.isClosing() && this.core.steering.has(roomId) && room.status !== "needs_check") {
      const routed = this.messageRoute(room, input);
      return { kind: "done", result: this.enqueue(room, input, routed.route, routed.review) };
    }
    this.core.available(room);
    const routed = this.messageRoute(room, input);
    const needsMedia = !!input.fileReferences?.length || !!input.attachments?.length || !!input.reviewTaskHead;
    if (needsMedia) {
      if (!routed.approval && input.mode !== "steer" && input.mode !== "supplement" && this.shouldQueue(room, routed.route, input)) {
        return { kind: "done", result: this.enqueue(room, input, routed.route, routed.review) };
      }
      return { kind: "media", opening: room };
    }
    const outcome = this.attemptDispatch(room, input, routed, {});
    if (outcome.kind === "target") return { kind: "target", plan: outcome.plan };
    return { kind: "done", result: outcome.result ?? conflict("消息未能发送，请重试。"), after: outcome.after };
  }

  private commitPreparedMedia(roomId: string, input: MessageInput, opening: RoomRecord, files: MessageImage[], onRecord: () => void): DispatchOutcome {
    const current = this.core.getRoom(roomId);
    const existing = replayMessage(this.core.store, roomId, input);
    if (existing) return { kind: "done", result: existing };
    if (messageContextChanged(opening, current)) conflict("Room changed while preparing attachment or file references. Send the message again.");
    const routedCurrent = this.messageRoute(current, input);
    requireUnarchived(current);
    this.core.available(current);
    const media = { ...(files?.length && { attachments: files }), ...(input.fileReferences?.length && { fileReferences: input.fileReferences }) };
    return this.attemptDispatch(current, input, routedCurrent, media, undefined, onRecord);
  }

  private async prepareMedia(roomId: string, input: MessageInput, opening: RoomRecord): Promise<MessageImage[]> {
    const { fileReferences, attachments, reviewTaskHead } = input;
    if (reviewTaskHead) {
      const root = await this.core.delivery.fileRoot(roomId, "task").catch(roomFileError);
      const actual = await this.core.delivery.taskSnapshot(root);
      if (actual?.head !== reviewTaskHead || actual.worktreeTree !== opening.taskState.lastAuditedTreeSha ||
          actual.indexTree !== actual.worktreeTree) conflict("The task branch, worktree or index changed after review");
    }
    if (fileReferences) {
      for (const reference of fileReferences) await this.validateFileReference(roomId, reference);
    }
    return this.core.attachments.save(roomId, attachments ?? []);
  }

  private attemptDispatch(room: RoomRecord, input: MessageInput, routed: RoutedMessage, media: MessageMedia,
    queuedId?: string, onRecord?: () => void, queuedConversation?: QueuedConversation): DispatchOutcome {
    const { route, proposal, intent: workIntent } = routed;
    if (input.reviewEventId !== undefined) {
      if (!routed.review) conflict("复核绑定已失效，请重新查看当前方案。");
      if (queuedId === undefined) {
        if (this.shouldQueue(room, route, input)) return { kind: "done", result: this.enqueue(room, input, route, routed.review) };
      } else if (this.queueBlockedByTurn(room, route, input)) {
        return { kind: "done" };
      }
      return this.dispatchReview(room, input, routed.review, media, queuedId, onRecord);
    }
    const natural = input.mode === undefined && queuedId === undefined && !input.handoff && !input.reviewTaskHead;
    if (natural && workIntent.kind === "stop") return this.handleStopMessage(room, input, media, routed, onRecord);
    const pendingDecision = room.taskState.organization?.phase === "decision" && !!room.taskState.organization.decision;
    if (pendingDecision && input.mode !== "queue") {
      const explicitSideChat = (hasExplicitRecipient(input.text) || input.recipientRoleId !== undefined) &&
        (input.mode === undefined || input.mode === "consult") &&
        (workIntent.kind === "consult" || workIntent.kind === "readonly" || workIntent.kind === "none") &&
        !input.reviewTaskHead && !input.proposal && !input.proposalRef && !input.handoff;
      if (!explicitSideChat) conflict("Respond on the open decision card");
    }
    if (workIntent.kind === "conditional") return this.work.dispatchConditional(room, input, routed, media, onRecord);
    const active = natural && hasUnfinishedTask(room.taskState);
    if (input.mode === "supplement" || active && workIntent.kind === "supplement") {
      const org = room.taskState.organization;
      if (input.test || input.reviewTaskHead || route.roleId !== room.taskState.team?.astraRoleId) throw new HttpError(400, "补充材料不能更改验收命令或执行角色");
      if (!org || org.phase === "done" || org.engineering?.result || org.engineering?.publishing || input.mode === "supplement" && room.taskState.mandateEpoch !== input.expectedEpoch) conflict("The work or epoch no longer accepts material");
      const accepted = this.core.recordMessage(room, input,
        { ...media, mode: "supplement", taskSourceEventId: room.taskState.taskSourceEventId, sourceEventIds: input.sourceEventIds },
        id => this.core.updatedRoom(room, room.status, {
          ...room.taskState,
          organization: { ...org, materialEventIds: [...(org.materialEventIds ?? []), id],
            sourceEventIds: [...new Set([...(org.sourceEventIds ?? []), ...(input.sourceEventIds ?? [])])] },
        }), queuedId, onRecord);
      if (accepted) this.core.publishState(accepted.next);
      return { kind: "done", result: accepted?.event };
    }
    if (input.mode === "steer" || active && workIntent.kind === "revise" && this.core.jobs.has(room.id) &&
        route.roleId === room.taskState.team?.astraRoleId) return this.work.steer(room, input, route, media, onRecord);
    if (queuedId !== undefined) {
      if (this.queueBlockedByTurn(room, route, input)) return { kind: "done" };
    } else if (!routed.approval && this.shouldQueue(room, route, input)) {
      return { kind: "done", result: this.enqueue(room, input, route, routed.review) };
    }
    const role = this.core.role(route.roleId);
    const selected = this.core.projection.conversation(room);
    const before = queuedId === undefined ? selected : queuedConversation?.selected;
    const eligible = role.id === room.taskState.team?.astraRoleId && input.mode !== "work" &&
      !input.test && !input.attachments?.length && !input.fileReferences?.length && !input.sourceEventIds?.length && !input.reviewTaskHead;
    const handoff = input.handoff ?? (eligible ? this.core.handoffs.forMessage(room, dialogueText(input.text, role.handle), before) : undefined);
    if (!handoff && routed.approval) {
      const resume = hasUnfinishedTask(room.taskState);
      const target = proposal?.event.id ?? (resume ? room.taskState.taskSourceEventId : undefined);
      if ((!input.proposal || workIntent.kind === "authorize") && target && this.core.store.tasks.afterProposal(room.id, target)) {
        conflict("接手后不能自动执行较早的本房间任务，请明确核对原方案或恢复目标。");
      }
      if (input.proposal || proposal || resume) {
        return this.work.dispatchDialogue(room, input, media, workIntent, { current: proposal, resume, queuedId, queuedConversation, onRecord });
      }
    }
    if (room.taskState.team && !queuedId && !input.reviewTaskHead && !handoff && this.core.project(room).defaultBranch &&
        (input.mode === undefined || input.mode === "work")) {
      const recipient = input.mode === "work" && !hasExplicitRecipient(input.text) && !input.recipient && !input.recipientRoleId && before
        ? this.core.role(before.roleId) : role;
      const delegation = delegationIntent(input.text, this.core.store.roles.listRoles(), recipient);
      if (delegation && !["readonly", "conditional", "stop", "switch_mainline"].includes(workIntent.kind)) {
        if (hasUnfinishedTask(room.taskState) || this.core.roomJobs(room.id).length || this.core.store.queue.hasQueuedMessage(room.id)) {
          conflict("房间已有未完成的任务。请先恢复或结束它，原任务已保留。");
        }
        const current = delegation.continuePlan ? proposal : undefined;
        if (current && this.core.store.tasks.afterProposal(room.id, current.event.id)) conflict("请先核对接手前的方案。");
        return this.work.dispatchDialogue(room, input, media, workIntent, { current, intent: delegation, queuedId, queuedConversation, onRecord });
      }
    }
    if (input.mode === "work" || input.reviewTaskHead) {
      if (hasUnfinishedTask(room.taskState)) conflict("当前委托尚未结束，可点名咨询、补充材料或恢复任务。");
      return { kind: "done", result: this.work.startDirectWork(room, input, media, workIntent, queuedId, onRecord) };
    }
    const directAccess = handoff || workIntent.readOnly || queuedId !== undefined && queuedConversation?.access !== "edit" ? "readonly" : "edit";
    const previous = before?.roleId === role.id ? before : undefined;
    const selectRecipient = selected?.roleId === role.id || selected?.requestEventId === before?.requestEventId;
    const payload = { ...media, mode: input.mode, handoff, taskSourceEventId: room.taskState.taskSourceEventId,
      ...(handoff && this.core.handoffs.workspaceOnly(room, input.text, before) && { handoffWorkspaceOnly: true }),
      sourceEventIds: input.sourceEventIds, recipientRoleId: role.id, directAccess };
    let focus: RoomConversation | undefined;
    const accepted = this.core.recordMessage(room, input, payload, id => {
      focus = { roleId: role.id, requestEventId: id, anchorEventId: previous?.anchorEventId ?? id };
      const showDiscussion = room.status === "idle" ||
        !hasUnfinishedTask(room.taskState) && ["interrupted_on_restart", "paused"].includes(room.status);
      if (!showDiscussion && !focus) return room;
      return this.core.updatedRoom(room, showDiscussion ? "discussing" : room.status, {
        ...room.taskState, ...(showDiscussion && { pauseReason: undefined }),
        ...(focus && selectRecipient && { conversation: focus }),
      });
    }, queuedId, onRecord);
    if (!accepted) return { kind: "done" };
    const { event, next } = accepted;
    if (focus) this.work.runConversation(next, focus, input.text, previous, directAccess);
    return { kind: "done", result: event };
  }

  private dispatchReview(room: RoomRecord, input: MessageInput, target: DirectedReviewTarget, media: MessageMedia,
    queuedId?: string, onRecord?: () => void): DispatchOutcome {
    const binding = target.binding;
    const sourceEventIds = [...new Set(binding.contextEventIds)];
    let focus: RoomConversation | undefined;
    const accepted = this.core.recordMessage(room, input, {
      ...media, mode: "consult", taskSourceEventId: binding.taskSourceEventId, sourceEventIds,
      recipientRoleId: target.astraRoleId, directAccess: "readonly", reviewEventId: binding.reviewEventId,
      proposalRef: input.proposalRef, reviewBinding: binding, requestId: input.requestId,
    }, id => {
      focus = { roleId: target.astraRoleId, requestEventId: id, anchorEventId: id };
      const showDiscussion = room.status === "idle" ||
        !hasUnfinishedTask(room.taskState) && ["interrupted_on_restart", "paused"].includes(room.status);
      return this.core.updatedRoom(room, showDiscussion ? "discussing" : room.status, {
        ...room.taskState, ...(showDiscussion && { pauseReason: undefined }),
      });
    }, queuedId, onRecord);
    if (!accepted || !focus) return { kind: "done" };
    this.work.runConversation(accepted.next, focus, directedReviewPrompt(target, accepted.event.id), undefined,
      "readonly", true, undefined, binding);
    return { kind: "done", result: accepted.event };
  }

  private handleStopMessage(room: RoomRecord, input: MessageInput, media: MessageMedia, routed: RoutedMessage, onRecord?: () => void): DispatchOutcome {
    const { intent, proposal: current } = routed;
    const accepted = this.core.recordMessage(room, input,
      { ...media, mode: "stop", taskSourceEventId: room.taskState.taskSourceEventId,
        ...(intent.cancelProposal && current && { proposalEventId: current.event.id }) },
      id => {
        let mainline = blockPending(room.taskState.mainline, id);
        if (intent.cancelProposal) {
          if (current) mainline = markMainlineProposal(mainline, current.event.id, "withdrawn", id);
          mainline = setAuthorizationStatus(mainline, "withdrawn", id);
        }
        return this.core.updatedRoom(room, room.status, { ...room.taskState,
          ...(intent.cancelProposal && { proposalsClearedThrough: id }), ...(mainline && { mainline }) });
      }, undefined, onRecord);
    if (!accepted) throw new HttpError(409, "消息未能记录，请重试。");
    if (!this.core.roomJobs(room.id).length && !["discussing", "coding", "auditing"].includes(room.status)) {
      this.core.publishState(accepted.next);
      return { kind: "done", result: accepted.event };
    }
    const job = this.core.jobs.get(room.id);
    let cleared = false;
    this.core.revoke(accepted.next, "Stopped by operator", true, () => { cleared = this.core.store.queue.deleteQueuedMessages(room.id); });
    if (cleared) this.core.publishQueue(room.id);
    return { kind: "done", result: accepted.event, after: async () => {
      await this.core.terminal.stop(room.id);
      await this.core.finishStop(room.id, job, "Stopped by operator", "paused");
    } };
  }

  private preview(room: RoomRecord, input: MessageInput) {
    const inherit = input.mode !== "work" && input.mode !== "steer" && input.mode !== "supplement" && !input.reviewTaskHead;
    return resolveMessageRoutePreview(input, this.core.store.roles.listRoles(), room, {
      conversationRoleId: inherit ? this.core.projection.conversation(room)?.roleId : undefined,
    });
  }

  private consult(route: MessageRoute, input: MessageInput): boolean {
    return route.kind === "direct" && input.mode !== "work";
  }

  private asksAstraToContinue(room: RoomRecord, route: MessageRoute, input: MessageInput,
    intent: WorkIntent, current: ReturnType<RoomCore["proposals"]["current"]>): boolean {
    const team = room.taskState.team;
    if (!team || input.reviewTaskHead || input.handoff) return false;
    if (input.proposal || input.mode === "work" && (input.proposalRef || current && intent.kind === "authorize")) return true;
    if (input.mode !== undefined) return false;
    const text = dialogueText(input.text, this.core.role(route.roleId).handle);
    const phase = room.taskState.organization?.phase;
    if (/^继续[。.!！]?$/u.test(text)) {
      return route.roleId === team.astraRoleId && (phase === "astra" || phase === "review") &&
        this.core.projection.conversationRouting(room).resumeTarget?.kind === "organization";
    }
    if (intent.kind !== "authorize") return false;
    if (route.roleId !== team.astraRoleId && route.roleId !== team.neonRoleId) return current?.event.actorId === route.roleId;
    if (route.roleId === team.neonRoleId && current && current.event.actorId !== team.neonRoleId &&
        !hasExplicitRecipient(input.text) && !/(?:方案|计划|路线|版|go\b)/iu.test(text)) return false;
    return true;
  }

  private messageRoute(room: RoomRecord, input: MessageInput, queuedRoute?: MessageRoute,
    queuedReviewBinding?: ReviewRequestBinding): RoutedMessage {
    if ((input.mode === "work" || input.proposal || input.reviewTaskHead) && !this.core.project(room).defaultBranch) {
      conflict("文件夹工作区可直接发送消息和修改文件。工程委托需要选择 Git 仓库作为主项目。");
    }
    if (input.reviewEventId !== undefined) return this.reviewRoute(room, input, queuedReviewBinding);
    let route = queuedRoute ?? this.preview(room, input);
    if (queuedRoute && !this.core.store.roles.getRole(queuedRoute.roleId)) conflict("排队消息的接收角色已更改，请重新选择。");
    if (route.kind === "invalid") throw new HttpError(route.status, route.message);
    if (input.handoff) {
      if (route.kind !== "direct" || input.recipientRoleId !== route.roleId || route.roleId !== room.taskState.team?.astraRoleId || queuedRoute ||
          this.core.roomJobs(room.id).length || this.core.store.queue.hasQueuedMessage(room.id)) conflict("当前房间或主脑已变化，请重新选择。");
      this.core.handoffs.validate(room, input.handoff, input.text);
    }
    const currentProposal = this.core.proposals.current(room);
    const intent = parseWorkIntent(input.text, {
      roleHandle: this.core.role(route.roleId).handle, hasActiveWork: hasUnfinishedTask(room.taskState), proposal: currentProposal,
      newerConversation: !!currentProposal && Math.max(room.taskState.conversation?.requestEventId ?? 0, room.taskState.taskSourceEventId ?? 0) > currentProposal.event.id &&
        !(route.roleId === room.taskState.team?.astraRoleId && hasExplicitRecipient(input.text)),
    });
    if (intent.kind === "revise" && !queuedRoute && !input.mode && !input.recipientRoleId && !hasExplicitRecipient(input.text) &&
        room.taskState.team && this.core.jobs.has(room.id)) route = { kind: "direct", roleId: room.taskState.team.astraRoleId };
    if (intent.readOnly && (input.mode === "work" || input.mode === "steer" || input.proposal)) {
      conflict("只读要求不能同时授权工程执行。请直接发送调查问题。");
    }
    if (intent.kind === "conditional" && (queuedRoute || input.mode && !(input.mode === "work" && input.proposal) ||
        this.core.roomJobs(room.id).length || this.core.store.queue.hasQueuedMessage(room.id))) {
      conflict("条件核对不能排队或套用其他发送模式，请等当前回合结束。");
    }
    if (input.mode === "work" && (intent.kind === "stop" || intent.kind === "switch_mainline")) {
      conflict("这条消息带有条件或停止语义，不能直接授权工程执行。");
    }
    const proposalRef = input.proposal && input.proposalRef ? { ...input.proposal, ...input.proposalRef } : input.proposalRef ?? input.proposal;
    if (proposalRef) {
      if (!currentProposal) conflict("当前没有可绑定的待执行方案，请重新核对。");
      if (proposalRef.eventId !== currentProposal.event.id) conflict("方案已更新，请重新查看当前版本。");
      if (proposalRef.version !== undefined && proposalRef.version !== currentProposal.version) conflict("方案版本已变化，请重新查看当前版本。");
    }
    if (proposalRef?.selectedOptionId) {
      const selected = resolveProposalOption(currentProposal?.options, proposalRef.selectedOptionId).option;
      if (!selected || intent.optionId && intent.optionId !== selected.id) conflict("所选方案与消息中的指示不一致。");
      intent.optionId = selected.id;
    }
    const approval = this.asksAstraToContinue(room, route, input.mode === "queue" ? { ...input, mode: undefined } : input, intent, currentProposal);
    if (!intent.optionId && currentProposal?.options?.length === 1) intent.optionId = currentProposal.options[0]!.id;
    if (input.proposal && !approval) conflict("当前房间或接收人已变化，请重新查看方案。");
    if (approval && (queuedRoute || this.core.blocksWork(room) || this.core.store.queue.hasQueuedMessage(room.id))) {
      conflict("执行指令不能排队套用到后续方案。请等当前回合完成后核对方案。");
    }
    if (input.mode === "work") {
      const team = room.taskState.team;
      if (!team) throw new HttpError(400, "该角色可以在对话中转交提案，直接执行请交给本房间的 Astra。");
      if (route.kind === "direct" && route.roleId !== team.astraRoleId) {
        const isNeon = route.roleId === team.neonRoleId;
        // Neon 的条件核对保留原收件人只读验证；其余直发工作必须有提案绑定或显式委派。
        const allowed = isNeon
          ? intent.kind === "conditional" || !!proposalRef || (!!currentProposal && intent.kind === "authorize") ||
            !!delegationIntent(input.text, this.core.store.roles.listRoles(), this.core.role(route.roleId))
          : !!input.proposal && currentProposal?.event.actorId === route.roleId;
        if (!allowed) throw new HttpError(400, "该角色可以在对话中转交提案，直接执行请交给本房间的 Astra。");
      }
    }
    if (input.sourceEventIds?.some(id => this.core.store.roomEvents.getEvent(room.workspaceId, id)?.roomId !== room.id)) throw new HttpError(400, "Source must belong to this room");
    if (input.reviewTaskHead && (route.kind !== "team" || room.taskState.finalCommitSha !== input.reviewTaskHead)) {
      conflict("Review comments must target the current reviewed task");
    }
    return { route, proposal: currentProposal, intent, approval };
  }

  private reviewRoute(room: RoomRecord, input: MessageInput, existingBinding?: ReviewRequestBinding): RoutedMessage {
    const target = resolveDirectedReview(this.core.store, room, input, existingBinding);
    if (this.reviewBusy(room, target.reviewEvent.id, existingBinding)) conflict("该复核意见正在核实或已排队，请等待完成。");
    this.core.role(target.astraRoleId);
    return {
      route: { kind: "direct", roleId: target.astraRoleId },
      intent: { kind: "readonly", constraints: [], readOnly: true }, approval: false, review: target,
    };
  }

  private reviewBusy(room: RoomRecord, reviewEventId: number, queuedBinding?: ReviewRequestBinding): boolean {
    if (this.core.roomJobs(room.id).some(job => job.reviewBinding?.reviewEventId === reviewEventId)) return true;
    if (queuedBinding) return false;
    return this.core.store.queue.hasQueuedReview(room.id, reviewEventId);
  }

  private busy(room: RoomRecord, route: MessageRoute, input: MessageInput): boolean {
    if (input.reviewEventId !== undefined) return !this.reviewCanRun(room) || this.core.store.queue.hasQueuedMessage(room.id);
    const jobs = this.core.roomJobs(room.id);
    if (route.kind === "team") return jobs.length > 0;
    if (this.consult(route, input)) return jobs.some(j => j.side && j.roleIds.has(route.roleId));
    if (input.mode === "work") return jobs.length > 0;
    return jobs.length > 0 && this.core.projection.activeRoles(room).includes(route.roleId);
  }

  private shouldQueue(room: RoomRecord, route: MessageRoute, input: MessageInput): boolean {
    if (input.mode === "queue") return room.status !== "idle" || this.core.roomJobs(room.id).length > 0 || this.core.store.queue.hasQueuedMessage(room.id);
    if (input.reviewEventId !== undefined) return !this.reviewCanRun(room) || this.core.store.queue.hasQueuedMessage(room.id);
    return this.busy(room, route, input) || (route.kind === "team" || input.mode === "work" ? this.core.store.queue.hasQueuedMessage(room.id)
      : this.core.drainingQueues.get(room.id)?.roleId === route.roleId);
  }

  private reviewCanRun(room: RoomRecord): boolean {
    if (room.archivedAt != null || this.core.isClosing() || this.core.maintenance.has(room.id) || this.core.previousProcessIds(room).length) return false;
    if (this.core.roomJobs(room.id).length || room.taskState.organization?.decision) return false;
    return !["stopping", "needs_check", "awaiting_approval"].includes(room.status);
  }

  private canDrain(room: RoomRecord, side = false, review = false): boolean {
    if (room.archivedAt != null || this.core.isClosing() || this.core.maintenance.has(room.id) || this.core.previousProcessIds(room).length) return false;
    if (review) return this.reviewCanRun(room);
    if (side) return room.status !== "stopping" && room.status !== "needs_check";
    return !room.taskState.organization?.decision && ["idle", "discussing", "coding", "auditing"].includes(room.status);
  }

  private queueBlockedByTurn(room: RoomRecord, route: MessageRoute, input: MessageInput): boolean {
    if (input.mode === "queue") return room.status !== "idle" || this.core.roomJobs(room.id).length > 0;
    if (input.reviewEventId !== undefined) return !this.reviewCanRun(room);
    return this.busy(room, route, input);
  }

  private enqueue(room: RoomRecord, input: MessageInput, route: MessageRoute, review?: DirectedReviewTarget): MessageResult {
    const roomId = room.id;
    const usage = this.core.store.queue.queueUsage(roomId);
    if (usage.size >= maximumQueueSize) conflict("Room message queue is full");
    const imageBytes = input.attachments?.reduce((size, image) => size + image.data.length, 0) ?? 0;
    if (usage.imageBytes + imageBytes > maximumQueuedImageBytes) conflict("Queued images exceed the room queue limit");
    const item = { id: randomUUID(), text: input.text, roleIds: [route.roleId], createdAt: Date.now() };
    const direct = this.consult(route, input);
    // 显式排在本轮之后的独立消息只绑定收件人。自动排队的追问仍需核对原委托。
    const target = direct && input.mode !== "queue" && input.reviewEventId === undefined
      ? { taskSourceEventId: room.taskState.taskSourceEventId } : undefined;
    const queuedConversation: QueuedConversation | undefined = route.kind === "team" || direct
      ? { selected: this.core.projection.conversation(room) ?? null,
        access: input.reviewEventId !== undefined || requestsReadOnly(input.text) ? "readonly" : "edit" } : undefined;
    this.core.store.transaction(() => {
      this.core.store.queue.enqueueMessage(roomId, item, JSON.stringify({ ...input, ...(target && { queuedTarget: target }),
        queuedRoute: route, queuedConversation, ...(review && { queuedReviewBinding: review.binding }) }), imageBytes);
      writeReceipt(this.core.store, roomId, input, { queued: true, item });
    });
    this.core.publishQueue(roomId);
    this.core.scheduleDrain(roomId);
    return { queued: true, item };
  }

  drainQueue(roomId: string): void {
    if (!this.core.isQueuesReady() || this.core.isClosing()) return;
    const existing = this.core.drainingQueues.get(roomId);
    if (existing) {
      existing.rerun = true;
      return;
    }
    if (!this.core.store.queue.hasQueuedMessage(roomId)) return;
    const drain: QueueDrain = { rerun: false, finished: Promise.resolve() };
    drain.finished = Promise.resolve().then(async () => {
      for (;;) {
        let step: QueueStep;
        try {
          step = await this.core.queue.run(roomId, () => this.claimQueueHead(roomId, drain));
        } catch (error) {
          drain.roleId = undefined;
          if (error instanceof HttpError) break;
          throw error;
        }
        if (step.kind === "stop") break;
        if (step.kind === "invalid") {
          const removed = await this.core.queue.run(roomId, () => this.failQueued(step.opening, step.headId, step.message, step.side));
          drain.roleId = undefined;
          if (!removed) break;
          continue;
        }
        try {
          const outcome = await this.processQueuedStep(step);
          if (outcome.kind === "done" && outcome.result === undefined && this.core.store.queue.hasQueuedMessage(roomId, step.head.id)) break;
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          const removed = await this.core.queue.run(roomId, () => this.failQueued(step.opening, step.head.id, error.message, step.side));
          if (!removed) break;
        } finally {
          drain.roleId = undefined;
        }
      }
    }).catch((error: unknown) => {
      console.error("Could not drain room queue:", errorMessage(error));
    }).finally(() => {
      this.core.drainingQueues.delete(roomId);
      if (drain.rerun) this.drainQueue(roomId);
    });
    this.core.drainingQueues.set(roomId, drain);
  }

  private claimQueueHead(roomId: string, drain: QueueDrain): QueueStep {
    const room = this.core.store.rooms.getRoom(roomId);
    if (!room) return { kind: "stop" };
    const head = this.core.store.queue.queueHead(roomId);
    if (!head) return { kind: "stop" };
    const { queuedTarget, queuedRoute, queuedConversation, queuedReviewBinding, ...input } = JSON.parse(head.input) as QueuedMessageInput;
    const side = queuedRoute.kind === "direct" && input.mode !== "queue" && input.mode !== "work";
    const review = input.reviewEventId !== undefined;
    if (!this.canDrain(room, side, review)) return { kind: "stop" };
    const stale = queuedTarget && room.taskState.taskSourceEventId !== queuedTarget.taskSourceEventId;
    if (!stale && this.queueBlockedByTurn(room, queuedRoute, input)) return { kind: "stop" };
    drain.roleId = queuedRoute.roleId;
    if (stale) return { kind: "invalid", opening: room, headId: head.id, message: "排队期间原委托已变更，此消息未派发。", side };
    if (review && !queuedReviewBinding) return { kind: "invalid", opening: room, headId: head.id, message: "复核绑定缺失，请重新发起。", side };
    try {
      const routed = this.messageRoute(room, input, queuedRoute, queuedReviewBinding);
      return { kind: "head", opening: room, head, input, route: queuedRoute, queuedConversation, queuedTarget,
        queuedReviewBinding, side, routed };
    } catch (error) {
      if (error instanceof HttpError) return { kind: "invalid", opening: room, headId: head.id, message: error.message, side };
      throw error;
    }
  }

  private async processQueuedStep(step: Extract<QueueStep, { kind: "head" }>): Promise<DispatchOutcome> {
    const roomId = step.opening.id;
    const needsMedia = !!step.input.fileReferences?.length || !!step.input.attachments?.length || !!step.input.reviewTaskHead;
    const files = needsMedia ? await this.prepareMedia(roomId, step.input, step.opening) : [];
    let recorded = false;
    try {
      let outcome = await this.core.queue.run(roomId, () => this.attemptQueued(step, files, () => { recorded = true; }));
      if (outcome.kind === "target") outcome = await this.resolveAndCommitTarget(outcome.plan, () => { recorded = true; });
      if (outcome.kind === "done") await outcome.after?.();
      return outcome;
    } finally {
      if (!recorded) await this.core.attachments.discard(roomId, files ?? []);
    }
  }

  private attemptQueued(step: Extract<QueueStep, { kind: "head" }>, files: MessageImage[], onRecord: () => void): DispatchOutcome {
    const roomId = step.opening.id;
    const room = this.core.getRoom(roomId);
    if (!this.core.store.queue.hasQueuedMessage(roomId, step.head.id) ||
        !this.canDrain(room, step.side, step.input.reviewEventId !== undefined)) return { kind: "done" };
    if (messageContextChanged(step.opening, room)) return { kind: "done" };
    if (step.queuedTarget && room.taskState.taskSourceEventId !== step.queuedTarget.taskSourceEventId) {
      conflict("排队期间原委托已变更，此消息未派发。");
    }
    const routed = this.messageRoute(room, step.input, step.route, step.queuedReviewBinding);
    if (this.queueBlockedByTurn(room, step.route, step.input)) return { kind: "done" };
    const media = { ...(files?.length && { attachments: files }), ...(step.input.fileReferences?.length && { fileReferences: step.input.fileReferences }) };
    return this.attemptDispatch(room, step.input, routed, media, step.head.id, onRecord, step.queuedConversation);
  }

  private failQueued(opening: RoomRecord, headId: string, message: string, side: boolean): boolean {
    const current = this.core.store.rooms.getRoom(opening.id);
    if (!current || !this.canDrain(current, side) || messageContextChanged(opening, current)) return false;
    const event = this.core.store.transaction(() => {
      if (this.core.store.queue.deleteQueuedMessages(opening.id, headId)) {
        return this.core.store.roomEvents.appendEvent(current, system("stopped", "Queued message could not be sent: " + message, { queueItemId: headId }));
      }
    });
    if (event) {
      this.core.publishQueue(opening.id);
      this.core.emit(opening.id, "event.appended", event);
    }
    return true;
  }

  private async resolveAndCommitTarget(plan: TargetPlan, onRecord?: () => void): Promise<DispatchOutcome> {
    const resolved = await this.work.resolveTarget(plan);
    return this.core.queue.run(plan.opening.id, () => this.work.commitTarget(plan, resolved, onRecord));
  }
}
