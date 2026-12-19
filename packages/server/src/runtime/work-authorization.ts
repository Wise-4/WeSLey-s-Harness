import {
  activeMainlineConstraints, delegationIntent, dialogueText, proposalOptionDetail,
  type Delegation, type MessageInput, type MessageMedia, type OrganizationState, type ReviewRequestBinding, type RoomConversation,
  type RoomProposal, type WorkIntent,
} from "@myharness/shared";
import { HttpError } from "../errors.js";
import type { RoomEvent, RoomRecord } from "../storage/store.js";
import { addMainlineConstraints, nextMainline, recordMainlineAuthorization, recordMainlineProposal,
  reviseMainline, setPendingConditional } from "./mainline-state.js";
import { interruptOrganization } from "./organization.js";
import {
  executing, hasUnfinishedTask, messageContextChanged, requireUnarchived, replayMessage, writeReceipt,
  type CheckedAuthorization, type DialogueTargetPlan, type DispatchOutcome, type QueuedConversation, type RoutedMessage, type TargetPlan,
} from "./room-context.js";
import type { RoomCore } from "./room-core.js";
import { conflict, errorMessage, system } from "./room-state.js";
import type { CurrentProposal } from "./work-proposals.js";

interface ConditionalCompletion {
  opening: RoomRecord;
  input: MessageInput;
  workIntent: WorkIntent;
  current: CurrentProposal;
  authorization: CheckedAuthorization;
  selectedOptionId?: string;
  epoch: number;
  mainlineRevision?: number;
  updatedAt: number;
  pendingTarget: NonNullable<NonNullable<RoomRecord["taskState"]["mainline"]>["pendingConditional"]>["target"];
}

export class WorkAuthorization {
  constructor(private readonly core: RoomCore) {}

  runConversation(room: RoomRecord, focus: RoomConversation, prompt: string, previous?: RoomConversation,
    access: "edit" | "readonly" = "edit", allowActions = true, check?: WorkIntent, reviewBinding?: ReviewRequestBinding) {
    const role = this.core.role(focus.roleId);
    const request = this.core.store.roomEvents.getEvent(room.workspaceId, focus.requestEventId);
    const { handoff, handoffWorkspaceOnly } = (request?.payload ?? {}) as { handoff?: MessageInput["handoff"] | true; handoffWorkspaceOnly?: boolean };
    if (handoff && role.id !== room.taskState.team?.astraRoleId) conflict("接手任务的主脑已更换。");
    const history = reviewBinding ? [] : this.core.store.roomEvents.conversationReplies(room.id, focus);
    const sources = reviewBinding
      ? [...new Set([focus.anchorEventId, ...reviewBinding.contextEventIds])]
      : [...new Set([focus.anchorEventId, ...(previous ? [previous.requestEventId] : []),
        ...history.flatMap(reply => [reply.requestEventId, reply.id])])];
    let completed = false;
    const finished = this.core.begin(room, async job => {
      job.reviewBinding = reviewBinding;
      job.readOnlySide = !!reviewBinding || access === "readonly" && !check && !handoff &&
        !(request?.payload as MessageInput)?.sourceEventIds?.length && !/复核|审查|评审|review/iu.test(prompt);
      if (handoff) {
        job.handoff = { query: dialogueText(request!.contentText!, role.handle), selection: handoff === true ? undefined : handoff, workspaceOnly: handoffWorkspaceOnly };
        await this.core.organization.direct(job, role, prompt, { access: "readonly", allowActions: false });
      } else {
        job.conversationEventIds = sources;
        await this.core.organization.direct(job, role, prompt, { access, allowActions, conditionCheck: !!check, reviewBinding });
        completed = this.core.active(job) && !job.unverified;
      }
    }, [role.id], focus.requestEventId, true);
    if (check) {
      const complete = (passed: boolean) => this.completeConditionalCheck(room.id, focus.requestEventId, check, passed);
      void finished.then(() => complete(completed), () => complete(false))
        .catch(error => this.core.backgroundFailure(room.id, error));
    }
  }

  dispatchConditional(room: RoomRecord, input: MessageInput, routed: RoutedMessage, media: MessageMedia, onRecord?: () => void): DispatchOutcome {
    const team = room.taskState.team;
    if (!team) conflict("请先配置房间团队。");
    const roleId = routed.route.kind === "direct" ? routed.route.roleId : team.astraRoleId;
    const role = this.core.role(roleId);
    // 只有 Astra 核对通过后可复用授权开工；Neon 即使被点名也只能核对，不能自动升级为写执行。
    const canAutoWork = role.id === team.astraRoleId;
    const current = routed.proposal;
    const options = current?.options;
    const selectedOptionId = routed.intent.optionId;
    const resolveTarget = !!current && canAutoWork && !hasUnfinishedTask(room.taskState) &&
      !this.core.store.tasks.afterProposal(room.id, current.event.id) && !routed.intent.optionUnresolved &&
      (!options?.length || !!selectedOptionId);
    if (resolveTarget) {
      return { kind: "target", plan: { kind: "conditional", opening: room, input, routed, media, current, selectedOptionId,
        epoch: room.taskState.mandateEpoch, mainlineRevision: room.taskState.mainline?.revision, updatedAt: room.updatedAt } };
    }
    return this.commitConditional(room, input, routed, media, undefined, onRecord);
  }

  async resolveTarget(plan: TargetPlan): Promise<NonNullable<OrganizationState["target"]>> {
    const target = plan.kind === "conditional"
      ? await this.core.proposals.resolveTarget(plan.opening, plan.current, {
        worktree: plan.routed.intent.worktree, approval: plan.input.proposal, selectedOptionId: plan.selectedOptionId,
      })
      : await this.core.proposals.resolveTarget(plan.opening, plan.current, {
        worktree: plan.workIntent.worktree, approval: plan.input.proposal, intent: plan.intent, selectedOptionId: plan.selectedOptionId,
      });
    if (!target) conflict("请选择目标工作树。");
    return target;
  }

  commitTarget(plan: TargetPlan, resolved: Awaited<ReturnType<WorkAuthorization["resolveTarget"]>>, onRecord?: () => void): DispatchOutcome {
    if (plan.kind === "conditional") return this.commitConditional(plan.opening, plan.input, plan.routed, plan.media, resolved, onRecord);
    return this.commitDialogue(plan, resolved, onRecord);
  }

  dispatchDialogue(room: RoomRecord, input: MessageInput, media: MessageMedia, workIntent: WorkIntent,
    options: { current?: CurrentProposal; resume?: boolean; intent?: ReturnType<typeof delegationIntent>;
      authorization?: CheckedAuthorization; queuedId?: string; queuedConversation?: QueuedConversation; onRecord?: () => void }): DispatchOutcome {
    const previous = room.taskState.organization;
    const proposal = options.current?.event;
    const selectedOptionId = options.current && workIntent.optionId;
    if (workIntent.optionUnresolved || options.current?.options?.length && !selectedOptionId) {
      const choices = options.current?.options?.map(o => o.id + ". " + o.label).join("；") ?? "当前方案没有可识别的选项";
      conflict("请先选择方案中的具体选项：" + choices);
    }
    const resume = options.resume ?? false;
    if (resume) {
      if (input.proposal || previous!.decision) conflict("请先处理这项工作尚未决定的问题。");
      if (!["paused", "interrupted_on_restart", "awaiting_approval"].includes(room.status)) conflict("当前事项仍在处理。");
      if (proposal && proposal.id !== previous!.conversationPlanEventId) conflict("当前还有一项工程未完成。请先核对已保留的产出，再决定是否用新方案替换。");
      if (workIntent.worktree) conflict("续做沿用原工作树。请先核对当前任务，再更改目标。");
      return this.commitDialogue({ kind: "dialogue", opening: room, input, media, workIntent, current: options.current,
        resume: true, intent: options.intent, authorization: options.authorization, selectedOptionId,
        queuedId: options.queuedId, queuedConversation: options.queuedConversation,
        epoch: room.taskState.mandateEpoch, mainlineRevision: room.taskState.mainline?.revision, updatedAt: room.updatedAt },
        previous?.target, options.onRecord);
    }
    return { kind: "target", plan: { kind: "dialogue", opening: room, input, media, workIntent, current: options.current,
      resume: false, intent: options.intent, authorization: options.authorization, selectedOptionId,
      queuedId: options.queuedId, queuedConversation: options.queuedConversation,
      epoch: room.taskState.mandateEpoch, mainlineRevision: room.taskState.mainline?.revision, updatedAt: room.updatedAt } };
  }

  pendingProposal(roomId: string): Promise<RoomProposal | undefined> {
    const room = this.core.getRoom(roomId);
    if (room.archivedAt != null || !room.taskState.team || room.taskState.processCheck || this.core.roomJobs(room.id).length ||
        hasUnfinishedTask(room.taskState)) return Promise.resolve(undefined);
    const current = this.core.proposals.current(room);
    if (!current) return Promise.resolve(undefined);
    return this.pendingProposalFor(room, current);
  }

  startDirectWork(room: RoomRecord, input: MessageInput, media: MessageMedia, intent: WorkIntent,
    queuedId?: string, onRecord?: () => void): RoomEvent | undefined {
    return this.startWork(room, input, media, intent, queuedId, onRecord);
  }

  private async pendingProposalFor(room: RoomRecord, current: CurrentProposal): Promise<RoomProposal> {
    const { event, plan } = current;
    const { targets, selected, targetIssue, bases, newBranch, baseBranch } = await this.core.proposals.targets(room, current);
    return {
      eventId: event.id, seq: event.seq, summary: event.contentText!,
      version: current.version, mainlineRevision: current.mainlineRevision,
      ...(room.taskState.mainline?.goal?.title && { goal: room.taskState.mainline.goal.title }),
      ...(plan.basedOnEventId !== undefined && { basedOnEventId: plan.basedOnEventId }),
      ...(current.options?.length && { options: current.options }),
      ...(plan.unresolved?.length && { unresolved: plan.unresolved }),
      ...(activeMainlineConstraints(room.taskState.mainline).length && {
        constraints: activeMainlineConstraints(room.taskState.mainline).map(item => item.text),
      }),
      status: room.taskState.mainline?.proposal?.eventId === event.id ? room.taskState.mainline.proposal.status : "open",
      ...(this.core.store.tasks.afterProposal(room.id, event.id) && { requireExplicitReview: true }),
      roleId: event.actorType === "agent" ? event.actorId : plan.roleId ?? room.taskState.team!.astraRoleId,
      branches: targets.map(({ defaultBranch, head }) => ({ branch: defaultBranch, head })),
      bases, baseBranch, newBranch, delegation: plan.delegation,
      suggestedBranch: selected?.defaultBranch, targetIssue,
    };
  }

  steer(room: RoomRecord, input: MessageInput, route: RoutedMessage["route"], media: MessageMedia, onRecord?: () => void): DispatchOutcome {
    const job = this.core.jobs.get(room.id);
    const org = room.taskState.organization;
    if (route.roleId !== room.taskState.team?.astraRoleId || input.reviewTaskHead || (org?.engineering?.publishing || org?.engineering?.result)) conflict("纠偏仅适用于未结案的当前组织任务。");
    if (input.mode === "steer" && input.expectedEpoch !== room.taskState.mandateEpoch || !job || !this.core.active(job) || job.publishingCommit ||
        !executing.has(room.status) || !org || org.phase === "done" || org.decision || room.taskState.processCheck) {
      conflict("当前回合已变更，刷新后可重新选择发送方式。");
    }
    if (org.nodes.some(node => node.workerSetup?.status === "running") || (job.setupRequested && room.taskState.setup?.status !== "passed")) {
      conflict("工作树正在初始化，可先将消息排队。");
    }
    const reason = "纠偏已记录，等待继续。";
    const mandateEpoch = room.taskState.mandateEpoch + 1;
    const taskSourceEventId = room.taskState.taskSourceEventId;
    const reconsidering = org.phase === "review" && org.revisionLimitReview;
    const preservePriorDelivery = org.engineering?.stage === "understand" && !!room.taskState.finalCommitSha &&
      room.taskState.deliveryTarget?.sourceEventId !== taskSourceEventId;
    const phase = org.phase === "review" && !reconsidering ? "astra" : org.phase;
    const revoked = interruptOrganization(org)!;
    const { event, next } = this.core.store.transaction(() => {
      const event = this.core.store.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", mandateEpoch,
        contentText: input.text, payload: { ...media, mode: "steer", taskSourceEventId,
          sourceEventIds: input.sourceEventIds, ...(input.test && { test: input.test }) } });
      const mainline = reviseMainline(room.taskState.mainline, input.text, event.id);
      const operatorConstraints = mainline.constraints.map(item => item.text);
      const next = this.core.updatedRoom(room, "stopping", {
        ...room.taskState, mandateEpoch, pauseReason: reason, stoppedSnapshot: undefined, mainline,
        ...(!reconsidering && !preservePriorDelivery && {
          lastTestCommand: undefined, lastTestExitCode: undefined, lastAuditedTreeSha: undefined, finalCommitSha: undefined,
        }),
        organization: { ...revoked, phase, evidence: reconsidering ? org.evidence : undefined,
          operatorConstraints,
          ...(input.sourceEventIds && { sourceEventIds: [...new Set([...input.sourceEventIds, ...org.sourceEventIds ?? []])] }),
          ...(org.engineering && { engineering: { ...org.engineering, acceptanceRevision: org.engineering.acceptanceRevision + 1,
            acceptance: [...org.engineering.acceptance, input.text], verificationIntent: undefined, audit: undefined,
            stage: reconsidering ? "audit" : org.engineering.stage === "understand" ? "understand" : "implement" } }),
          steeringEventIds: [...(org.steeringEventIds ?? []), event.id] },
        ...(input.test && { test: input.test }),
      });
      this.core.store.rooms.updateRoom(next);
      writeReceipt(this.core.store, room.id, input, event);
      return { event, next };
    });
    onRecord?.();
    this.core.maintenance.add(room.id);
    this.core.turns.signalRevocation(job);
    this.core.publishState(next);
    this.core.emit(room.id, "event.appended", event);
    const continuation = this.core.seal(room.id, job, reason, undefined, "paused", true).then(async () => {
      await this.core.queue.run(room.id, () => {
        const current = this.core.getRoom(room.id);
        if (current.status !== "stopping") return;
        if (this.core.isClosing()) this.core.change(current, "paused", {});
        else this.core.restartOrganization(current, {});
      });
    }).catch((error: unknown) => this.core.backgroundFailure(room.id, error)).finally(() => {
      this.core.steering.delete(room.id);
      this.core.releaseMaintenance(room.id);
    });
    this.core.steering.set(room.id, continuation);
    return { kind: "done", result: event };
  }

  private commitConditional(opening: RoomRecord, input: MessageInput, routed: RoutedMessage, media: MessageMedia,
    resolved: Awaited<ReturnType<WorkAuthorization["resolveTarget"]>> | undefined, onRecord?: () => void): DispatchOutcome {
    const latest = this.core.getRoom(opening.id);
    const replay = replayMessage(this.core.store, latest.id, input);
    if (replay) return { kind: "done", result: replay };
    if (resolved) {
      const current = this.core.proposals.current(latest);
      if (latest.updatedAt !== opening.updatedAt || messageContextChanged(opening, latest) || this.core.roomJobs(opening.id).length ||
          latest.taskState.mandateEpoch !== opening.taskState.mandateEpoch ||
          latest.taskState.mainline?.revision !== opening.taskState.mainline?.revision ||
          !current || current.event.id !== routed.proposal?.event.id || current.version !== routed.proposal?.version) {
        conflict("核对目标时方案发生变化，请查看最新要求。");
      }
    }
    const team = latest.taskState.team;
    if (!team) conflict("请先配置房间团队。");
    const conditional = routed.intent.conditional!;
    const roleId = routed.route.kind === "direct" ? routed.route.roleId : team.astraRoleId;
    const role = this.core.role(roleId);
    const selected = this.core.projection.conversation(latest);
    const previous = selected?.roleId === role.id ? selected : undefined;
    const current = routed.proposal;
    const selectedOptionId = routed.intent.optionId;
    const target = resolved ? { branch: resolved.createdFrom ?? resolved.defaultBranch, head: resolved.head!,
      ...(resolved.createdFrom && { newBranch: resolved.defaultBranch }) } : undefined;
    const allowNext = target ? "verify_then_work" as const : "verify_only" as const;
    let focus: RoomConversation | undefined;
    const accepted = this.core.recordMessage(latest, input,
      { ...media, mode: "consult", taskSourceEventId: latest.taskState.taskSourceEventId,
        conditional, test: input.test, proposalEventId: current?.event.id, proposalVersion: current?.version,
        sourceEventIds: input.sourceEventIds, recipientRoleId: role.id, directAccess: "readonly" },
      id => {
        focus = { roleId: role.id, requestEventId: id, anchorEventId: previous?.anchorEventId ?? id };
        const withConstraints = routed.intent.constraints.length
          ? nextMainline(latest.taskState.mainline, { constraints: addMainlineConstraints(latest.taskState.mainline, routed.intent.constraints, id) }, id)
          : latest.taskState.mainline;
        const mainline = setPendingConditional(withConstraints, {
          requestEventId: id, ...(current && { proposalEventId: current.event.id, proposalVersion: current.version }),
          ...(selectedOptionId && { selectedOptionId }),
          target,
          premises: conditional.premises.map(p => p.slice(0, 200)), allowNext, status: "pending", createdAt: Date.now(),
        });
        const showDiscussion = latest.status === "idle" ||
          !hasUnfinishedTask(latest.taskState) && ["interrupted_on_restart", "paused"].includes(latest.status);
        return this.core.updatedRoom(latest, showDiscussion ? "discussing" : latest.status, {
          ...latest.taskState, ...(showDiscussion && { pauseReason: undefined }), mainline, conversation: focus,
        });
      }, undefined, onRecord);
    if (!accepted || !focus) throw new HttpError(409, "条件检查未能记录，请重试。");
    const prompt = "This is a conditional work request. Verify these premises with read-only tools before any implementation: " +
      JSON.stringify(conditional.premises) + "\nOriginal request: " + input.text +
      "\nReport which premises hold, which are missing, and the evidence. Do not modify files, do not start implementation and do not create branches; the host checks the structured evidence against the original authorization.";
    this.runConversation(accepted.next, focus, prompt, previous, "readonly", true, routed.intent);
    return { kind: "done", result: accepted.event };
  }

  private commitDialogue(plan: DialogueTargetPlan, resolvedTarget: NonNullable<OrganizationState["target"]> | undefined, onRecord?: () => void): DispatchOutcome {
    const room = this.core.getRoom(plan.opening.id);
    if (plan.queuedId !== undefined && (!this.core.store.queue.hasQueuedMessage(room.id, plan.queuedId) || room.archivedAt != null ||
        this.core.maintenance.has(room.id) || this.core.isClosing() || messageContextChanged(plan.opening, room))) {
      return { kind: "done" };
    }
    const replay = replayMessage(this.core.store, room.id, plan.input);
    if (replay) return { kind: "done", result: replay };
    requireUnarchived(room);
    this.core.available(room);
    const currentAfter = plan.current ? this.core.proposals.current(room) : undefined;
    if (messageContextChanged(plan.opening, room) || room.updatedAt !== plan.opening.updatedAt ||
        room.taskState.mandateEpoch !== plan.opening.taskState.mandateEpoch ||
        room.taskState.mainline?.revision !== plan.opening.taskState.mainline?.revision ||
        this.core.blocksWork(room) || plan.current && (currentAfter?.event.id !== plan.current.event.id || currentAfter.version !== plan.current.version)) {
      conflict("房间在核对工作树时发生了变化，请查看最新进展。");
    }
    const delegation = plan.intent ? { ...plan.intent.delegation, reviewerRoleId:
      plan.intent.delegation.reviewerRoleId ?? plan.current?.plan.delegation?.reviewerRoleId } : plan.current?.plan.delegation;
    if (delegation && !plan.resume) {
      const pool = room.taskState.team!.subagentRoleIds;
      for (const id of [...delegation.workerRoleIds, ...(delegation.reviewerRoleId ? [delegation.reviewerRoleId] : [])]) {
        const role = this.core.role(id);
        if (pool.length && !pool.includes(id)) conflict("@" + role.handle + " 不在本房间的执行池，未改派其他角色。");
      }
    }
    const target = plan.resume ? plan.opening.taskState.organization?.target : resolvedTarget;
    const event = this.startWork(room, plan.input, plan.media, plan.workIntent, plan.queuedId, onRecord,
      { resume: plan.resume, target, current: plan.current, delegation, authorization: plan.authorization });
    return { kind: "done", result: event };
  }

  private startWork(room: RoomRecord, input: MessageInput, media: MessageMedia, intent: WorkIntent,
    queuedId?: string, onRecord?: () => void, dialogue?: { resume: boolean; current?: CurrentProposal;
      target?: OrganizationState["target"]; delegation?: Delegation; authorization?: CheckedAuthorization }): RoomEvent | undefined {
    const state = room.taskState;
    const { resume, current, delegation, authorization } = dialogue ?? {};
    const proposal = current?.event;
    const target = dialogue?.target ?? (state.worktreePath ? state.organization?.target : undefined);
    let deliveryTarget = state.deliveryTarget;
    if (state.finalCommitSha && !deliveryTarget) {
      const { repoRoot, defaultBranch } = this.core.delivery.taskWorkspace(room);
      deliveryTarget = { repoRoot, defaultBranch };
    }
    const decision = resume ? this.core.interruptedWriteDecision(room) : undefined;
    const conversation = dialogue ? this.core.projection.conversation(room) ?? null : null;
    const refs = [...new Set([...(input.sourceEventIds ?? []), ...current?.refs ?? [], ...(authorization ? [authorization.checkEventId] : [])])];
    const selected = current?.options?.find(o => o.id === intent.optionId);
    const selectedOptionId = selected?.id;
    const operatorConstraints = [...new Set([
      ...(proposal ? activeMainlineConstraints(state.mainline).map(item => item.text) : []),
      ...current?.plan.constraints ?? [], ...intent.constraints,
    ])];
    const request = [
      selected ? `Selected option ${selected.id}: ${proposalOptionDetail(selected)}` : proposal?.contentText,
      input.text,
      authorization && `Condition check #${authorization.checkEventId} passed for this request.`,
      operatorConstraints.length && "Operator constraints: " + operatorConstraints.join("; "),
    ].filter(Boolean).join("\n\n");
    const payload = { ...media, mode: dialogue ? "work" : input.mode, ...(refs.length && { sourceEventIds: refs }),
      recipientRoleId: state.team!.astraRoleId,
      selectedOptionId, ...(operatorConstraints.length && { constraints: operatorConstraints }),
      ...(resume ? { taskSourceEventId: state.taskSourceEventId } : dialogue && { proposalEventId: proposal?.id, target, delegation }) };
    const nextState = (id: number) => {
      const organization: OrganizationState = resume
        ? { ...state.organization!, ...(decision && { phase: "decision", resumePhase: "astra", decision }) }
        : { request, phase: "astra", revisionCount: 0, nodes: [], target, delegation,
          conversationPlanEventId: proposal?.id, proposalVersion: current?.version, selectedOptionId,
          ...(operatorConstraints.length && { operatorConstraints }),
          flowVersion: 9, sourceEventIds: [...refs, id],
          engineering: { stage: "understand", acceptance: [], acceptanceRevision: 0 } };
      let mainline = state.mainline;
      if (!resume) {
        if (current && mainline?.proposal?.eventId !== current.event.id) {
          mainline = recordMainlineProposal(mainline, current.event, current.plan).mainline;
        }
        mainline = recordMainlineAuthorization(mainline, organization, id);
      }
      return this.core.updatedRoom(room, decision ? "awaiting_approval" : "discussing", {
        ...state, conversation, organization, deliveryTarget, ...(mainline && { mainline }),
        mandateEpoch: state.mandateEpoch + (decision ? 0 : 1), pauseReason: undefined, stoppedSnapshot: undefined,
        taskSourceEventId: resume ? state.taskSourceEventId : id, test: resume ? state.test : input.test,
      });
    };
    const accepted = this.core.recordMessage(room, input, payload, nextState, queuedId, onRecord, { decision, authorization });
    if (!accepted) return;
    const { next, event } = accepted;
    if (accepted.card) this.core.publishState(next);
    else {
      const owner = this.core.projection.organizationRole(next);
      this.core.begin(next, job => this.core.organization.run(job), owner ? [owner] : [], next.taskState.taskSourceEventId);
    }
    return event;
  }

  private async completeConditionalCheck(roomId: string, sourceId: number, intent: WorkIntent, completed: boolean) {
    const step = await this.core.queue.run(roomId, () => this.beginConditionalCompletion(roomId, sourceId, intent, completed));
    if (!step) return;
    let resolved: Awaited<ReturnType<WorkAuthorization["resolveTarget"]>>;
    try {
      resolved = await this.core.proposals.resolveTarget(step.opening, step.current, {
        worktree: intent.worktree, approval: step.input.proposal, selectedOptionId: step.selectedOptionId,
      });
    } catch (error) {
      await this.core.queue.run(roomId, () => {
        const latest = this.core.getRoom(roomId);
        const pending = latest.taskState.mainline?.pendingConditional;
        if (pending?.requestEventId === sourceId) this.blockConditional(latest, pending);
      });
      console.warn("条件核对后未能自动开工", errorMessage(error));
      return;
    }
    await this.core.queue.run(roomId, () => this.commitConditionalCompletion(step, resolved, sourceId));
  }

  private beginConditionalCompletion(roomId: string, sourceId: number, intent: WorkIntent, completed: boolean): ConditionalCompletion | undefined {
    if (this.core.isClosing() || this.core.maintenance.has(roomId)) return;
    const room = this.core.getRoom(roomId);
    const pending = room.taskState.mainline?.pendingConditional;
    if (pending?.requestEventId !== sourceId || pending.status !== "pending") return;
    const { result, target, proposalEventId, proposalVersion, selectedOptionId } = pending;
    if (!completed || !result?.satisfied || !target || pending.allowNext !== "verify_then_work" ||
        room.status !== "idle" || room.archivedAt != null || room.taskState.processCheck || hasUnfinishedTask(room.taskState) ||
        this.core.roomJobs(roomId).length || this.core.store.queue.hasQueuedMessage(roomId)) {
      this.blockConditional(room, pending);
      return;
    }
    const current = this.core.proposals.current(room);
    if (!current || current.event.id !== proposalEventId || current.version !== proposalVersion) {
      this.blockConditional(room, pending, "superseded");
      return;
    }
    const original = this.core.store.roomEvents.getEvent(room.workspaceId, sourceId);
    if (!original || original.roomId !== roomId || original.kind !== "human_message" || !original.contentText ||
        this.core.store.memory.withdrawnMessage(original) || this.core.store.tasks.afterProposal(roomId, current.event.id)) {
      this.blockConditional(room, pending);
      return;
    }
    const { test, sourceEventIds } = original.payload as MessageInput;
    const proposal = { eventId: proposalEventId, version: proposalVersion, selectedOptionId,
      branch: target.branch, head: target.head, newBranch: target.newBranch };
    return { opening: room, input: { text: original.contentText, proposal, test, sourceEventIds }, workIntent: intent, current,
      authorization: { eventId: sourceId, checkEventId: result.eventId }, selectedOptionId,
      epoch: room.taskState.mandateEpoch, mainlineRevision: room.taskState.mainline?.revision, updatedAt: room.updatedAt, pendingTarget: target };
  }

  private commitConditionalCompletion(step: ConditionalCompletion, resolved: Awaited<ReturnType<WorkAuthorization["resolveTarget"]>>, sourceId: number) {
    if (this.core.isClosing() || this.core.maintenance.has(step.opening.id)) return;
    const roomId = step.opening.id;
    const room = this.core.getRoom(roomId);
    const pending = room.taskState.mainline?.pendingConditional;
    if (!pending || pending.requestEventId !== sourceId || pending.status !== "pending") return;
    const current = this.core.proposals.current(room);
    if (!current || current.event.id !== step.current.event.id || current.version !== step.current.version) {
      this.blockConditional(room, pending, "superseded");
      return;
    }
    const original = this.core.store.roomEvents.getEvent(room.workspaceId, sourceId);
    const resolvedTarget = { branch: resolved.createdFrom ?? resolved.defaultBranch, head: resolved.head!,
      ...(resolved.createdFrom && { newBranch: resolved.defaultBranch }) };
    if (room.taskState.mandateEpoch !== step.epoch || room.taskState.mainline?.revision !== step.mainlineRevision ||
        room.updatedAt !== step.updatedAt || room.status !== "idle" || room.archivedAt != null || room.taskState.processCheck ||
        hasUnfinishedTask(room.taskState) || this.core.roomJobs(roomId).length || this.core.store.queue.hasQueuedMessage(roomId) ||
        !original || original.roomId !== roomId || original.kind !== "human_message" || !original.contentText ||
        this.core.store.memory.withdrawnMessage(original) || this.core.store.tasks.afterProposal(roomId, step.current.event.id) ||
        pending.target?.branch !== step.pendingTarget?.branch || pending.target?.head !== step.pendingTarget?.head ||
        pending.target?.newBranch !== step.pendingTarget?.newBranch ||
        pending.target?.branch !== resolvedTarget.branch || pending.target?.head !== resolvedTarget.head ||
        pending.target?.newBranch !== resolvedTarget.newBranch) {
      this.blockConditional(room, pending);
      return;
    }
    try {
      const outcome = this.commitDialogue({ kind: "dialogue", opening: step.opening, input: step.input, media: {}, workIntent: step.workIntent,
        current: step.current, resume: false, authorization: step.authorization, selectedOptionId: step.selectedOptionId,
        epoch: step.epoch, mainlineRevision: step.mainlineRevision, updatedAt: step.updatedAt }, resolved);
      if (outcome.kind === "done" && !outcome.result) this.blockConditional(room, pending);
    } catch (error) {
      const latest = this.core.store.rooms.getRoom(roomId);
      if (latest) this.blockConditional(latest, pending);
      console.warn("条件核对后未能自动开工", errorMessage(error));
    }
  }

  private blockConditional(room: RoomRecord, pending: NonNullable<NonNullable<RoomRecord["taskState"]["mainline"]>["pendingConditional"]>,
    status: "blocked" | "superseded" = "blocked") {
    const current = room.taskState.mainline?.pendingConditional;
    if (!current || current.requestEventId !== pending.requestEventId || !["pending", "satisfied"].includes(current.status)) return;
    const event = system("work_progress", status === "superseded" ? "方案已变化，条件核对结果未用于开工。" : "条件核对未通过或未正常完成，未开工。", {
      stage: "conditional_blocked", requestEventId: current.requestEventId,
      proposalEventId: current.proposalEventId, proposalVersion: current.proposalVersion, status,
    });
    this.core.appendWithState(room, room.status, event, recorded => ({
      mainline: nextMainline(room.taskState.mainline, { pendingConditional: { ...current, status } }, recorded.id),
    }));
  }
}
