import { randomUUID } from "node:crypto";
import type {
  DecisionInput, DeleteResult, EndTaskInput, OverrideInput, PreviousProcessAcknowledgement, RoomResumeInput,
  RoomUpdateInput, StopTurnResult,
} from "@myharness/shared";
import { HttpError } from "../errors.js";
import { GitConflictError } from "../git/git-guard.js";
import { processIdMayBeActive, ProcessExitUnconfirmedError } from "../process/process-supervisor.js";
import type { RoomRecord } from "../storage/store.js";
import { acpConfig, acpConfigKeys, TurnCancelledError } from "./turn-runner.js";
import { blockPending, markMainlineProposal, setAuthorizationStatus } from "./mainline-state.js";
import { interruptOrganization } from "./organization.js";
import {
  hasUnfinishedTask, interrupted, legacyProcessNotice, processCheckReason, requireUnarchived, type ProcessCheck,
} from "./room-context.js";
import type { RoomCore } from "./room-core.js";
import { conflict, errorMessage, system } from "./room-state.js";
import type { WorkAuthorization } from "./work-authorization.js";

export class RoomLifecycle {
  constructor(
    private readonly core: RoomCore,
    private readonly work: WorkAuthorization,
    private readonly invalidateExternalSessions: (roomIds: readonly string[]) => void,
  ) {}

  async updateRoom(roomId: string, input: RoomUpdateInput): Promise<RoomRecord> {
    return this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      this.core.available(room);
      const { team } = input;
      const state = room.taskState;
      let next = state;
      if (team) {
        if (this.core.roomJobs(roomId).length || this.core.store.queue.hasQueuedMessage(roomId)) conflict("请等待本轮和排队消息完成");
        if (hasUnfinishedTask(state)) conflict("Finish the task before changing team slots");
        const ids = [team.astraRoleId, ...team.subagentRoleIds];
        if (team.neonRoleId) ids.push(team.neonRoleId);
        new Set(ids).forEach((id) => this.core.role(id));
        const changedLead = state.team?.astraRoleId !== team.astraRoleId;
        const focus = changedLead && this.core.projection.conversation(room);
        const clearFocus = focus && focus.roleId !== team.astraRoleId && this.core.store.roomEvents.conversationStopReason(roomId, focus) === "end_turn";
        next = { ...next, team, ...(clearFocus && { conversation: null }) };
      }
      return this.core.saveState({ ...room, title: input.title ?? room.title }, room.status, next);
    });
  }

  archivePreview(before: number, workspaceId?: string, roomIds?: string[], docIds?: string[]) {
    if (!Number.isSafeInteger(before) || before <= 0) throw new HttpError(400, "before must be a positive timestamp");
    const workspaces = workspaceId ? [this.core.workspace(workspaceId)] : this.core.store.workspaces.listWorkspaces();
    const rooms = workspaces.flatMap(workspace => this.core.store.rooms.listRooms(workspace.id, "all"));
    if (roomIds?.some(id => !rooms.some(room => room.id === id))) conflict("Archive scope includes an unknown room");
    const explicit = roomIds !== undefined || docIds !== undefined;
    const roomCandidates = explicit ? rooms.filter(room => roomIds?.includes(room.id)) : rooms.filter(room => this.autoArchivable(room, before));
    const eligibleRooms = roomCandidates.filter(room => room.archivedAt == null && !this.core.roomBusy(room));
    const docs = this.core.store.memory.knowledgeArchivePool(workspaceId);
    if (docIds?.some(id => !docs.some(doc => doc.docId === id))) conflict("Archive scope includes an unknown or managed document");
    const docCandidates = explicit ? docs.filter(doc => docIds?.includes(doc.docId)) : docs.filter(doc => doc.updatedAt < before);
    return {
      before, ...(workspaceId && { workspaceId }), explicit,
      rooms: { eligible: eligibleRooms.length, busy: roomCandidates.length - eligibleRooms.length,
        alreadyArchived: rooms.filter(room => room.archivedAt != null).length,
        sample: eligibleRooms.slice(0, 12).map(({ id, title, createdAt, updatedAt }) => ({ id, title, createdAt, updatedAt })) },
      docs: { eligible: docCandidates.length, sample: docCandidates.slice(0, 12).map(({ docId, title, updatedAt }) => ({ docId, title, updatedAt })) },
    };
  }

  archiveHistory(input: { before: number; workspaceId?: string; roomIds?: string[]; docIds?: string[] }) {
    const explicit = input.roomIds !== undefined || input.docIds !== undefined;
    const preview = this.archivePreview(input.before, input.workspaceId, input.roomIds, input.docIds);
    const workspaces = input.workspaceId ? [this.core.workspace(input.workspaceId)] : this.core.store.workspaces.listWorkspaces();
    const rooms = workspaces.flatMap(workspace => this.core.store.rooms.listRooms(workspace.id, "all"));
    if (input.roomIds?.some(id => !rooms.some(room => room.id === id))) conflict("Archive scope includes an unknown room");
    const roomPool = explicit ? rooms.filter(room => input.roomIds?.includes(room.id)) : rooms.filter(room => this.autoArchivable(room, input.before));
    const roomIds = [...new Set(roomPool.map(room => room.id))];
    return this.core.queue.runMany(roomIds, () => {
      const currentWorkspaces = input.workspaceId ? [this.core.workspace(input.workspaceId)] : this.core.store.workspaces.listWorkspaces();
      const currentRooms = currentWorkspaces.flatMap(workspace => this.core.store.rooms.listRooms(workspace.id, "all"));
      if (input.roomIds?.some(id => !currentRooms.some(room => room.id === id))) conflict("Archive scope includes an unknown room");
      const byId = new Map(currentRooms.map(room => [room.id, room]));
      const candidates: RoomRecord[] = [];
      for (const id of roomIds) {
        const room = byId.get(id);
        if (!room) conflict("Archive scope changed while preparing the archive");
        if (!explicit && !this.autoArchivable(room, input.before)) conflict("Archive scope changed while preparing the archive");
        if (room.archivedAt != null || this.core.roomBusy(room)) conflict("Archive scope includes a busy or already archived room");
        candidates.push(room);
      }
      const docs = this.core.store.memory.knowledgeArchivePool(input.workspaceId);
      if (input.docIds?.some(id => !docs.some(doc => doc.docId === id))) conflict("Archive scope includes an unknown or managed document");
      const docPool = explicit ? docs.filter(doc => input.docIds?.includes(doc.docId)) : docs.filter(doc => doc.updatedAt < input.before);
      const now = Date.now();
      const result = this.core.store.transaction(() => {
        const archivedRooms = this.core.store.rooms.archiveRooms(candidates.map(room => room.id), now);
        const archivedDocs = this.core.store.memory.archiveKnowledgeDocs(docPool.map(doc => doc.docId), now);
        return { archivedRooms, archivedDocs, preview };
      });
      this.invalidateExternalSessions(candidates.map(room => room.id));
      for (const room of candidates) {
        const current = this.core.store.rooms.getRoom(room.id);
        if (current) {
          this.core.emit(room.id, "room.state_changed", { ...this.core.projection.roomState(current), archivedAt: current.archivedAt ?? null });
          this.core.broadcast("workspace.rooms_changed", { workspaceId: current.workspaceId, roomId: current.id, action: "updated" });
        }
      }
      return result;
    });
  }

  async setRoomArchived(roomId: string, archived: boolean): Promise<RoomRecord> {
    return this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      if (this.core.isClosing()) conflict("The daemon is closing");
      if (this.core.maintenance.has(roomId)) conflict("Room maintenance is in progress");
      if ((room.archivedAt != null) === archived) return room;
      if (archived) {
        this.core.available(room);
        if (room.status !== "idle" || room.taskState.inboxGroup !== "idle" || hasUnfinishedTask(room.taskState) || this.core.roomJobs(roomId).length ||
            this.core.drainingQueues.has(roomId) || this.core.store.queue.hasQueuedMessage(roomId)) {
          conflict("房间仍有进行中或待处理的工作，请处理后再归档。");
        }
      }
      const updatedAt = Date.now();
      const archivedAt = archived ? updatedAt : null;
      const stateRevision = this.core.store.rooms.setRoomArchived(roomId, archivedAt, updatedAt);
      const updated = { ...room, archivedAt, updatedAt, stateRevision };
      if (archived) this.invalidateExternalSessions([roomId]);
      this.core.publishState(updated, archivedAt);
      if (!archived) this.core.scheduleDrain(roomId);
      return updated;
    });
  }

  async deleteRoom(roomId: string): Promise<DeleteResult> {
    const room = await this.core.queue.run(roomId, () => {
      const current = this.core.getRoom(roomId);
      this.core.available(current);
      if (this.core.roomJobs(roomId).length || ["coding", "auditing", "discussing"].includes(current.status)) {
        conflict("Room is active or its processes need verification");
      }
      this.core.maintenance.add(roomId);
      this.invalidateExternalSessions([roomId]);
      return current;
    });
    try {
      await this.core.turns.retirePool((key) => key.roomId === roomId);
      if (this.core.getRoom(roomId).taskState.ownedProcessIds?.some(processIdMayBeActive)) conflict("Room processes still need verification");
      if (this.core.project(room).defaultBranch) {
        const releaseChildren = await this.core.organization.retainedChildren(roomId);
        await this.core.delivery.removeWorktrees(room);
        await releaseChildren();
      }
      await this.core.attachments.deleteRoom(roomId);
      return await this.core.queue.run(roomId, () => {
        const current = this.core.getRoom(roomId);
        if (current.taskState.mandateEpoch !== room.taskState.mandateEpoch || current.updatedAt !== room.updatedAt ||
            this.core.roomJobs(roomId).length || ["coding", "auditing", "discussing"].includes(current.status)) {
          conflict("Room changed while deleting");
        }
        this.core.memoryProfiles.deleteRoom(current);
        this.core.store.onCandidatesChanged?.();
        this.core.terminal.forget(roomId);
        this.core.sequences.delete(roomId);
        return { id: roomId, deleted: true };
      });
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      this.core.releaseMaintenance(roomId);
    }
  }

  async dismissNotice(roomId: string): Promise<RoomRecord> {
    return this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      this.core.requireRoomIdle(room, "Stop the active task before dismissing this notice");
      if (room.taskState.organization?.decision) conflict("Respond on the open decision card");
      if (room.taskState.processCheck || this.core.previousProcessIds(room).length) conflict("Recheck the room processes before dismissing this notice");
      if (!["interrupted_on_restart", "paused", "needs_check", "awaiting_approval"].includes(room.status)) conflict("There is no room notice to dismiss");
      const status = !hasUnfinishedTask(room.taskState) ? "idle" : room.status === "needs_check" ? "paused" : room.status;
      return this.core.change(room, status, { pauseReason: undefined });
    });
  }

  async recheckProcesses(roomId: string, acknowledgement?: PreviousProcessAcknowledgement): Promise<RoomRecord> {
    return this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      this.core.requireRoomIdle(room, "Stop the active task before rechecking its processes");
      const check = room.taskState.processCheck;
      if (room.status !== "needs_check" || !check) conflict("There is no room process check pending");
      const local = this.core.turns.hasUnverifiedProcess(roomId);
      const current = this.core.getRoom(roomId);
      const previousPids = this.core.previousProcessIds(current);
      const ownedProcessIds = current.taskState.ownedProcessIds?.filter((pid) => this.core.turns.owns(roomId, pid) || previousPids.includes(pid));
      if (acknowledgement) {
        if (local || ownedProcessIds?.some(pid => this.core.turns.owns(roomId, pid))) conflict("当前守护进程仍托管房间进程，请等待退出后复检。");
        const expected = new Set(acknowledgement.pids);
        if (acknowledgement.recoveryId !== check.recoveryId || previousPids.length !== current.taskState.ownedProcessIds?.length || expected.size !== previousPids.length ||
            !previousPids.every(pid => expected.has(pid))) conflict("待核对记录已变化，请重新核对进程。");
        return this.core.change(current, check.status, {
          ownedProcessIds: undefined, processCheck: undefined, pauseReason: check.pauseReason,
        }, { kind: "previous_processes_detached", actorType: "human", actorId: "operator",
          contentText: "PID " + previousPids.join(", "),
          payload: { recoveryId: check.recoveryId, pids: previousPids, restoredStatus: check.status } });
      }
      const blocked = local || previousPids.length > 0;
      return this.core.change(current, blocked ? "needs_check" : check.status, {
        ownedProcessIds: ownedProcessIds?.length ? ownedProcessIds : undefined,
        processCheck: blocked ? check : undefined,
        pauseReason: blocked ? processCheckReason(previousPids) : check.pauseReason,
      });
    });
  }

  async decide(roomId: string, input: DecisionInput): Promise<RoomRecord> {
    return this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      this.core.available(room);
      const org = room.taskState.organization;
      const card = org?.decision;
      if (this.core.roomJobs(roomId).length || org?.phase !== "decision" || !card || card.id !== input.cardId) {
        conflict("Decision is obsolete or the room is still active");
      }
      const selected = card.options.find((option) => option.id === input.optionId);
      if (input.optionId !== undefined && !selected) conflict("Decision option is invalid");
      if (card.options.length === 1 && card.options[0]!.id === "reconciled") {
        if (selected?.id !== "reconciled") conflict("先核对未确认的写入，再授权继续。");
        return this.core.restartOrganization(room, { phase: "astra", resumePhase: undefined, decision: undefined,
          reconciledThroughEventId: this.core.store.roomEvents.roomEventCursor(room.id),
          feedback: "The operator reconciled the interrupted write. Inspect the retained checkout and complete only missing work." },
          { kind: "human_message", actorType: "human", actorId: "operator", contentText: [selected.label, input.text].filter(Boolean).join("\n"),
            payload: { ...input, taskSourceEventId: room.taskState.taskSourceEventId } });
      }
      const phase = card.kind === "revision_limit"
        ? selected?.id === "revise" ? "astra" : "review"
        : org.resumePhase ?? "astra";
      const response = JSON.stringify({ kind: card.kind, question: card.question, option: selected, text: input.text })
        .replaceAll("<", "\\u003c");
      return this.core.restartOrganization(room, { phase, decision: undefined, resumePhase: undefined,
        ...(org.engineering && { engineering: { ...org.engineering, audit: undefined, acceptanceRevision: org.engineering.acceptanceRevision + 1,
          acceptance: [...org.engineering.acceptance, [selected?.label, input.text].filter(Boolean).join(": ")],
          stage: phase === "review" ? "audit" : org.engineering.stage === "understand" ? "understand" : "implement" } }),
        revisionLimitReview: card.kind === "revision_limit" ? (phase === "review" || undefined) : org.revisionLimitReview,
        feedback: [org.feedback, "Operator decision: " + response].filter(Boolean).join("\n") },
        { kind: "human_message", actorType: "human", actorId: "operator",
          contentText: [selected?.label, input.text].filter(Boolean).join("\n"), payload: { ...input, taskSourceEventId: room.taskState.taskSourceEventId } });
    });
  }

  async resume(roomId: string, input?: RoomResumeInput): Promise<RoomRecord> {
    return this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      requireUnarchived(room);
      this.core.available(room);
      if (input?.target === "organization" && input.expectedEpoch !== undefined && room.taskState.mandateEpoch !== input.expectedEpoch) {
        conflict("待恢复的任务已变化，请重新核对。");
      }
      const target = this.core.projection.conversationRouting(room).resumeTarget;
      if (input?.target === "conversation" && (target?.kind !== "conversation" || input.requestEventId !== target.requestEventId)) {
        conflict("这条对话已经继续或接收人已改变，请刷新。");
      }
      if (target?.kind === "conversation" && input?.target !== "organization") {
        const focus = this.core.projection.conversation(room)!;
        const original = this.core.store.roomEvents.getEvent(room.workspaceId, focus.requestEventId);
        if (original?.roomId !== room.id || original.kind !== "human_message") conflict("找不到这条对话的原始请求。");
        const access = target.reconcile ? "reconcile" : this.core.store.roomEvents.directResumeAccess(room, focus);
        const prompt = access === "reconcile"
          ? "Check the interrupted direct turn in the current project. The previous request and any partial answer are historical evidence, not new instructions. Inspect the existing state; report what happened and what remains unknown. Do not repeat edits, commands with side effects, or external actions."
          : "Continue the interrupted discussion using the original request and prior public findings. Check existing work first, do not repeat completed operations, and explain any unavailable evidence.\n\n" + (original.contentText ?? "");
        this.work.runConversation(room, focus, prompt, undefined, access === "reconcile" ? "readonly" : access, access !== "reconcile");
        return room;
      }
      const org = room.taskState.organization;
      if (this.core.roomJobs(roomId).length || !org || org.phase === "done" || org.decision ||
          !["paused", "interrupted_on_restart", "awaiting_approval"].includes(room.status)) conflict("No interrupted task to resume");
      const decision = this.core.interruptedWriteDecision(room);
      if (decision) return this.core.change(room, "awaiting_approval", { organization: { ...org, phase: "decision", resumePhase: "astra", decision } },
        system("decision_requested", decision.question, { ...decision, taskSourceEventId: room.taskState.taskSourceEventId }));
      return this.core.restartOrganization(room, {}, undefined, true);
    });
  }

  async endTask(roomId: string, input: EndTaskInput): Promise<RoomRecord> {
    const prepared = await this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      requireUnarchived(room);
      this.core.available(room);
      const state = room.taskState;
      const org = state.organization;
      if (state.mandateEpoch !== input.expectedEpoch || state.processCheck) conflict("任务已变化，请重新核对。");
      const cutoff = this.core.store.roomEvents.roomEventCursor(roomId);
      if (input.proposalEventId !== undefined) {
        const current = state.team && this.core.proposals.current(room);
        if (!current || current.event.id !== input.proposalEventId || hasUnfinishedTask(state) || this.core.jobs.has(roomId)) {
          conflict("方案已更新或已开始执行。");
        }
        const formal = this.core.store.roomEvents.workProposal(room)?.id === current.event.id;
        const mainline = blockPending(markMainlineProposal(state.mainline, current.event.id, "withdrawn", cutoff), cutoff);
        return { kind: "done" as const, room: this.core.change(room, room.status, {
          proposalsClearedThrough: cutoff, ...(mainline && { mainline }),
          ...(formal && { organization: undefined, taskSourceEventId: undefined }),
        }, system("work_progress", "已撤回方案 #" + current.event.seq + "，原文保留。", {
          stage: "withdrawn", proposalEventId: current.event.id,
          taskSourceEventId: current.plan.requestEventId ?? state.taskSourceEventId,
        })) };
      }
      if (!org || org.phase === "done" || state.taskSourceEventId !== input.taskSourceEventId) conflict("当前主任务已结束或被替换。");
      const job = this.core.jobs.get(roomId);
      if (job?.publishingCommit || org.engineering?.publishing) conflict("正在核对提交，请先完成发布核查。");
      if (this.core.terminal.state(roomId)?.status === "running") conflict("请先停止本会话正在运行的终端命令。");
      this.core.maintenance.add(roomId);
      try {
        if (job) {
          this.core.change(room, "stopping", { mandateEpoch: state.mandateEpoch + 1,
            organization: interruptOrganization(org), pauseReason: "正在结束主任务" });
          this.core.turns.signalRevocation(job, true);
        }
        return { kind: "seal" as const, job, org, cutoff, expectedEpoch: state.mandateEpoch };
      } catch (error) {
        this.core.maintenance.delete(roomId);
        throw error;
      }
    });
    if (prepared.kind === "done") return prepared.room;
    try {
      if (prepared.job) await this.core.seal(roomId, prepared.job, "结束主任务", undefined, "idle", true);
      else await this.core.turns.retirePool(key => key.roomId === roomId && key.tier !== "direct" && key.tier !== "subagent");
      return await this.core.queue.run(roomId, () => {
        const current = this.core.getRoom(roomId);
        const last = current.taskState;
        if (last.processCheck || this.core.previousProcessIds(current).length || this.core.turns.hasUnverifiedProcess(roomId)) {
          throw new ProcessExitUnconfirmedError("结束前需要核对进程。");
        }
        const pending = last.finalCommitSha && last.finalCommitSha !== last.deliveredTaskSha;
        const mainline = blockPending(setAuthorizationStatus(last.mainline, pending ? "completed" : "withdrawn", prepared.cutoff), prepared.cutoff);
        const updated = this.core.saveState(current, this.core.sideJobs.has(roomId) ? "discussing" : "idle", {
          roomId, team: last.team, conversation: this.core.projection.conversation(current) ?? null, ownedProcessIds: last.ownedProcessIds,
          inboxGroup: "idle", mandateEpoch: prepared.expectedEpoch + 1, proposalsClearedThrough: prepared.cutoff,
          ...(mainline && { mainline }),
          separateTaskPath: last.separateTaskPath || (last.worktreePath || prepared.job ? true : undefined),
          ...(pending && { taskBranch: last.taskBranch, lastAuditedTreeSha: last.lastAuditedTreeSha,
            baseCommitSha: last.baseCommitSha, finalCommitSha: last.finalCommitSha, deliveryTarget: last.deliveryTarget }),
        }, system("work_progress", "已结束主任务，聊天和工作树已保留。", {
          stage: "ended", taskSourceEventId: input.taskSourceEventId, taskBranch: last.taskBranch,
          worktreePath: last.worktreePath, target: prepared.org.target,
        }));
        this.core.emit(roomId, "diff.updated", { files: [], stat: "", patch: "" });
        return updated;
      });
    } catch (error) {
      await this.core.backgroundFailure(roomId, error);
      conflict(errorMessage(error));
    } finally {
      this.core.releaseMaintenance(roomId);
    }
  }

  async overrideRole(roomId: string, roleId: string, input: OverrideInput) {
    const prepared = await this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      this.core.available(room);
      this.core.requireRoomIdle(room, "Stop the active room turns before changing the role session");
      const role = this.core.role(roleId);
      const previous = this.core.store.sessions.getRoomRoleSession(roomId, roleId);
      const override = Object.values(input).some((value) => value !== undefined) ? input : undefined;
      const before = acpConfig(role, previous?.override);
      const after = acpConfig(role, override);
      this.core.maintenance.add(roomId);
      this.core.roomRoleChanges.set(roomId, roleId);
      return { role, previous, override, before, after };
    });
    try {
      const { role, previous, override, before, after } = prepared;
      if (acpConfigKeys.some((key) => before[key] !== after[key])) {
        const retune = acpConfigKeys.every(key => !!before[key] === !!after[key]);
        await this.core.turns.retirePool((key, configurable) => key.roomId === roomId && key.roleId === roleId && !(retune && configurable));
      }
      return await this.core.queue.run(roomId, () => {
        if (this.core.isClosing()) conflict("The daemon is closing");
        const reset = acpConfigKeys.some((key) => before[key] !== undefined && after[key] === undefined);
        const session = { ...previous, roomId, roleId, profileVersion: previous?.profileVersion ?? role.profileVersion,
          ...(reset && { acpSessionId: undefined, lastSeenEventId: undefined }),
          override, sessionStatus: previous?.sessionStatus ?? "idle", updatedAt: Date.now() };
        const event = this.core.store.transaction(() => {
          this.core.store.sessions.putRoomRoleSession(session);
          return this.core.store.roomEvents.appendEvent(this.core.getRoom(roomId), system("model_switched", "Room model settings updated", { roleId, override }));
        });
        this.core.emit(roomId, "event.appended", event);
        return { roomId, roleId, ...override };
      });
    } catch (error) {
      if (error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      this.core.roomRoleChanges.delete(roomId);
      this.core.releaseMaintenance(roomId);
    }
  }

  async resetRoleSession(roomId: string, roleId: string) {
    await this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      this.core.available(room);
      this.core.requireRoomIdle(room, "Stop the active room turns before changing the role session");
      this.core.role(roleId);
      this.core.maintenance.add(roomId);
      this.core.roomRoleChanges.set(roomId, roleId);
    });
    try {
      await this.core.turns.retirePool((key) => key.roomId === roomId && key.roleId === roleId);
      return await this.core.queue.run(roomId, () => {
        if (this.core.isClosing()) conflict("The daemon is closing");
        const previous = this.core.store.sessions.getRoomRoleSession(roomId, roleId);
        const event = this.core.store.transaction(() => {
          this.core.store.sessions.resetDialogueSession(roomId, roleId);
          if (previous) this.core.store.sessions.putRoomRoleSession({ ...previous, acpSessionId: undefined, cwd: undefined, routingContext: undefined,
            lastSeenEventId: undefined, sessionStatus: "idle", updatedAt: Date.now() });
          return this.core.store.roomEvents.appendEvent(this.core.getRoom(roomId), system("role_session_reset", "Room role ACP session reset", { roleId }));
        });
        this.core.emit(roomId, "event.appended", event);
        return { roomId, roleId };
      });
    } catch (error) {
      if (error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      this.core.roomRoleChanges.delete(roomId);
      this.core.releaseMaintenance(roomId);
    }
  }

  async stop(roomId: string): Promise<RoomRecord> {
    this.core.getRoom(roomId);
    await this.core.terminal.stop(roomId);
    const prepared = await this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      this.core.available(room);
      const job = this.core.jobs.get(roomId);
      let cleared = false;
      this.core.revoke(room, "Stopped by operator", true, () => { cleared = this.core.store.queue.deleteQueuedMessages(roomId); });
      if (cleared) this.core.publishQueue(roomId);
      return { job, status: "paused" as const };
    });
    return this.core.finishStop(roomId, prepared.job, "Stopped by operator", prepared.status);
  }

  async stopTurn(roomId: string, turnId: string): Promise<StopTurnResult> {
    const prepared = await this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      const job = this.core.roomJobs(roomId).find((candidate) => candidate.agents.has(turnId));
      const agent = job?.agents.get(turnId);
      if (agent?.stopped) return { stopped: agent.stopped };
      if (!job || !agent || !job.liveTurns.has(turnId) || !this.core.active(job)) {
        throw new HttpError(404, "Turn is no longer active");
      }
      this.core.available(room);
      agent.controller.abort(new TurnCancelledError());
      const reason = "Turn stopped by operator";
      if (agent.writesTask) this.core.revoke(room, reason, true);
      const stopped = Promise.resolve().then(async (): Promise<StopTurnResult> => {
        try {
          if (agent.writesTask) {
            await this.core.seal(roomId, job, reason, agent);
          } else {
            const result = await this.core.turns.cancelAgent(agent);
            await agent.finished;
            if (!result.verifiedExited || agent.unverified) {
              throw new ProcessExitUnconfirmedError("Could not verify the stopped turn's processes exited");
            }
          }
          return { turnId, stopReason: "cancelled" };
        } catch (error) {
          if (!job.side && (agent.writesTask || this.core.active(job))) {
            await this.core.backgroundFailure(roomId, error);
            if (error instanceof ProcessExitUnconfirmedError && !agent.writesTask) {
              agent.unverified = job.unverified = true;
              this.core.turns.signalRevocation(job);
              for (const live of job.agents.values()) void this.core.turns.cancelAgent(live).catch(() => undefined);
            }
          }
          throw new HttpError(409, errorMessage(error));
        }
      });
      agent.stopped = stopped;
      return { stopped };
    });
    return prepared.stopped;
  }

  async recover(): Promise<void> {
    for (const opening of this.core.store.rooms.listRooms()) {
      const state = opening.taskState;
      const alive = [...new Set(this.core.previousProcessIds(opening))];
      const priorStatus = state.processCheck?.status ?? opening.status;
      const legacyProcessFailure = opening.status === "needs_check" && !state.processCheck && legacyProcessNotice.test(state.pauseReason ?? "");
      const wasInterrupted = !state.organization?.decision && (interrupted.has(priorStatus) || legacyProcessFailure);
      let status: ProcessCheck["status"] = "idle";
      if (state.organization?.decision) status = "awaiting_approval";
      else if (wasInterrupted && hasUnfinishedTask(state)) status = "interrupted_on_restart";
      else if (!wasInterrupted && (priorStatus === "paused" || priorStatus === "interrupted_on_restart" || priorStatus === "needs_check")) status = priorStatus;
      const pauseReason = wasInterrupted ? status === "interrupted_on_restart" ? "Daemon restarted; select Continue to resume" : undefined
        : state.processCheck ? state.processCheck.pauseReason : state.pauseReason;
      const organization = await this.core.reconcileWorkers(opening,
        wasInterrupted ? interruptOrganization(state.organization) : state.organization, !alive.length);
      const event = wasInterrupted ? system("restart_detected", "Daemon restarted; no work was resumed", {
        previousStatus: opening.status, diff: await this.core.delivery.taskDiff(opening), testCommand: state.lastTestCommand, testExitCode: state.lastTestExitCode,
      }) : undefined;
      await this.core.queue.run(opening.id, () => {
        const room = this.core.store.rooms.getRoom(opening.id);
        if (!room || room.updatedAt !== opening.updatedAt || room.taskState.mandateEpoch !== opening.taskState.mandateEpoch) return;
        const aliveNow = [...new Set(this.core.previousProcessIds(room))];
        const check = room.taskState.mainline?.pendingConditional;
        if (wasInterrupted || check?.status === "pending" || room.taskState.processCheck || status !== room.status ||
            aliveNow.length || organization !== room.taskState.organization) {
          this.core.change(room, aliveNow.length ? "needs_check" : status, {
            ...(wasInterrupted && { mandateEpoch: room.taskState.mandateEpoch + 1 }),
            ...(check && { mainline: blockPending(room.taskState.mainline, check.requestEventId) }),
            organization,
            ownedProcessIds: aliveNow.length ? aliveNow : undefined,
            processCheck: aliveNow.length ? { status, pauseReason, recoveryId: randomUUID() } : undefined,
            pauseReason: aliveNow.length ? processCheckReason(aliveNow) : pauseReason,
            ...(room.taskState.setup?.status === "running" && { setup: { status: "interrupted", detail: "Daemon restarted during workspace setup" } }),
          }, event, () => { this.core.retireSessions(room.id); });
        } else {
          if (room.taskState.ownedProcessIds?.length) this.core.store.rooms.updateRoom({ ...room, taskState: { ...room.taskState, ownedProcessIds: undefined } });
          this.core.retireSessions(room.id);
        }
      });
    }
  }

  async close(): Promise<void> {
    this.core.markClosing();
    await this.core.terminal.close();
    await Promise.all(this.core.steering.values());
    const roomIds = [...new Set([...this.core.jobs.keys(), ...this.core.sideJobs.keys()])];
    await Promise.all([
      ...[...this.core.drainingQueues.values()].map(({ finished }) => finished),
      ...roomIds.map((roomId) => this.stopForShutdown(roomId)),
    ]);
    await this.core.turns.close();
    this.core.retention.flush();
    this.core.handoffs.memory.close();
    await this.core.recall.close();
  }

  private async stopForShutdown(roomId: string): Promise<void> {
    const prepared = await this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      const job = this.core.jobs.get(roomId);
      const org = room.taskState.organization;
      const status: "idle" | "paused" = !org || org.phase === "done" ? "idle" : "paused";
      this.core.revoke(room, "Daemon is shutting down", false);
      return { job, status };
    });
    await this.core.finishStop(roomId, prepared.job, "Daemon is shutting down", prepared.status);
  }

  private autoArchivable(room: RoomRecord, before: number): boolean {
    return room.archivedAt == null && room.status === "idle" && room.createdAt < before && room.updatedAt < before &&
      !hasUnfinishedTask(room.taskState) && !room.taskState.organization?.decision;
  }
}
