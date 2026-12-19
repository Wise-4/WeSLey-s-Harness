import { randomUUID } from "node:crypto";
import { extractProposalOptions, type DecisionCard, type MessageInput, type RoleProfile, type RoomStatus, type TaskState, type WsEnvelope } from "@myharness/shared";
import { AcpConfigurationError, AcpProviderError } from "../acp/acp-client.js";
import { HttpError } from "../errors.js";
import { diff } from "../git/git-guard.js";
import { processIdMayBeActive, ProcessExitUnconfirmedError } from "../process/process-supervisor.js";
import { AttachmentStore } from "../storage/attachments.js";
import { MemoryProfiles } from "../storage/memory-profiles.js";
import { sensitive } from "../storage/memory-safety.js";
import type { RoomEvent, RoomEventInput, RoomRecord, Store, WorkspaceRecord } from "../storage/store.js";
import { DeliveryService, taskLocation, WorkspaceProvisioningError } from "./delivery-service.js";
import { Handoffs } from "./handoff.js";
import { blockPending, recordMainlineProposal, setAuthorizationStatus } from "./mainline-state.js";
import type { McpBridgeContract } from "./mcp-actions.js";
import { interruptOrganization, Organization } from "./organization.js";
import { RoomProjection } from "./room-projection.js";
import { RoomCommandQueue } from "./room-queue.js";
import { conflict, errorMessage, system, type RoomStateOperations } from "./room-state.js";
import {
  executing, hasUnfinishedTask, processCheckReason, writeReceipt, type CheckedAuthorization, type QueueDrain,
} from "./room-context.js";
import { Recall } from "./recall.js";
import { Retention } from "./retention.js";
import { processFailureState } from "./room-process-gate.js";
import { TerminalService } from "./terminal-service.js";
import { TurnCancelledError, TurnRunner } from "./turn-runner.js";
import type { Job, LiveAgent } from "./turn-types.js";
import { WorkProposals } from "./work-proposals.js";

export class RoomCore implements RoomStateOperations {
  readonly queue = new RoomCommandQueue();
  readonly attachments: AttachmentStore;
  readonly memoryProfiles: MemoryProfiles;
  readonly retention: Retention;
  readonly recall: Recall;
  readonly handoffs: Handoffs;
  readonly delivery: DeliveryService;
  readonly proposals: WorkProposals;
  readonly terminal: TerminalService;
  readonly turns: TurnRunner;
  readonly organization: Organization;
  readonly jobs = new Map<string, Job>();
  readonly sideJobs = new Map<string, Set<Job>>();
  readonly drainingQueues = new Map<string, QueueDrain>();
  readonly steering = new Map<string, Promise<void>>();
  readonly maintenance = new Set<string>();
  readonly changingRoles = new Set<string>();
  readonly roomRoleChanges = new Map<string, string>();
  readonly listeners = new Set<(event: WsEnvelope) => void>();
  readonly sequences = new Map<string, number>();
  readonly projection: RoomProjection;
  private queuesReady = false;
  private closing = false;

  constructor(
    readonly store: Store,
    readonly dataDir: string,
    mcp: McpBridgeContract,
    readonly scheduleDrain: (roomId: string) => void,
  ) {
    this.attachments = new AttachmentStore(dataDir);
    this.memoryProfiles = new MemoryProfiles(store, dataDir);
    this.recall = new Recall(store, dataDir);
    this.handoffs = new Handoffs(store, this.recall);
    this.retention = new Retention(store, this.memoryProfiles, event => this.emit(event.roomId, "event.appended", event));
    const state: RoomStateOperations = {
      getRoom: (id: string) => this.getRoom(id),
      workspace: (id: string) => this.workspace(id),
      project: (room: RoomRecord) => this.project(room),
      projectWorkspace: (room: RoomRecord) => this.projectWorkspace(room),
      job: (id: string) => this.roomJobs(id)[0],
      active: (job: Job) => this.active(job),
      current: (job: Job) => this.current(job),
      runCommand: this.runCommand.bind(this),
      available: (room: RoomRecord) => this.available(room),
      releaseMaintenance: (id: string) => this.releaseMaintenance(id),
      change: this.change.bind(this),
      appendWithState: this.appendWithState.bind(this),
      append: this.append.bind(this),
      emit: this.emit.bind(this),
    };
    this.turns = new TurnRunner(store, dataDir, mcp, this.attachments, this.memoryProfiles, {
      ...state, recall: this.recall, handoffs: this.handoffs,
      seq: (id) => this.sequences.get(id) ?? 0,
      backgroundFailure: this.backgroundFailure.bind(this),
      jobForProcess: (roomId, pid) => this.roomJobs(roomId).find((job) =>
        [...job.agents.values()].some((agent) => agent.client.pid === pid)),
    });
    this.delivery = new DeliveryService(store, dataDir, this.turns, this.maintenance, {
      ...state,
      queue: this.queue,
      closing: () => this.closing,
      resetState: (room, state) => {
        let cleared = false;
        const updated = this.saveState(room, "idle", state, undefined, () => { cleared = store.queue.deleteQueuedMessages(room.id); });
        if (cleared) this.publishQueue(room.id);
        return updated;
      },
    });
    this.proposals = new WorkProposals(store, this.delivery);
    this.organization = new Organization(this.turns, this.delivery, state, (id) => this.role(id), store, dataDir);
    this.terminal = new TerminalService({
      ...state, fileRoot: this.delivery.fileRoot.bind(this.delivery),
    }, this.maintenance, dataDir);
    this.projection = new RoomProjection(this);
  }

  isClosing(): boolean { return this.closing; }
  markClosing(): void { this.closing = true; }
  isQueuesReady(): boolean { return this.queuesReady; }
  markQueuesReady(): void { this.queuesReady = true; }

  subscribe(listener: (event: WsEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  broadcast(type: WsEnvelope["type"], payload: unknown): void {
    const envelope: WsEnvelope = { type, roomId: "", seq: 0, ts: Date.now(), payload };
    for (const listener of this.listeners) listener(envelope);
  }

  getRoom(id: string): RoomRecord {
    const room = this.store.rooms.getRoom(id);
    if (!room) throw new HttpError(404, "Room not found");
    if (!this.store.workspaces.getWorkspace(room.workspaceId)) throw new HttpError(404, "Workspace not found");
    return room;
  }

  workspace(id: string) {
    const workspace = this.store.workspaces.getWorkspace(id);
    if (!workspace) throw new HttpError(404, "Workspace not found");
    return workspace;
  }

  project(room: RoomRecord) {
    const workspace = this.workspace(room.workspaceId);
    const projects = workspace.projects ?? [];
    const root = room.projectRoot ?? projects[0]?.repoRoot ?? workspace.repoRoot;
    return projects.find(({ repoRoot }) => repoRoot === root) ??
      projects[0] ?? { repoRoot: workspace.repoRoot, name: workspace.name, defaultBranch: workspace.defaultBranch,
        createdAt: workspace.createdAt, position: 0, settings: workspace.settings };
  }

  projectWorkspace(room: RoomRecord): WorkspaceRecord {
    const workspace = this.workspace(room.workspaceId);
    const project = this.project(room);
    return { ...workspace, name: project.name, repoRoot: project.repoRoot, defaultBranch: project.defaultBranch,
      settings: project.settings, projects: workspace.projects ?? [project] };
  }

  role(id: string): RoleProfile {
    if (this.changingRoles.has(id)) conflict("This role is changing its ACP configuration");
    const role = this.store.roles.getRole(id);
    if (!role) throw new HttpError(404, "Role not found");
    return role;
  }

  roomJobs(roomId: string): Job[] {
    const main = this.jobs.get(roomId);
    return [...(main ? [main] : []), ...(this.sideJobs.get(roomId) ?? [])];
  }

  job(id: string): Job | undefined {
    return this.roomJobs(id)[0];
  }

  roleAssigned(roleId: string): boolean {
    return [...this.jobs.values(), ...[...this.sideJobs.values()].flatMap((jobs) => [...jobs])]
      .some((job) => job.roleIds.has(roleId));
  }

  active(job: Job, epoch?: number): boolean {
    if (job.controller.signal.aborted) return false;
    // Direct turns have their own lifetime. Room Stop still revokes each of them.
    if (job.side) return this.sideJobs.get(job.roomId)?.has(job) === true;
    return job.epoch === (epoch ?? this.getRoom(job.roomId).taskState.mandateEpoch);
  }

  current(job: Job): RoomRecord {
    if (!this.active(job)) throw new Error("Room authorization was revoked");
    return this.getRoom(job.roomId);
  }

  runCommand<T>(roomId: string, command: () => T | Promise<T>): Promise<T> { return this.queue.run(roomId, command); }

  blocksWork(room: RoomRecord): boolean {
    return this.roomJobs(room.id).some(job => !job.readOnlySide || job.roleIds.has(room.taskState.team!.astraRoleId));
  }

  emit(roomId: string, type: WsEnvelope["type"], payload: unknown): void {
    const seq = (this.sequences.get(roomId) ?? 0) + 1;
    this.sequences.set(roomId, seq);
    const event = { roomId, type, payload, seq, ts: Date.now() };
    for (const listener of this.listeners) listener(event);
  }

  persistEvent(room: RoomRecord, input: RoomEventInput): RoomEvent {
    const org = room.taskState.organization;
    const metadata = input.payload as { sideDiscussion?: boolean } | undefined;
    const progress = org && !metadata?.sideDiscussion && (input.kind === "agent_silent" || input.kind === "agent_message");
    const event = this.store.roomEvents.appendEvent(room, progress ? { ...input, payload: { ...metadata, audience: "progress" } } : input);
    // 普通对话走历史索引。只有已接受的技术结果才额外收录为项目结论，并保留版本与限制。
    if (event.kind === "technical_result" && event.contentText) {
      const result = org?.engineering?.result;
      const rawText = [org?.request, event.contentText, result?.commit, ...result?.limitations ?? []].filter(Boolean).join("\n");
      if (!sensitive(room.title + rawText)) this.store.memory.indexMemory({ workspaceId: room.workspaceId, roomId: room.id,
        sourceEventId: event.id, sourceKind: "conclusion", title: "工程结果 · " + room.title, rawText });
    }
    return event;
  }

  append(room: RoomRecord, input: RoomEventInput, conclusion = false): RoomEvent {
    // 主角色有时只返回带选项的长答复。复用该答复作为候选，不能替用户选或开工。
    const reply = input.payload as { leadReply?: boolean; action?: string; externalHistory?: boolean; requestEventId?: number } | undefined;
    const current = room.taskState.mainline?.proposal;
    const options = conclusion && input.kind === "agent_message" && reply?.leadReply && !reply.action && !reply.externalHistory &&
      !hasUnfinishedTask(room.taskState) && current?.status !== "open" && reply.requestEventId &&
      reply.requestEventId > (room.taskState.proposalsClearedThrough ?? 0) && !sensitive(input.contentText ?? "") &&
      extractProposalOptions(input.contentText ?? "");
    let event: RoomEvent;
    if (options) {
      event = this.appendWithState(room, room.status, input, answer => ({
        mainline: recordMainlineProposal(room.taskState.mainline, answer, { options, requestEventId: reply.requestEventId }).mainline,
      })).event;
    } else {
      event = this.store.transaction(() => this.persistEvent(room, input));
      this.emit(room.id, "event.appended", event);
    }
    if (conclusion && event.kind === "agent_message") this.retention.onReply(room, event);
    return event;
  }

  /** Append a public event and persist its room-level state (for example the mainline anchor) atomically. */
  appendWithState(room: RoomRecord, status: RoomStatus, eventInput: RoomEventInput,
    patch: (event: RoomEvent) => Partial<TaskState>) {
    let event!: RoomEvent;
    let updated!: RoomRecord;
    this.store.transaction(() => {
      event = this.store.roomEvents.appendEvent(room, eventInput);
      updated = this.updatedRoom(room, status, { ...room.taskState, ...patch(event) });
      this.store.rooms.updateRoom(updated);
    });
    this.publishState(updated);
    this.emit(room.id, "event.appended", event);
    this.scheduleDrain(room.id);
    return { event, room: updated };
  }

  change(room: RoomRecord, status: RoomStatus, patch: Partial<TaskState>, event?: RoomEventInput, persist?: () => void): RoomRecord {
    return this.saveState(room, status, { ...room.taskState, ...patch }, event, persist);
  }

  updatedRoom(room: RoomRecord, status: RoomStatus, taskState: TaskState): RoomRecord {
    const org = taskState.organization;
    const active = taskState.mainline?.authorization;
    if (org?.phase === "done" && active?.status === "active" && active.taskSourceEventId === taskState.taskSourceEventId) {
      taskState.mainline = setAuthorizationStatus(taskState.mainline, "completed", this.store.roomEvents.roomEventCursor(room.id));
    }
    if (executing.has(status) && org && org.phase !== "done") {
      const stage = org.engineering?.stage;
      if (stage === "implement") status = "coding";
      if (stage === "verify" || stage === "audit" || stage === "accept") status = "auditing";
    }
    taskState.inboxGroup = taskState.organization?.decision || ["paused", "interrupted_on_restart", "needs_check", "awaiting_approval"].includes(status) ? "decision"
      : status !== "idle" ? "running" : taskState.finalCommitSha && taskState.finalCommitSha !== taskState.deliveredTaskSha ? "merge" : "idle";
    return { ...room, status, taskState, updatedAt: Date.now() };
  }

  saveState(room: RoomRecord, status: RoomStatus, taskState: TaskState, event?: RoomEventInput, persist?: () => void): RoomRecord {
    const updated = this.updatedRoom(room, status, taskState);
    const recorded = this.store.transaction(() => {
      this.store.rooms.updateRoom(updated);
      persist?.();
      const events = event ? [this.persistEvent(updated, event)] : [];
      const result = taskState.organization?.engineering?.result;
      if (event?.kind === "technical_result" && result?.commit) {
        const { engineering, evidence } = taskState.organization!;
        events.push(this.persistEvent(updated, system("commit_created", result.commit, { summary: result.summary, tree: result.snapshot?.worktreeTree,
          testExitCode: evidence?.exitCode, command: evidence?.test, audit: engineering?.audit?.verdict, limitations: result.limitations,
          acceptanceRevision: engineering?.acceptanceRevision, taskSourceEventId: taskState.taskSourceEventId, audience: "progress" })));
      }
      const previousNodes = room.taskState.organization?.nodes;
      const nodes = taskState.organization?.nodes;
      if (nodes && nodes !== previousNodes) {
        const previous = new Map(previousNodes?.map((node) => [node.id, node]));
        for (const node of nodes) {
          const prior = previous.get(node.id);
          const payload = { nodeId: node.id, taskSourceEventId: taskState.taskSourceEventId };
          if (!prior && node.goal !== undefined) {
            events.push(this.store.roomEvents.appendEvent(updated, {
              kind: "agent_assigned", actorType: "system", actorId: node.roleId, contentText: node.goal,
              payload: { ...payload, parentId: node.parentId, tier: node.tier, ...(node.planItemKey && {
                planItemKey: node.planItemKey, writeScope: node.writeScope, dependsOn: node.dependsOn, rationale: node.rationale }) },
            }));
          }
          if (node.planItemKey && node.inputs && !prior?.inputs) {
            events.push(this.store.roomEvents.appendEvent(updated, {
              kind: "work_inputs_bound", actorType: "system", actorId: node.roleId, contentText: node.goal,
              payload: { ...payload, planItemKey: node.planItemKey, writeScope: node.writeScope, dependsOn: node.dependsOn, rationale: node.rationale,
                inputs: node.inputs, base: taskState.organization?.workerBatch?.base },
            }));
          }
          if (node.planItemKey && prior?.workerStage !== node.workerStage &&
              (node.workerStage === "merged" || node.workerStage === "conflict")) {
            events.push(this.store.roomEvents.appendEvent(updated, {
              kind: "work_progress", actorType: "system", actorId: node.roleId, contentText: node.goal,
              payload: { ...payload, stage: node.workerStage, planItemKey: node.planItemKey, audience: "progress" },
            }));
          }
          if (node.tier === "subagent" && node.commit && prior?.commit !== node.commit) {
            events.push(this.store.roomEvents.appendEvent(updated, {
              kind: "agent_artifact", actorType: "system", actorId: node.roleId, payload: { ...payload, commit: node.commit, turnId: node.completionTurnId },
            }));
          }
        }
      }
      return events;
    });
    this.publishState(updated);
    for (const event of recorded) {
      this.emit(room.id, "event.appended", event);
      if (event.kind === "commit_created") this.retention.onVerifiedChange(updated, event);
    }
    this.scheduleDrain(room.id);
    return updated;
  }

  publishState(room: RoomRecord, archivedAt?: number | null): void {
    this.projection.publishState(room, archivedAt);
  }

  publishQueue(roomId: string) { return this.projection.publishQueue(roomId); }

  available(room: RoomRecord): void {
    if (this.closing || this.maintenance.has(room.id) || room.taskState.processCheck ||
        room.status === "stopping" || room.status === "needs_check") conflict("Room is waiting for process or Git verification");
    if (this.previousProcessIds(room).length) conflict("The previous daemon's processes are still shutting down");
  }

  releaseMaintenance(roomId: string): void {
    this.maintenance.delete(roomId);
    this.scheduleDrain(roomId);
  }

  previousProcessIds(room: RoomRecord): number[] {
    return (room.taskState.ownedProcessIds ?? []).filter((pid) => !this.turns.owns(room.id, pid) && processIdMayBeActive(pid));
  }

  roomBusy(room: RoomRecord): boolean {
    return this.roomJobs(room.id).some(job => this.active(job, room.taskState.mandateEpoch)) ||
      this.store.queue.queueItems(room.id).length > 0 || this.terminal.state(room.id)?.status === "running" ||
      this.maintenance.has(room.id) || this.turns.hasUnverifiedProcess(room.id) || this.previousProcessIds(room).length > 0 ||
      !!room.taskState.processCheck || room.status === "stopping" || room.status === "needs_check";
  }

  requireRoomIdle(room: RoomRecord, busyMessage: string): void {
    if (this.closing || this.maintenance.has(room.id) || room.status === "stopping") conflict("Room maintenance is in progress");
    if (this.roomJobs(room.id).length) conflict(busyMessage);
  }

  // Queue ownership, the human event and its resumable state must move together.
  recordMessage(room: RoomRecord, input: MessageInput, payload: object, nextState: (id: number) => RoomRecord,
    queuedId?: string, onRecord?: () => void, { decision, authorization }: { decision?: DecisionCard; authorization?: CheckedAuthorization } = {}) {
    const accepted = this.store.transaction(() => {
      if (queuedId !== undefined && !this.store.queue.deleteQueuedMessages(room.id, queuedId)) return;
      const event = this.store.roomEvents.appendEvent(room, authorization
        ? system("work_progress", "条件核对通过，复用原授权开工。", { ...payload, stage: "conditional_authorized",
            requestEventId: authorization.eventId, taskSourceEventId: authorization.eventId, conditionCheckEventId: authorization.checkEventId })
        : { kind: "human_message", actorType: "human", actorId: "operator", contentText: input.text, payload });
      const next = nextState(authorization?.eventId ?? event.id);
      if (next !== room) this.store.rooms.updateRoom(next);
      const card = decision && this.store.roomEvents.appendEvent(next, system("decision_requested", decision.question,
        { ...decision, taskSourceEventId: next.taskState.taskSourceEventId }));
      writeReceipt(this.store, room.id, input, event);
      return { event, next, card };
    });
    if (!accepted) return;
    onRecord?.();
    if (queuedId !== undefined) this.publishQueue(room.id);
    this.emit(room.id, "event.appended", accepted.event);
    if (accepted.card) this.emit(room.id, "event.appended", accepted.card);
    return accepted;
  }

  begin(room: RoomRecord, work: (job: Job) => Promise<void>, roleIds: string[], sourceEventId?: number, side = false) {
    if (!side && this.jobs.has(room.id)) conflict("A room turn is already running");
    const job: Job = {
      roomId: room.id, sourceEventId, side, epoch: room.taskState.mandateEpoch, controller: new AbortController(), roleIds: new Set(roleIds),
      agents: new Map(), liveTurns: new Map(), unverified: false, finished: Promise.resolve(),
    };
    if (side) {
      const ongoing = this.sideJobs.get(room.id) ?? new Set<Job>();
      ongoing.add(job);
      this.sideJobs.set(room.id, ongoing);
    } else this.jobs.set(room.id, job);
    this.publishState(room);
    job.finished = Promise.resolve().then(async () => {
      try {
        await work(job);
      } finally {
        if (job.unverified) throw new ProcessExitUnconfirmedError("Could not verify a room process exited");
      }
    }).catch(async (error: unknown) => {
      const outcome = await this.queue.run(job.roomId, () => {
        const current = this.getRoom(job.roomId);
        const active = this.active(job, current.taskState.mandateEpoch);
        if (job.side) {
          if (error instanceof ProcessExitUnconfirmedError) {
            if (active) this.failSideProcess(current, error);
            return { rethrow: true };
          }
          if (active && !(error instanceof TurnCancelledError)) {
            this.append(current, system("paused", "Direct conversation ended: " + errorMessage(error), { sideDiscussion: true }));
          }
          return { rethrow: false };
        }
        if (!active) {
          this.append(current, { ...system("stopped", "Old turn ended after authorization was revoked"), mandateEpoch: job.epoch });
          return { rethrow: error instanceof ProcessExitUnconfirmedError };
        }
        const unverified = error instanceof ProcessExitUnconfirmedError || error instanceof WorkspaceProvisioningError;
        const provider = error instanceof AcpProviderError;
        const blocked = provider && error.kind === "quota_exhausted";
        this.change(current, unverified ? "needs_check" : blocked ? "awaiting_approval" : "paused", {
          pauseReason: errorMessage(error),
          ...processFailureState(current, error),
          ...(job.protectionFailed && job.created && { ...taskLocation(job.created), setup: { status: "failed", detail: errorMessage(error) } }),
        }, system(blocked ? "quota_exhausted" : "paused", errorMessage(error),
          error instanceof AcpConfigurationError ? { configOptions: error.configOptions } : undefined));
        return { rethrow: false };
      });
      if (outcome.rethrow) throw error;
    }).finally(async () => {
      await this.queue.run(job.roomId, () => {
        if (job.side) {
          const ongoing = this.sideJobs.get(room.id);
          ongoing?.delete(job);
          if (!ongoing?.size) this.sideJobs.delete(room.id);
        } else if (this.jobs.get(room.id) === job) this.jobs.delete(room.id);
        const current = this.store.rooms.getRoom(room.id);
        if (current && job.side && !this.roomJobs(room.id).length && current.status === "discussing") this.change(current, "idle", {});
        else if (current) this.publishState(current);
      });
      this.scheduleDrain(job.roomId);
    });
    void job.finished.catch(() => {});
    return job.finished;
  }

  private async drain(job: Job): Promise<void> {
    this.turns.signalRevocation(job);
    const results = await Promise.all([...job.agents.values()].map((agent) => this.turns.cancelAgent(agent)));
    const outcome = await Promise.allSettled([job.finished]);
    if (results.some(({ verifiedExited }) => !verifiedExited) || job.unverified || outcome[0]?.status === "rejected") {
      throw new ProcessExitUnconfirmedError("Could not verify all room processes exited");
    }
  }

  // 旁聊进程未确认退出时，在同一房间命令内失效并发主任务授权，避免其后续状态覆盖 needs_check。
  private failSideProcess(room: RoomRecord, error: ProcessExitUnconfirmedError): void {
    const main = this.jobs.get(room.id);
    const revokeMain = !!main && this.active(main, room.taskState.mandateEpoch);
    const gated = room.status === "needs_check" && !!room.taskState.processCheck;
    if (!gated || revokeMain) {
      const invalidation: Partial<TaskState> = revokeMain ? {
        mandateEpoch: room.taskState.mandateEpoch + 1,
        organization: interruptOrganization(room.taskState.organization),
        ...(room.taskState.setup?.status === "running" && { setup: { status: "interrupted" as const, detail: errorMessage(error) } }),
      } : {};
      if (gated) this.change(room, "needs_check", invalidation);
      else this.change(room, "needs_check", {
        ...invalidation, pauseReason: errorMessage(error), ...processFailureState(room, error),
      }, system("paused", errorMessage(error)));
    }
    if (revokeMain) for (const candidate of this.roomJobs(room.id)) this.turns.signalRevocation(candidate);
  }

  private applyBackgroundFailure(room: RoomRecord, error: unknown): void {
    const unverified = error instanceof ProcessExitUnconfirmedError || error instanceof WorkspaceProvisioningError;
    if (room.status === "needs_check" && room.taskState.processCheck) return;
    this.change(room, unverified ? "needs_check" : "paused", {
      pauseReason: errorMessage(error),
      ...processFailureState(room, error),
    }, system("paused", errorMessage(error)));
  }

  async backgroundFailure(roomId: string, error: unknown): Promise<void> {
    await this.queue.run(roomId, () => this.applyBackgroundFailure(this.getRoom(roomId), error));
  }

  revoke(room: RoomRecord, reason: string, operatorStop: boolean, persist?: () => void): RoomRecord {
    const mainline = blockPending(room.taskState.mainline, this.store.roomEvents.roomEventCursor(room.id));
    const updated = this.change(room, "stopping", {
      mandateEpoch: room.taskState.mandateEpoch + 1, pauseReason: reason, stoppedSnapshot: undefined,
      ...(mainline && { mainline }),
      organization: interruptOrganization(room.taskState.organization),
      ...(room.taskState.setup?.status === "running" && { setup: { status: "interrupted", detail: reason } }),
    }, system("stopped", reason), persist);
    for (const job of this.roomJobs(room.id)) this.turns.signalRevocation(job, operatorStop);
    return updated;
  }

  async seal(roomId: string, job: Job | undefined, reason: string, target?: LiveAgent,
    status: "idle" | "paused" = "paused", preserveDirect = false): Promise<RoomRecord> {
    const writerWasActive = job && (target?.writesTask || [...job.agents.values()].some((agent) => agent.writesTask));
    const active = this.roomJobs(roomId).filter((candidate) => !preserveDirect || !candidate.side);
    if (job && !active.includes(job)) active.push(job);
    await Promise.all(active.map((candidate) => this.drain(candidate)));
    await this.turns.retirePool((key) => key.roomId === roomId && (!preserveDirect || key.tier !== "direct" && key.tier !== "subagent"));
    // Steering has already checked the revoked job and its leases. A direct turn may be retiring normally.
    if (!preserveDirect && this.turns.hasUnverifiedProcess(roomId)) throw new ProcessExitUnconfirmedError("An owned process is still alive");
    const room = this.getRoom(roomId);
    const location = !room.taskState.worktreePath && job?.created ? taskLocation(job.created) : {};
    const state = { ...room.taskState, ...location };
    if (job?.protectionFailed) throw new WorkspaceProvisioningError();
    if ((preserveDirect ? this.previousProcessIds(room).length : state.ownedProcessIds?.some(processIdMayBeActive))) {
      throw new ProcessExitUnconfirmedError("An owned process is still alive");
    }
    const organization = await this.reconcileWorkers(room, state.organization, true);
    const stoppedSnapshot = await this.delivery.taskSnapshot(state.worktreePath);
    const writer = state.organization?.nodes.findLast((node) => node.worktree === state.worktreePath && node.status === "stopped");
    if (writerWasActive && job && writer && stoppedSnapshot) {
      await this.delivery.captureStoppedCheckpoint({ ...room, taskState: state }, writer.roleId, stoppedSnapshot, job.epoch).catch(async (error: unknown) => {
        await this.queue.run(roomId, () => {
          this.append(this.getRoom(roomId), system("stopped", "Could not capture the stopped writer checkpoint: " + errorMessage(error)));
        });
      });
    }
    const sealed = await this.queue.run(roomId, () => {
      const current = this.getRoom(roomId);
      if (preserveDirect && current.taskState.processCheck) throw new ProcessExitUnconfirmedError(processCheckReason(this.previousProcessIds(current)));
      return this.change(current, preserveDirect ? "stopping" : status, {
        ...location, organization, stoppedSnapshot, pauseReason: status === "paused" ? reason : undefined,
        ...(!preserveDirect && { ownedProcessIds: undefined }),
        ...(state.setup === undefined && job?.created && job.setupRequested && { setup: { status: "interrupted", detail: reason } }),
      }, status === "paused" && !preserveDirect ? system("paused", reason, stoppedSnapshot) : undefined,
      () => { this.retireSessions(roomId, preserveDirect); });
    });
    if (state.worktreePath && state.baseCommitSha && stoppedSnapshot) {
      const changes = await diff(state.worktreePath, state.baseCommitSha, stoppedSnapshot).catch(async (error: unknown) => {
        if (!preserveDirect) throw error;
        await this.queue.run(roomId, () => {
          this.append(this.getRoom(roomId), system("stopped", "纠偏后未能刷新 Diff：" + errorMessage(error)));
        });
      });
      if (changes) this.emit(roomId, "diff.updated", changes);
    }
    return sealed;
  }

  async finishStop(roomId: string, job: Job | undefined, reason: string, status: "idle" | "paused" = "paused"): Promise<RoomRecord> {
    try {
      return await this.seal(roomId, job, reason, undefined, status);
    } catch (error) {
      await this.backgroundFailure(roomId, error);
      return this.getRoom(roomId);
    }
  }

  async reconcileWorkers(room: RoomRecord, organization: TaskState["organization"], inspectParent: boolean) {
    if (!organization?.workerBatch) return organization;
    try {
      return await this.organization.reconcileWorkers(room, organization, inspectParent);
    } catch (error) {
      console.warn(`Could not reconcile workers for room ${room.id}: ${errorMessage(error)}`);
      return organization;
    }
  }

  interruptedWriteDecision(room: RoomRecord): DecisionCard | undefined {
    const org = room.taskState.organization!;
    if (org.engineering?.result || org.engineering?.publishing || org.phase !== "astra") return;
    const unknown = this.store.roomEvents.unconfirmedWrites(room.id, room.taskState.taskSourceEventId!, org.reconciledThroughEventId ?? 0)
      .filter(result => !org.nodes.some(node => node.id === result.nodeId && node.commit));
    if (!unknown.length) return;
    return { kind: "functional", id: randomUUID(),
      question: "上次写入中断，未收到执行回执。请核对保留的工作树或外部动作；确认后只续做缺少的部分。记录：" + unknown.map(r => "#" + r.id).join("、"),
      options: [{ id: "reconciled", label: "已核对，按现有结果续做" }] };
  }

  restartOrganization(room: RoomRecord, patch: Partial<NonNullable<TaskState["organization"]>>, event?: RoomEventInput, selectTeam = false): RoomRecord {
    const next = this.change(room, "discussing", { mandateEpoch: room.taskState.mandateEpoch + 1, pauseReason: undefined,
      ...(selectTeam && { conversation: null }), organization: { ...room.taskState.organization!, ...patch } }, event);
    const owner = this.projection.organizationRole(next);
    this.begin(next, (job) => this.organization.run(job), owner ? [owner] : [], next.taskState.taskSourceEventId);
    return next;
  }

  retireSessions(roomId: string, preserveDirect = false): void {
    const directRoles = new Set(preserveDirect ? [...(this.sideJobs.get(roomId) ?? [])].flatMap((job) => [...job.roleIds]) : []);
    for (const session of this.store.sessions.listRoomRoleSessions(roomId)) {
      if (session.sessionStatus === "running" && !directRoles.has(session.roleId)) {
        this.store.sessions.putRoomRoleSession({ ...session, sessionStatus: "interrupted", updatedAt: Date.now() });
      }
    }
  }
}
