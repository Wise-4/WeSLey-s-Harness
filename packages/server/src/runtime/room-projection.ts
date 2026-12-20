import { activeMainlineConstraints, type GitSnapshot, type RoomAcceptanceView,
  type RoomConversation, type RoomConversationRouting, type RoomDisplayState,
  type RoomHistoryContext, type RoomMainlineView, type RoomStateChanged, type RoomSync, type RoomSyncCursor,
  type WsEnvelope, type WorkspaceProject,
} from "@myharness/shared";
import type { AttachmentStore } from "../storage/attachments.js";
import { attachmentIdPattern } from "../storage/attachments.js";
import type { RoomEvent, RoomRecord, Store, WorkspaceRecord } from "../storage/store.js";
import { HttpError } from "../errors.js";
import { buildAcceptanceView, persistedAudit } from "./acceptance.js";
import type { DeliveryService } from "./delivery-service.js";
import { reviewHasNewMaterial } from "./directed-review.js";
import type { Handoffs } from "./handoff.js";
import type { Organization, VerificationHistory } from "./organization.js";
import { hasUnfinishedTask, messageContextChanged } from "./room-context.js";
import type { Job } from "./turn-types.js";
import type { WorkProposals } from "./work-proposals.js";

export interface ProjectionSource {
  readonly store: Store;
  readonly dataDir: string;
  readonly delivery: DeliveryService;
  readonly proposals: WorkProposals;
  readonly organization: Organization;
  readonly handoffs: Handoffs;
  readonly attachments: AttachmentStore;
  readonly sequences: Map<string, number>;
  getRoom(id: string): RoomRecord;
  workspace(id: string): WorkspaceRecord;
  project(room: RoomRecord): WorkspaceProject;
  roomJobs(roomId: string): Job[];
  active(job: Job, epoch?: number): boolean;
  emit(roomId: string, type: WsEnvelope["type"], payload: unknown): void;
}

export interface RoomEventSyncResult {
  events: RoomEvent[];
  historyContext?: RoomHistoryContext;
  hasMoreEvents?: boolean;
  hasNewerEvents?: boolean;
  sync: RoomSync;
}

export function resolveRoomEventSync(store: Store, room: RoomRecord, cursor?: RoomSyncCursor): RoomEventSyncResult {
  const events = store.roomEvents;
  const throughEventId = events.roomEventCursor(room.id);
  const snapshot = (): RoomEventSyncResult => {
    const page = events.roomEventPage(room.id, undefined, 60);
    return { ...page, sync: { mode: "snapshot", throughEventId } };
  };
  if (!cursor) return snapshot();
  if (cursor.stateRevision > (room.stateRevision ?? 0) || cursor.afterEventId > throughEventId) return snapshot();
  if (cursor.afterEventId > 0) {
    const anchor = events.getEvent(room.workspaceId, cursor.afterEventId);
    if (!anchor || anchor.roomId !== room.id) return snapshot();
  }
  const page = events.roomEventWindow(room.id, cursor.afterEventId, 60, false);
  if (!page || page.hasNewerEvents) return snapshot();
  const last = page.events.at(-1)?.id ?? cursor.afterEventId;
  if (last !== throughEventId) return snapshot();
  return {
    events: page.events,
    ...(page.historyContext && { historyContext: page.historyContext }),
    sync: { mode: "incremental", afterEventId: cursor.afterEventId, throughEventId },
  };
}

export class RoomProjection {
  constructor(private readonly source: ProjectionSource) {}

  roomSummary<T extends RoomRecord>(room: T, projection = this.conversationRouting(room, undefined, false)):
    T & { displayState?: RoomDisplayState; mainlineView: RoomMainlineView; stateRevision: number } {
    return {
      ...room, stateRevision: room.stateRevision ?? 0, mainlineView: this.mainlineView(room),
      ...(projection.displayState && { displayState: projection.displayState }),
    };
  }

  roomState(room: RoomRecord, jobs = this.source.roomJobs(room.id).filter(job => this.source.active(job, room.taskState.mandateEpoch))): RoomStateChanged {
    const projection = this.conversationRouting(room, jobs);
    return {
      status: room.status, taskState: room.taskState, stateRevision: room.stateRevision ?? 0,
      mainlineView: this.mainlineView(room), ...projection,
      hasActiveJob: jobs.length > 0 || ["discussing", "coding", "auditing", "stopping"].includes(room.status),
      activeRoleIds: this.activeRoles(room, jobs), activeTurnIds: jobs.flatMap(job => [...job.liveTurns.keys()]),
    };
  }

  async readRoom(roomId: string, includeDiff = true, cursor?: RoomSyncCursor) {
    const room = this.source.getRoom(roomId);
    const openingDiff = includeDiff ? await this.source.delivery.taskDiff(room) : undefined;
    const latest = this.source.getRoom(roomId);
    const currentDiff = !messageContextChanged(room, latest) &&
      latest.taskState.taskBranch === room.taskState.taskBranch &&
      latest.taskState.baseCommitSha === room.taskState.baseCommitSha &&
      latest.taskState.finalCommitSha === room.taskState.finalCommitSha ? openingDiff : undefined;
    const jobs = this.source.roomJobs(roomId).filter((job) => this.source.active(job, latest.taskState.mandateEpoch));
    const synced = resolveRoomEventSync(this.source.store, latest, cursor);
    const hasProposal = !!latest.taskState.team && !!this.source.proposals.current(latest);
    const workspace = this.source.workspace(latest.workspaceId);
    return {
      ...latest, projectRoot: this.source.project(latest).repoRoot,
      projects: workspace.projects?.map(({ settings: _settings, ...project }) => project),
      ...this.roomState(latest, jobs), ...synced, hasProposal, agentParticipants: this.source.store.roomEvents.agentParticipants(roomId),
      sessions: this.source.store.sessions.listRoomRoleSessions(roomId), diff: currentDiff,
      queue: this.source.store.queue.queueItems(roomId), pendingMemoryCount: this.source.store.memory.candidateCount(latest.workspaceId),
      streamSeq: this.source.sequences.get(roomId) ?? 0,
      liveTurns: jobs.flatMap((job) => [...job.liveTurns.values()]),
    };
  }

  roomEvents(roomId: string, cursor?: number, limit = 50, direction: "beforeId" | "aroundId" | "afterId" = "beforeId") {
    const room = this.source.getRoom(roomId);
    if (direction === "beforeId") return this.source.store.roomEvents.roomEventPage(roomId, cursor, limit);
    const page = this.source.store.roomEvents.roomEventWindow(roomId, cursor!, limit, direction === "aroundId");
    if (!page) throw new HttpError(404, "Event not found in this room");
    return direction === "aroundId" ? { ...page, room } : page;
  }

  agentHistory(roomId: string, roleId: string, scope: "room" | "task", nodeId?: string, beforeId?: number, limit?: number) {
    const room = this.source.getRoom(roomId);
    const { taskState } = room;
    if (scope === "room") return this.source.store.roomEvents.agentHistory(roomId, roleId, {}, beforeId, limit);
    const nodes = taskState.organization?.nodes ?? [];
    const node = nodeId ? nodes.find((entry) => entry.id === nodeId && entry.roleId === roleId) : undefined;
    if (nodeId && !node) throw new HttpError(404, "Current execution node not found");
    const taskId = taskState.taskSourceEventId;
    if (!node && taskId === undefined) return { entries: [] };
    const legacyAncestor = taskId !== undefined && node?.tier !== "subagent" &&
      nodes.filter((entry) => entry.roleId === roleId && entry.tier !== "subagent").length === 1;
    return this.source.store.roomEvents.agentHistory(roomId, roleId, { nodeId, taskId, legacyAncestor }, beforeId, limit);
  }

  agentHistoryDetail(roomId: string, eventId: number) {
    this.source.getRoom(roomId);
    const result = this.source.store.roomEvents.agentHistoryDetail(roomId, eventId);
    if (!result) throw new HttpError(404, "Agent history event not found");
    return result;
  }

  agentHistoryDiff(roomId: string, eventId: number) {
    const room = this.source.getRoom(roomId);
    const event = this.source.store.roomEvents.getEvent(room.workspaceId, eventId);
    if (event?.roomId === roomId) {
      if (event.kind === "test_result") {
        const ref = (event.payload as { history?: VerificationHistory } | undefined)?.history?.refId;
        if (ref) return this.source.organization.verificationDiff(roomId, ref);
      }
      if (event.kind === "agent_artifact") {
        const nodeId = (event.payload as { nodeId: string }).nodeId;
        return this.childDiff(roomId, nodeId);
      }
    }
    throw new HttpError(404, "Agent history diff not found");
  }

  roomMilestones(roomId: string, afterId: number, taskId?: number) {
    this.source.getRoom(roomId);
    const milestones = taskId === undefined ? this.source.store.roomEvents.roomMilestones(roomId, afterId)
      : this.source.store.roomEvents.workMilestones(roomId, taskId, afterId);
    return { milestones, throughId: this.source.store.roomEvents.roomEventCursor(roomId) };
  }

  diffReviewNotes(roomId: string) {
    this.source.getRoom(roomId);
    return this.source.store.diffReviews.listDiffReviewNotes(roomId);
  }

  getMemorySource(workspaceId: string, eventId: number): RoomEvent {
    this.source.workspace(workspaceId);
    const event = this.source.store.roomEvents.getEvent(workspaceId, eventId);
    if (!event) throw new HttpError(404, "Source event not found");
    return event;
  }

  childDiff(roomId: string, nodeId: string) {
    return this.source.organization.childDiff(roomId, nodeId, this.source.dataDir);
  }

  async handoffPreview(roomId: string, preparedId: number) {
    const room = this.source.getRoom(roomId);
    for (const job of this.source.roomJobs(roomId)) {
      if (!this.source.active(job) || !job.handoff) continue;
      for (const turn of job.liveTurns.values()) {
        if (turn.roleId !== room.taskState.team?.astraRoleId || turn.handoff?.preparedEventId !== preparedId) continue;
        const view = await this.source.handoffs.view(room, preparedId, turn.handoff);
        if (this.source.active(job) && job.liveTurns.has(turn.turnId)) return view;
      }
    }
    return { kind: "stale", cases: [] };
  }

  async readAttachment(roomId: string, id: string) {
    this.source.getRoom(roomId);
    const image = attachmentIdPattern.test(id) && this.source.store.roomEvents.getMessageImage(roomId, id);
    if (!image) throw new HttpError(404, "Image attachment not found");
    return { mimeType: image.mimeType, bytes: await this.source.attachments.read(roomId, image) };
  }

  publishCandidateCount(roomId: string) {
    const room = this.source.store.rooms.getRoom(roomId);
    if (room) this.source.emit(roomId, "memory.candidates", { count: this.source.store.memory.candidateCount(room.workspaceId) });
  }

  publishState(room: RoomRecord, archivedAt?: number | null): void {
    const current = this.source.store.rooms.getRoom(room.id) ?? room;
    this.source.emit(room.id, "room.state_changed", { ...this.roomState(current), ...(archivedAt !== undefined && { archivedAt }) });
  }

  publishQueue(roomId: string) {
    const queue = this.source.store.queue.queueItems(roomId);
    this.source.emit(roomId, "room.queue_changed", { queue });
    const room = this.source.store.rooms.getRoom(roomId);
    if (room?.taskState.mainline?.reviews.some(review => review.status === "open")) {
      this.source.emit(roomId, "room.state_changed", this.roomState(room));
    }
    return queue;
  }

  mainlineView(room: RoomRecord): RoomMainlineView {
    const { organization: org, mainline } = room.taskState;
    const active = !!org && org.phase !== "done" && mainline?.authorization?.status === "active" &&
      mainline.authorization.taskSourceEventId === room.taskState.taskSourceEventId;
    const proposal = mainline?.proposal;
    const current = active && proposal?.eventId === org?.conversationPlanEventId ? proposal : undefined;
    const chosen = active ? current?.options?.find(item => item.id === org?.selectedOptionId) : undefined;
    const check = mainline?.pendingConditional;
    const open = proposal?.status === "open";
    const reviewable = proposal && (open || proposal.status === "accepted") ? proposal : undefined;
    const goal = chosen?.label ?? current?.title ?? (open ? proposal?.title : undefined) ??
      (check?.status === "pending" ? check.premises[0] : undefined) ?? mainline?.goal?.title;
    const stage = room.archivedAt != null ? "archived"
      : room.status === "needs_check" || room.status === "stopping" || room.status === "awaiting_approval" ? room.status
      : org?.decision ? "decision"
      : org?.phase === "done" ? "done"
      : org?.engineering?.stage ?? org?.phase ?? room.status;
    const constraints = activeMainlineConstraints(mainline).slice(-10).map(({ text }) => text);
    const needsDecision = !!org?.decision || room.status === "awaiting_approval" || open || check?.status === "blocked";
    const openReviews = reviewable
      ? mainline?.reviews.filter(review => review.status === "open" && review.proposalEventId === reviewable.eventId) ?? []
      : [];
    const checkingReviewIds = new Set<number>();
    if (openReviews.length) {
      for (const job of this.source.roomJobs(room.id)) {
        if (!this.source.active(job, room.taskState.mandateEpoch)) continue;
        // begin() may publish the room before the asynchronous turn sets its binding.
        const id = job.reviewBinding?.reviewEventId ?? (job.side && job.sourceEventId !== undefined
          ? (this.source.store.roomEvents.getEvent(room.workspaceId, job.sourceEventId)?.payload as { reviewEventId?: number } | undefined)?.reviewEventId
          : undefined);
        if (id !== undefined) checkingReviewIds.add(id);
      }
      for (const id of this.source.store.queue.queuedReviewEventIds(room.id)) checkingReviewIds.add(id);
    }
    const reviewStates = openReviews.flatMap(review => {
      const checking = checkingReviewIds.has(review.eventId);
      if (!checking && review.resolution?.verdict !== "insufficient") return [];
      return [{ eventId: review.eventId, checking, canRecheck: reviewHasNewMaterial(this.source.store, room, review) }];
    });
    const acceptance = this.acceptanceView(room);
    return { ...(goal && { goal }), stage, constraints, needsDecision, openReviewCount: openReviews.length,
      ...(reviewStates.length && { reviews: reviewStates }), ...(acceptance && { acceptance }) };
  }

  private acceptanceView(room: RoomRecord): RoomAcceptanceView | undefined {
    const org = room.taskState.organization;
    const engine = org?.engineering;
    if (!engine) return undefined;
    const { finalCommitSha, lastAuditedTreeSha, taskSourceEventId } = room.taskState;
    if (!engine.result && org?.evidence && room.taskState.lastTestExitCode == null &&
        (room.taskState.pauseReason === "Checkpoint restored" || room.taskState.pauseReason === "Turn restored")) {
      return buildAcceptanceView({ acceptance: engine.acceptance, acceptanceRevision: engine.acceptanceRevision });
    }
    if (engine.result?.kind === "change" && (!finalCommitSha || finalCommitSha !== engine.result.commit ||
        lastAuditedTreeSha !== engine.result.snapshot?.worktreeTree)) {
      // Preserve a newly recorded candidate for diagnosis, never its predecessor's audit.
      return buildAcceptanceView({ acceptance: engine.acceptance, acceptanceRevision: engine.acceptanceRevision,
        candidate: finalCommitSha && lastAuditedTreeSha ? engine.result.snapshot : undefined });
    }
    const candidate: GitSnapshot | undefined = engine.result?.snapshot ?? (org?.evidence
      ? { head: org.evidence.head, indexTree: org.evidence.indexTree, worktreeTree: org.evidence.tree } : undefined);
    const resolved = engine.audit?.items && persistedAudit({ store: this.source.store, roomId: room.id, workspaceId: room.workspaceId,
      taskSourceEventId: room.taskState.taskSourceEventId, acceptanceRevision: engine.acceptanceRevision,
      candidate, audit: engine.audit });
    const context = resolved && candidate && room.taskState.taskSourceEventId !== undefined ? {
      roomId: room.id, workspaceId: room.workspaceId, taskSourceEventId: room.taskState.taskSourceEventId,
      acceptanceRevision: engine.acceptanceRevision, candidate,
    } : undefined;
    const view = buildAcceptanceView({ acceptance: engine.acceptance, acceptanceRevision: engine.acceptanceRevision,
      audit: resolved?.audit, candidate, auditEventId: resolved?.event.id,
      itemsEvidenceValidated: resolved?.itemsEvidenceValidated, context, store: this.source.store });
    const evidence = org?.evidence;
    if (!engine.result && evidence && evidence.exitCode !== 0 && taskSourceEventId !== undefined) {
      const event = this.source.store.roomEvents.workVerificationEvent(room.id, taskSourceEventId, evidence.tree,
        engine.acceptanceRevision, evidence.test, undefined, evidence.head, evidence.indexTree);
      const data = event?.payload as { code?: number; exitCode?: number; timedOut?: boolean } | undefined;
      if (event && data && (data.timedOut ? -1 : data.exitCode ?? data.code ?? -1) === evidence.exitCode) {
        view.failedVerificationEventId = event.id;
      }
    }
    return view;
  }

  conversation(room: RoomRecord): RoomConversation | undefined {
    const stored = room.taskState.conversation;
    const focus = stored === undefined ? this.source.store.roomEvents.legacyConversation(room) : stored;
    return focus && this.source.store.roles.getRole(focus.roleId) ? focus : undefined;
  }

  organizationRole(room: RoomRecord) {
    const { organization: org, team } = room.taskState;
    if (!org || !team || org.phase === "done" || org.phase === "decision") return;
    if (org.phase === "review" && org.engineering?.stage === "audit") return org.engineering.reviewerRoleId;
    if (org.workerBatch) return;
    return team.astraRoleId;
  }

  conversationRouting(room: RoomRecord, jobs = this.source.roomJobs(room.id).filter(job => this.source.active(job, room.taskState.mandateEpoch)), includeResume = true):
    RoomConversationRouting & { displayState?: RoomDisplayState } {
    const focus = this.conversation(room);
    const routing: RoomConversationRouting & { displayState?: RoomDisplayState } = { conversationRoleId: focus?.roleId };
    if (room.archivedAt != null || room.taskState.processCheck || room.status === "needs_check" || room.status === "stopping") return routing;

    const suspended = hasUnfinishedTask(room.taskState) && !room.taskState.organization?.decision &&
      ["paused", "interrupted_on_restart", "awaiting_approval"].includes(room.status);
    const orgRole = suspended ? this.organizationRole(room) : undefined;
    if (orgRole) routing.organizationResumeRoleId = orgRole;
    if (focus) {
      // The chosen request owns the headline. An unrelated worker or an old suspended job does not.
      const live = jobs.some(job => job.side && job.sourceEventId === focus.requestEventId && job.roleIds.has(focus.roleId));
      const status = live ? "discussing" : this.source.store.roomEvents.conversationStopReason(room.id, focus) === "end_turn" ? "idle" : "paused";
      const needsDecision = !!room.taskState.organization?.decision || room.status === "awaiting_approval";
      const inboxGroup = needsDecision ? "decision" : live ? "running" : status === "paused" ? "decision" :
        jobs.length ? "running" : room.taskState.inboxGroup === "merge" ? "merge" : "idle";
      routing.displayState = { status, inboxGroup, conversationRoleId: focus.roleId };
      if (includeResume && !jobs.length && status === "paused") {
        routing.resumeTarget = { kind: "conversation", roleId: focus.roleId, requestEventId: focus.requestEventId,
          ...(this.source.store.roomEvents.directResumeAccess(room, focus) === "reconcile" && { reconcile: true }) };
        return routing;
      }
    }
    if (includeResume && !jobs.length && suspended && room.taskState.team) {
      routing.resumeTarget = { kind: "organization", roleId: orgRole ?? room.taskState.team.astraRoleId };
    }
    return routing;
  }

  activeRoles(room: RoomRecord, jobs = this.source.roomJobs(room.id).filter((job) => this.source.active(job, room.taskState.mandateEpoch))): string[] {
    const nodes = jobs.some((job) => !job.side) ? room.taskState.organization?.nodes.filter((node) => node.status === "running") ?? [] : [];
    return [...new Set([...nodes.map((node) => node.roleId), ...jobs.flatMap((job) => job.side || !nodes.length ? [...job.roleIds] : [])])];
  }
}
