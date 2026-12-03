import { randomUUID } from "node:crypto";
import { allowsHandoffEdits, findRoleMentions, requestsHandoffEdit, heldWriterTarget, leaderExecutionForbidden, normalizeRoleHandle, resolveMessageRoutePreview, resolveMessageTaskRoles,
  type ApprovalScope, type CommandSpec, type ContinueTarget, type DeleteResult, type DiffSourceKind, type GitSnapshot, type MessageMedia,
  type MessageRoutePreview, type PendingPlan, type PlanApproval, type RoleProfile, type RoomStatus, type RoomUpdateInput,
  type RoomFileReference, type RoomFileSource, type RoomQueueItem, type StopTurnResult, type TaskState, type WorkspaceSettingsUpdate, type WsEnvelope } from "@myharness/shared";
import { AcpConfigurationError, AcpProviderError } from "../acp/acp-client.js";
import { currentHead, diff, GitConflictError, inspectRepository } from "../git/git-guard.js";
import type { DeliveryHeads } from "../git/delivery.js";
import { processTreeIsAlive, ProcessExitUnconfirmedError } from "../process/process-supervisor.js";
import { AttachmentStore, attachmentIdPattern } from "../storage/attachments.js";
import { MemoryProfiles } from "../storage/memory-profiles.js";
import type { MemoryItemInput, RoomEvent, RoomEventInput, RoomRecord, Store } from "../storage/store.js";
import type { McpBridge } from "../transport/mcp-bridge.js";
import { roomFileError, validateRoomFileReference } from "../transport/room-files.js";
import { HttpError, type MessageInput, type OverrideInput, type PlanInput, type RoleInput } from "./inputs.js";
import { formatTeamRoster, runLeaderOrchestration, type LeaderAction } from "./leader-orchestrator.js";
import { DeliveryService, taskLocation, WorkspaceProvisioningError } from "./delivery-service.js";
import { acpConfig, acpConfigKeys, TurnCancelledError, TurnRunner, type Job, type LiveAgent, type TurnOptions } from "./turn-runner.js";
import { conflict, errorMessage, pendingPlan, system } from "./room-state.js";
import { TerminalService } from "./terminal-service.js";

export { composeRolePrompt } from "./turn-runner.js";

interface Coordination {
  lead: RoleProfile;
  reviewers: RoleProfile[];
  delivery?: { author: RoleProfile; auditor: RoleProfile };
}

type MessageResult = RoomEvent | { queued: true; item: RoomQueueItem };
type QueuedMessage = { item: RoomQueueItem; input: MessageInput };
const maximumQueueSize = 16;
const maximumQueuedImageBytes = 24 * 1024 * 1024;
const interrupted = new Set<RoomStatus>(["discussing", "coding", "auditing", "stopping", "awaiting_approval"]);
const mentions = (text: string) => [...new Set(findRoleMentions(text).map(({ handle }) => handle))];
export class RoomRuntime {
  private readonly jobs = new Map<string, Job>();
  private readonly sideJobs = new Map<string, Set<Job>>();
  private readonly pendingMessages = new Map<string, QueuedMessage[]>();
  private readonly drainingQueues = new Map<string, boolean>();
  private readonly maintenance = new Set<string>();
  private readonly changingRoles = new Set<string>();
  private readonly listeners = new Set<(event: WsEnvelope) => void>();
  private readonly sequences = new Map<string, number>();
  private readonly attachments: AttachmentStore;
  readonly memoryProfiles: MemoryProfiles;
  readonly delivery: DeliveryService;
  readonly terminal: TerminalService;
  private readonly turns: TurnRunner;
  private closing = false;

  constructor(readonly store: Store, dataDir: string, mcp: McpBridge) {
    this.attachments = new AttachmentStore(dataDir);
    this.memoryProfiles = new MemoryProfiles(store, dataDir);
    const state = {
      getRoom: (id: string) => this.getRoom(id),
      workspace: (id: string) => this.workspace(id),
      job: (id: string) => this.roomJobs(id)[0],
      active: (job: Job) => this.active(job),
      current: (job: Job) => this.current(job),
      available: (room: RoomRecord) => this.available(room),
      change: this.change.bind(this),
      append: this.append.bind(this),
      emit: this.emit.bind(this),
    };
    this.turns = new TurnRunner(store, dataDir, mcp, this.attachments, this.memoryProfiles, {
      ...state,
      role: (id) => this.role(id),
      seq: (id) => this.sequences.get(id) ?? 0,
      getMemorySource: this.getMemorySource.bind(this),
      backgroundFailure: this.backgroundFailure.bind(this),
      waitForRole: (job, roleId) => this.waitForSideRole(job, roleId),
      jobForProcess: (roomId, pid) => this.roomJobs(roomId).find((job) =>
        [...job.agents.values()].some((agent) => agent.client.pid === pid)),
      runExperiment: (...args) => this.delivery.runExperiment(...args),
    });
    this.delivery = new DeliveryService(store, dataDir, this.turns, this.maintenance, {
      ...state,
      closing: () => this.closing,
      resetState: (room, state) => this.saveState(room, "idle", state, undefined, () => store.supersedePlan(room.id)),
      queueControllerHandoff: this.queueControllerHandoff.bind(this),
      runHandoffs: this.runHandoffs.bind(this),
    });
    this.terminal = new TerminalService({
      ...state, fileRoot: this.fileRoot.bind(this),
    }, this.maintenance);
  }

  subscribe(listener: (event: WsEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getRoom(id: string): RoomRecord {
    const room = this.store.getRoom(id);
    if (!room) throw new HttpError(404, "Room not found");
    return room;
  }

  undoMemoryWrite(roomId: string, eventId: number): { undone: true } {
    const event = this.memoryProfiles.undo(this.getRoom(roomId), eventId);
    this.emit(roomId, "event.appended", event);
    return { undone: true };
  }

  private workspace(id: string) {
    const workspace = this.store.getWorkspace(id);
    if (!workspace) throw new HttpError(404, "Workspace not found");
    return workspace;
  }

  private role(id: string): RoleProfile {
    if (this.changingRoles.has(id)) conflict("This role is changing its ACP configuration");
    const role = this.store.getRole(id);
    if (!role) throw new HttpError(404, "Role not found");
    return role;
  }

  async registerWorkspace(input: { name: string; repoRoot: string }) {
    const repository = await inspectRepository(input.repoRoot).catch((error: unknown) => {
      throw new HttpError(400, errorMessage(error));
    });
    const workspace = { ...repository, name: input.name, id: randomUUID(), createdAt: Date.now() };
    if (this.store.listWorkspaces().some(({ repoRoot }) => repoRoot === workspace.repoRoot)) {
      conflict("That Git repository is already registered");
    }
    this.store.putWorkspace(workspace);
    return workspace;
  }

  updateWorkspace(id: string, patch: WorkspaceSettingsUpdate) {
    const workspace = this.workspace(id);
    const settings = { ...workspace.settings };
    if (patch.symlinkFiles !== undefined) settings.symlinkFiles = patch.symlinkFiles;
    if (patch.setupCommand !== undefined) settings.setupCommand = patch.setupCommand ?? undefined;
    if (patch.opener !== undefined) settings.opener = patch.opener;
    const updated = { ...workspace, settings };
    this.store.putWorkspace(updated);
    return updated;
  }

  async putRole(input: RoleInput, roleId?: string): Promise<RoleProfile> {
    const previous = roleId ? this.role(roleId) : undefined;
    const defaultAccess = input.defaultAccess ?? previous?.defaultAccess ?? "discuss";
    const isolateHostPlugins = input.isolateHostPlugins ?? previous?.isolateHostPlugins;
    const resetsAcpDefault = previous && acpConfigKeys.some((key) => previous[key] !== undefined && input[key] === undefined);
    const changed = previous && (
      previous.handle !== input.handle || previous.displayName !== input.displayName || previous.rolePrompt !== input.rolePrompt ||
      previous.acpCommand !== input.acpCommand ||
      !!previous.isolateHostPlugins !== !!isolateHostPlugins ||
      previous.defaultAccess !== defaultAccess || JSON.stringify(previous.acpArgs) !== JSON.stringify(input.acpArgs) || resetsAcpDefault
    );
    const avatar = input.avatar === null ? undefined : input.avatar ?? previous?.avatar;
    const role = { ...input, avatar, defaultAccess, isolateHostPlugins, id: roleId ?? randomUUID(),
      profileVersion: (previous?.profileVersion ?? 1) + (changed ? 1 : 0) };
    const save = () => {
      if (this.store.listRoles().some((item) => item.handle === input.handle && item.id !== roleId)) conflict("Role handle already exists");
      this.store.putRole(role);
    };
    if (roleId && (changed || acpConfigKeys.some((key) => previous?.[key] !== role[key]))) {
      await this.changeRole(roleId, save);
    } else save();
    return role;
  }

  private async changeRole(roleId: string, apply: () => void): Promise<void> {
    if (this.changingRoles.has(roleId)) conflict("This role is changing its ACP configuration");
    if (this.roleAssigned(roleId)) conflict("Stop the role's active turns before changing its ACP configuration");
    this.changingRoles.add(roleId);
    try {
      await this.turns.retirePool((key) => key.roleId === roleId);
      apply();
    } finally {
      this.changingRoles.delete(roleId);
    }
  }

  createRoom(workspaceId: string, title: string): RoomRecord {
    this.workspace(workspaceId);
    const id = randomUUID();
    const now = Date.now();
    const room: RoomRecord = {
      id, workspaceId, title, status: "idle", createdAt: now, updatedAt: now,
      taskState: { roomId: id, mandateEpoch: 0, activePlanVersion: 0, activePlanSummary: "", consecutiveStallCount: 0, toolPolicy: "full_auto" },
    };
    this.store.createRoom(room);
    return room;
  }

  updateRoom(roomId: string, input: RoomUpdateInput): RoomRecord {
    const room = this.getRoom(roomId);
    if (this.maintenance.has(roomId)) conflict("Room is waiting for Git cleanup");
    const state = room.taskState;
    const leaderRoleId = input.leaderRoleId === undefined ? state.leaderRoleId : input.leaderRoleId ?? undefined;
    const leaderChanged = leaderRoleId !== state.leaderRoleId;
    const leaderAutoApprove = leaderRoleId ? input.leaderAutoApprove ?? (!leaderChanged && state.leaderAutoApprove === true) : undefined;
    const leadershipChanged = leaderChanged || leaderAutoApprove !== state.leaderAutoApprove;
    if (leadershipChanged && (this.roomJobs(roomId).length || pendingPlan(room))) conflict("Finish or stop the current plan before changing Leader settings");
    if (leaderChanged && leaderRoleId) this.role(leaderRoleId);
    const updated = {
      ...room, title: input.title ?? room.title, updatedAt: Date.now(),
      taskState: { ...state, leaderRoleId, leaderAutoApprove, toolPolicy: input.toolPolicy ?? state.toolPolicy },
    };
    this.store.updateRoom(updated);
    if (input.toolPolicy || leadershipChanged) {
      this.publishState(updated);
      if (input.toolPolicy === "auto_deny") this.turns.denyRoomApprovals(roomId, updated.taskState.mandateEpoch);
    }
    return this.getRoom(roomId);
  }

  async deleteRoom(roomId: string): Promise<DeleteResult> {
    const room = this.getRoom(roomId);
    if (this.roomJobs(roomId).length || this.maintenance.has(roomId) ||
      ["coding", "auditing", "discussing", "stopping", "needs_check"].includes(room.status)) {
      conflict("Room is active or its processes need verification");
    }
    this.maintenance.add(roomId);
    try {
      await this.turns.retirePool((key) => key.roomId === roomId);
      if (this.getRoom(roomId).taskState.ownedProcessIds?.some(processTreeIsAlive)) conflict("Room processes still need verification");
      await this.delivery.removeWorktrees(room);
      await this.attachments.deleteRoom(roomId);
      this.store.deleteRoom(roomId);
      this.pendingMessages.delete(roomId);
      this.terminal.forget(roomId);
      this.sequences.delete(roomId);
      return { id: roomId, deleted: true };
    } catch (error) {
      if (error instanceof GitConflictError) conflict(error.message);
      throw error;
    } finally {
      this.maintenance.delete(roomId);
    }
  }

  async deleteRole(roleId: string): Promise<DeleteResult> {
    this.role(roleId);
    if (this.roleAssigned(roleId) ||
      this.store.listRooms().some((room) => {
        const plan = pendingPlan(room);
        return room.taskState.leaderRoleId === roleId || plan && [plan.coordinatorRoleId, plan.writerRoleId, plan.auditRoleId].includes(roleId) ||
          !room.taskState.finalCommitSha && [room.taskState.writerRoleId, room.taskState.auditRoleId].includes(roleId);
      })) {
      conflict("Role is still assigned to a running or unfinished task");
    }
    await this.changeRole(roleId, () => this.store.deleteRole(roleId));
    return { id: roleId, deleted: true };
  }

  deliveryPreflight(roomId: string) { return this.delivery.deliveryPreflight(roomId); }
  deliver(roomId: string, heads: DeliveryHeads) { return this.delivery.deliver(roomId, heads); }
  managedWorktrees(workspaceId: string) { return this.delivery.managedWorktrees(workspaceId); }
  removeManagedWorktree(workspaceId: string, id: string, expectedHead: string, confirmDirty: boolean) {
    return this.delivery.removeManagedWorktree(workspaceId, id, expectedHead, confirmDirty);
  }
  openWorkspace(workspaceId: string, worktreeId?: string) { return this.delivery.openWorkspace(workspaceId, worktreeId); }
  fileRoot(roomId: string, source: RoomFileSource) { return this.delivery.fileRoot(roomId, source); }
  listBranches(workspaceId: string) { return this.delivery.listBranches(workspaceId); }
  inspectDiff(roomId: string, source: DiffSourceKind, ref?: string) { return this.delivery.inspectDiff(roomId, source, ref); }
  async resetTask(roomId: string) {
    const result = await this.delivery.resetTask(roomId);
    this.clearQueue(roomId);
    return result;
  }
  revertTurn(roomId: string, expected: GitSnapshot) { return this.delivery.revertTurn(roomId, expected); }
  resolveApproval(roomId: string, approvalId: string, decision: "allow" | "deny", scope?: ApprovalScope) {
    return this.turns.resolveApproval(roomId, approvalId, decision, scope);
  }
  retryTurn(roomId: string, turnId: string, trustGrantKey?: string) { return this.turns.retryTurn(roomId, turnId, trustGrantKey); }

  async validateFileReference(roomId: string, reference: RoomFileReference, signal?: AbortSignal): Promise<void> {
    try {
      const root = await this.fileRoot(roomId, reference.source);
      await validateRoomFileReference(root, reference.path, signal);
      signal?.throwIfAborted();
    } catch (error) {
      roomFileError(error);
    }
  }

  roomEvents(roomId: string, beforeId?: number, limit = 50) {
    this.getRoom(roomId);
    return this.store.roomEventPage(roomId, beforeId, limit);
  }

  async readRoom(roomId: string, includeDiff = true) {
    const room = this.getRoom(roomId);
    const openingDiff = includeDiff ? await this.delivery.taskDiff(room) : undefined;
    const latest = this.getRoom(roomId);
    const currentDiff = latest.taskState.worktreePath === room.taskState.worktreePath &&
      latest.taskState.baseCommitSha === room.taskState.baseCommitSha ? openingDiff : undefined;
    const jobs = this.roomJobs(roomId).filter((job) => job.epoch === latest.taskState.mandateEpoch);
    const page = this.store.roomEventPage(roomId, undefined, 60);
    return {
      ...latest, plan: this.store.getPlan(roomId), ...page,
      sessions: this.store.listRoomRoleSessions(roomId), diff: currentDiff,
      hasActiveJob: !!jobs.length, continueTarget: this.continueTarget(latest, !!jobs.length),
      activeRoleIds: this.activeRoles(latest, jobs), queue: this.queueItems(roomId),
      streamSeq: this.sequences.get(roomId) ?? 0,
      retryableTurnIds: jobs.flatMap((job) => [...job.retries.keys()]),
      liveTurns: jobs.flatMap((job) => [...job.liveTurns.values()]),
      pendingApprovals: this.turns.roomApprovals(roomId),
    };
  }

  importMemory(workspaceId: string, input: { title: string; text: string }) {
    this.workspace(workspaceId);
    return { id: this.store.indexMemory({ workspaceId, sourceKind: "imported", title: input.title, rawText: input.text }) };
  }

  searchMemory(workspaceId: string, query: string) {
    this.workspace(workspaceId);
    return this.store.searchMemory(workspaceId, query);
  }

  getMemorySource(workspaceId: string, eventId: number): RoomEvent {
    this.workspace(workspaceId);
    const event = this.store.getEvent(workspaceId, eventId);
    if (!event) throw new HttpError(404, "Source event not found");
    return event;
  }

  private emit(roomId: string, type: WsEnvelope["type"], payload: unknown): void {
    const seq = (this.sequences.get(roomId) ?? 0) + 1;
    this.sequences.set(roomId, seq);
    const event = { roomId, type, payload, seq, ts: Date.now() };
    for (const listener of this.listeners) listener(event);
  }

  private persistEvent(room: RoomRecord, input: RoomEventInput, conclusion = false): RoomEvent {
    const event = this.store.appendEvent(room, input);
    let memory: Pick<MemoryItemInput, "sourceKind" | "title" | "rawText"> | undefined;
    const text = event.contentText?.trim();
    const scope = room.taskState.activePlanSummary || room.title;
    if (event.kind === "audit_verdict" && text) {
      memory = { sourceKind: "audit", title: "审计 · " + room.title, rawText: text + "\n任务：" + scope };
    } else if (event.kind === "commit_created" && text) {
      const summary = (event.payload as { summary?: string } | undefined)?.summary;
      memory = { sourceKind: "conclusion", title: "交付 · " + room.title,
        rawText: [scope, summary, "本地提交 " + text].filter(Boolean).join("\n") };
    } else if (conclusion && event.kind === "agent_message" && text && text.length >= 16) {
      memory = { sourceKind: "conclusion", title: "讨论结论 · " + room.title, rawText: text };
    }
    if (memory) this.store.indexMemory({ ...memory, workspaceId: room.workspaceId, roomId: room.id, sourceEventId: event.id });
    return event;
  }

  private append(room: RoomRecord, input: RoomEventInput, conclusion = false): RoomEvent {
    const event = this.store.transaction(() => this.persistEvent(room, input, conclusion));
    this.emit(room.id, "event.appended", event);
    return event;
  }

  private change(room: RoomRecord, status: RoomStatus, patch: Partial<TaskState>, event?: RoomEventInput, persist?: () => void): RoomRecord {
    return this.saveState(room, status, { ...room.taskState, ...patch }, event, persist);
  }

  private saveState(room: RoomRecord, status: RoomStatus, taskState: TaskState, event?: RoomEventInput, persist?: () => void): RoomRecord {
    const updated = { ...room, status, taskState, updatedAt: Date.now() };
    const recorded = this.store.transaction(() => {
      this.store.updateRoom(updated);
      persist?.();
      return event && this.persistEvent(updated, event);
    });
    this.publishState(updated);
    if (recorded) this.emit(room.id, "event.appended", recorded);
    return updated;
  }

  private available(room: RoomRecord): void {
    if (this.closing || this.maintenance.has(room.id) || room.status === "stopping" || room.status === "needs_check") {
      conflict("Room is waiting for process or Git verification");
    }
    if (room.taskState.ownedProcessIds?.some((pid) => !this.turns.owns(room.id, pid) && processTreeIsAlive(pid)) && !this.roomJobs(room.id).length) {
      conflict("The previous daemon's processes are still shutting down");
    }
  }

  private taskRoles(
    authorHandle: string | undefined,
    auditHandle: string | undefined,
    previous: Pick<TaskState, "writerRoleId" | "auditRoleId">,
  ): [author: RoleProfile, auditor: RoleProfile] {
    const result = resolveMessageTaskRoles(this.store.listRoles(), authorHandle, auditHandle, previous);
    if ("kind" in result) throw new HttpError(result.status, result.message);
    return result;
  }

  private readonlyResume(room: RoomRecord): { source: RoomEvent; roleIds: string[] } | undefined {
    if (!["paused", "interrupted_on_restart", "awaiting_approval"].includes(room.status)) return;
    const checkpoint = room.taskState.discussionResume;
    if (checkpoint) {
      const source = this.store.getEvent(room.workspaceId, checkpoint.sourceEventId);
      if (source?.roomId === room.id && source.kind === "human_message" && source.contentText &&
        checkpoint.roleIds.length && checkpoint.roleIds.every((id) => this.store.getRole(id))) {
        return { source, roleIds: checkpoint.roleIds };
      }
      return;
    }

    // Older rooms stored the request only in their event stream.
    const held = heldWriterTarget(room);
    if (held && room.status !== "interrupted_on_restart") return;
    if (held) {
      const recovered = this.store.latestRestart(room.id)?.payload as { previousStatus?: RoomStatus } | undefined;
      if (recovered?.previousStatus !== "discussing") return;
    }
    const source = this.store.readonlyResumeSource(room.id);
    if (source?.kind !== "human_message" || !source.contentText) return;
    const input = source.payload as Partial<MessageInput> | undefined;
    const handles = input?.intent === "coordinate" && input.coordinatorHandle
      ? [input.coordinatorHandle, ...(input.targetHandles ?? [])]
      : input?.roleHandle ? [input.roleHandle] : mentions(source.contentText);
    const roles = this.store.listRoles();
    const resolved = handles.map((handle) => roles.find((role) => role.handle === normalizeRoleHandle(handle)));
    if (!resolved.length || resolved.some((role) => !role)) return;
    return { source, roleIds: resolved.map((role) => role!.id) };
  }

  private continueTarget(room: RoomRecord, active: boolean): ContinueTarget | undefined {
    if (active || pendingPlan(room)) return;
    const readonly = this.readonlyResume(room);
    if (readonly) return { roleIds: readonly.roleIds, action: "discuss" };
    const held = heldWriterTarget(room);
    return held && this.store.getRole(held.roleIds[0]!) && this.store.getRole(room.taskState.auditRoleId!) ? held : undefined;
  }

  private roomJobs(roomId: string): Job[] {
    const main = this.jobs.get(roomId);
    return [...(main ? [main] : []), ...(this.sideJobs.get(roomId) ?? [])];
  }

  private roleAssigned(roleId: string): boolean {
    return [...this.jobs.values(), ...[...this.sideJobs.values()].flatMap((jobs) => [...jobs])]
      .some((job) => job.roleIds.has(roleId));
  }

  private async waitForSideRole(job: Job, roleId: string): Promise<void> {
    if (job.side) return;
    const reserved = job.roleIds.has(roleId);
    job.roleIds.add(roleId);
    if (!reserved) this.publishState(this.current(job));
    const overlapping = [...(this.sideJobs.get(job.roomId) ?? [])].filter((side) => side.roleIds.has(roleId));
    if (overlapping.length) await Promise.all(overlapping.map((side) => side.finished));
  }

  private activeRoles(room: RoomRecord, jobs = this.roomJobs(room.id)): string[] {
    return [...new Set([...(room.taskState.activeWriterRoleId ? [room.taskState.activeWriterRoleId] : []),
      ...jobs.filter((job) => job.epoch === room.taskState.mandateEpoch).flatMap((job) => [...job.roleIds])])];
  }

  private publishState(room: RoomRecord): void {
    const jobs = this.roomJobs(room.id).filter((job) => job.epoch === room.taskState.mandateEpoch);
    const hasActiveJob = !!jobs.length || ["discussing", "coding", "auditing", "stopping"].includes(room.status);
    this.emit(room.id, "room.state_changed", {
      status: room.status, taskState: room.taskState, hasActiveJob,
      activeRoleIds: this.activeRoles(room, jobs), continueTarget: this.continueTarget(room, hasActiveJob),
    });
  }

  private preview(room: RoomRecord, input: MessageInput): MessageRoutePreview {
    const hasActiveJob = this.roomJobs(room.id).length > 0;
    return resolveMessageRoutePreview(input, { ...room, hasActiveJob, activeRoleIds: this.activeRoles(room),
      continueTarget: this.continueTarget(room, hasActiveJob) }, this.store.listRoles());
  }

  private queueItems(roomId: string): RoomQueueItem[] {
    return (this.pendingMessages.get(roomId) ?? []).map(({ item }) => item);
  }

  private updateQueue(roomId: string, messages: QueuedMessage[]): RoomQueueItem[] {
    if (messages.length) this.pendingMessages.set(roomId, messages);
    else this.pendingMessages.delete(roomId);
    const queue = messages.map(({ item }) => item);
    this.emit(roomId, "room.queue_changed", { queue });
    return queue;
  }

  private clearQueue(roomId: string): void {
    if (this.pendingMessages.has(roomId)) this.updateQueue(roomId, []);
  }

  cancelQueued(roomId: string, id?: string): { queue: RoomQueueItem[] } {
    this.getRoom(roomId);
    const entries = this.pendingMessages.get(roomId) ?? [];
    if (id !== undefined && !entries.some(({ item }) => item.id === id)) throw new HttpError(404, "Queued message not found");
    const queue = this.updateQueue(roomId, id === undefined ? [] : entries.filter(({ item }) => item.id !== id));
    this.drainQueue(roomId);
    return { queue };
  }

  private enqueue(roomId: string, input: MessageInput, roleIds: string[], previous?: RoomQueueItem): MessageResult {
    const prior = this.pendingMessages.get(roomId) ?? [];
    if (prior.length >= maximumQueueSize) conflict("Room message queue is full");
    const imageBytes = [input, ...prior.map((message) => message.input)].reduce((total, message) =>
      total + (message.attachments?.reduce((size, image) => size + image.data.length, 0) ?? 0), 0);
    if (imageBytes > maximumQueuedImageBytes) conflict("Queued images exceed the room queue limit");
    const item = previous ?? { id: randomUUID(), text: input.text, roleIds, createdAt: Date.now() };
    const entry = { item, input };
    this.updateQueue(roomId, previous ? [entry, ...prior] : [...prior, entry]);
    return { queued: true, item };
  }

  private drainQueue(roomId: string): void {
    if (this.closing || !this.pendingMessages.has(roomId)) return;
    if (this.drainingQueues.has(roomId)) {
      this.drainingQueues.set(roomId, true);
      return;
    }
    this.drainingQueues.set(roomId, false);
    void (async () => {
      for (let entry = this.pendingMessages.get(roomId)?.[0]; entry; entry = this.pendingMessages.get(roomId)?.[0]) {
        const room = this.store.getRoom(roomId);
        if (!room || this.closing || this.maintenance.has(roomId) || pendingPlan(room) ||
          ["stopping", "needs_check", "interrupted_on_restart"].includes(room.status) ||
          room.status === "awaiting_approval" && !this.jobs.has(roomId)) return;
        const route = this.preview(room, entry.input);
        if (route.kind === "queue" || room.status === "paused" && route.kind !== "side_discuss") return;
        this.updateQueue(roomId, this.pendingMessages.get(roomId)!.slice(1));
        try {
          if ("queued" in await this.sendMessage(roomId, entry.input, entry.item)) return;
        } catch (error) {
          const current = this.store.getRoom(roomId);
          if (current && current.taskState.mandateEpoch === room.taskState.mandateEpoch) {
            this.append(current, system("stopped", "Queued message could not be sent: " + errorMessage(error), { queueItemId: entry.item.id }));
          }
        }
      }
    })().finally(() => {
      const rerun = this.drainingQueues.get(roomId);
      this.drainingQueues.delete(roomId);
      if (rerun) this.drainQueue(roomId);
    }).catch(() => undefined);
  }

  private active(job: Job): boolean {
    return !job.controller.signal.aborted && this.getRoom(job.roomId).taskState.mandateEpoch === job.epoch;
  }

  private current(job: Job): RoomRecord {
    if (!this.active(job)) throw new Error("Room authorization was revoked");
    return this.getRoom(job.roomId);
  }

  private begin(room: RoomRecord, work: (job: Job) => Promise<void>, roleIds: string[], sourceEventId?: number, side = false): void {
    if (!side && this.roomJobs(room.id).length) conflict("A room turn is already running");
    const job: Job = {
      roomId: room.id, sourceEventId, side, epoch: room.taskState.mandateEpoch, controller: new AbortController(), roleIds: new Set(roleIds),
      handoffs: [], handoffRounds: 0, agents: new Map(), effects: new Set(), liveTurns: new Map(), retries: new Map(), unverified: false, finished: Promise.resolve(),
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
        if (job.handoffs.length && this.active(job) && !pendingPlan(this.current(job))) await this.runHandoffs(job);
      } finally {
        await Promise.allSettled(job.effects);
        if (job.unverified) throw new ProcessExitUnconfirmedError("Could not verify a room process exited");
      }
    }).catch((error: unknown) => {
      const current = this.getRoom(job.roomId);
      if (job.side) {
        if (this.active(job) && !(error instanceof TurnCancelledError)) {
          this.append(current, system("paused", "Read-only side discussion ended: " + errorMessage(error), { sideDiscussion: true }));
        }
        if (error instanceof ProcessExitUnconfirmedError) throw error;
        return;
      }
      if (!this.active(job)) {
        this.append(current, { ...system("stopped", "Old turn ended after authorization was revoked"), mandateEpoch: job.epoch });
        if (error instanceof ProcessExitUnconfirmedError) throw error;
        return;
      }
      const unverified = error instanceof ProcessExitUnconfirmedError || error instanceof WorkspaceProvisioningError;
      const provider = error instanceof AcpProviderError;
      const blocked = provider && error.kind === "quota_exhausted";
      this.change(current, unverified ? "needs_check" : blocked ? "awaiting_approval" : "paused", {
        activeWriterRoleId: undefined, pauseReason: errorMessage(error),
        ...(job.protectionFailed && job.created && { ...taskLocation(job.created), setup: { status: "failed", detail: errorMessage(error) } }),
      }, system(blocked ? "quota_exhausted" : "paused", errorMessage(error),
        error instanceof AcpConfigurationError ? { configOptions: error.configOptions } : undefined));
    }).finally(() => {
      if (job.side) {
        const ongoing = this.sideJobs.get(room.id);
        ongoing?.delete(job);
        if (!ongoing?.size) this.sideJobs.delete(room.id);
      } else if (this.jobs.get(room.id) === job) this.jobs.delete(room.id);
      const current = this.store.getRoom(room.id);
      if (current) this.publishState(current);
      this.drainQueue(room.id);
    });
    void job.finished.catch(() => {});
  }

  async readAttachment(roomId: string, id: string) {
    this.getRoom(roomId);
    const image = attachmentIdPattern.test(id) && this.store.getMessageImage(roomId, id);
    if (!image) throw new HttpError(404, "Image attachment not found");
    return { mimeType: image.mimeType, bytes: await this.attachments.read(roomId, image) };
  }

  private mediaEventId(event: RoomEvent): number | undefined {
    return event.kind === "human_message" ? event.id : (event.payload as { requestEventId?: number } | undefined)?.requestEventId;
  }

  async sendMessage(roomId: string, input: MessageInput, queued?: RoomQueueItem): Promise<MessageResult> {
    const { fileReferences, attachments, reviewTaskHead } = input;
    const opening = this.getRoom(roomId);
    this.available(opening);
    const route = this.preview(opening, input);
    if (route.kind === "invalid") throw new HttpError(route.status, route.message);
    if (route.kind === "queue") return this.enqueue(roomId, input, route.roleIds, queued);
    const dispatching = this.drainingQueues.has(roomId);
    const preserveOrder = dispatching || route.kind !== "side_discuss" && this.pendingMessages.has(roomId);
    if (!queued && preserveOrder && !["note", "interrupt", "stop_writer", "continue", "delegate_plan"].includes(route.kind)) {
      const roleIds = route.kind === "discuss" || route.kind === "side_discuss" ? route.roleIds :
        route.kind === "leader" ? [route.leaderRoleId] : route.kind === "start" ? [route.writerRoleId] :
        route.kind === "coordinate" ? [route.coordinatorRoleId, ...route.reviewerRoleIds] : [];
      return this.enqueue(roomId, input, roleIds);
    }
    if (!fileReferences?.length && !attachments?.length && !reviewTaskHead) return this.dispatchMessage(roomId, input, {}, undefined, queued);
    if (reviewTaskHead) {
      const root = await this.fileRoot(roomId, "task");
      if (await currentHead(root) !== reviewTaskHead) conflict("The task branch changed after review");
    }
    if (fileReferences) {
      for (const reference of fileReferences) await this.validateFileReference(roomId, reference);
    }
    const saved = await this.attachments.save(roomId, attachments ?? []);
    let recorded = false;
    try {
      const current = this.getRoom(roomId);
      if (current.taskState.mandateEpoch !== opening.taskState.mandateEpoch || current.taskState.worktreePath !== opening.taskState.worktreePath) {
        conflict("Room changed while preparing attachment or file references. Send the message again.");
      }
      const media = { ...(saved.length && { attachments: saved }), ...(fileReferences?.length && { fileReferences }) };
      return this.dispatchMessage(roomId, input, media, () => { recorded = true; }, queued);
    } finally {
      if (!recorded) await this.attachments.discard(roomId, saved);
    }
  }

  private dispatchMessage(roomId: string, input: MessageInput, media: MessageMedia, onRecord?: () => void, queued?: RoomQueueItem): MessageResult {
    const room = this.getRoom(roomId);
    this.available(room);
    const job = this.jobs.get(room.id);
    const state = room.taskState;
    const roles = this.store.listRoles();
    const route = this.preview(room, input);
    if (route.kind === "invalid") throw new HttpError(route.status, route.message);

    const record = (payload: Record<string, unknown> = {}) => {
      const event = this.append(room, {
        kind: "human_message", actorType: "human", actorId: "operator", contentText: input.text,
        payload: { roleHandle: input.roleHandle, experiment: input.experiment, ...payload, ...media },
      });
      onRecord?.();
      return event;
    };
    const hasMedia = !!(media.attachments?.length || media.fileReferences?.length);
    switch (route.kind) {
      case "queue":
        return this.enqueue(roomId, input, route.roleIds, queued);
      case "side_discuss": {
        const participants = route.roleIds.map((id) => this.role(id));
        const event = record({ intent: "side_discuss", roleIds: route.roleIds });
        const task = "Read-only side discussion. The active room task continues independently. Do not take over or delegate it.\n\n" + input.text;
        this.begin(room, async (job) => {
          const scene = await this.delivery.scene(this.current(job));
          const results = await Promise.allSettled(participants.map((role) => this.discussTurn(job, role, task, input.experiment, undefined, true,
            { readonlyScene: scene, skipEmptyRetry: true, explicitExperimentOnly: true })));
          const failure = results.find((result) => result.status === "rejected" && !(result.reason instanceof TurnCancelledError));
          if (failure?.status === "rejected") throw failure.reason;
        }, route.roleIds, event.id, true);
        return event;
      }
      case "note":
        return record();
      case "stop_writer": {
        const event = record({ intent: "stop_writer", roleHandle: this.role(route.writerRoleId).handle });
        const reason = "Writer stopped by operator";
        this.revoke(room, reason);
        void this.seal(roomId, job, reason).catch((error: unknown) => this.backgroundFailure(roomId, error));
        return event;
      }
      case "delegate_plan": {
        if (route.constraints.some(leaderExecutionForbidden)) conflict("The constraints prohibit a write task");
        const event = record();
        this.adoptPlan(roomId, { sourceEventId: route.sourceEventId, constraints: route.constraints }, "delegated");
        return event;
      }
      case "interrupt": {
        const reviewer = this.role(route.reviewerRoleId);
        const event = record({ intent: "interrupt", roleHandle: reviewer.handle, experiment: input.experiment ?? state.experiment });
        void this.interrupt(room, job!, reviewer, input, route.autoContinue, event.id).catch((error: unknown) => {
          this.backgroundFailure(room.id, error);
        });
        return event;
      }
      case "continue": {
        if (route.target.action === "code") {
          const author = this.role(state.writerRoleId!);
          const auditor = this.role(state.auditRoleId!);
          const event = record({ intent: "continue", roleHandle: author.handle, continueAction: "code" });
          this.launchWriter(room, author, auditor, input.text, hasMedia ? event.id : state.taskSourceEventId);
          return event;
        }
        const resume = this.readonlyResume(room);
        if (!resume?.source.contentText || !route.target.roleIds.every((id) => resume.roleIds.includes(id))) {
          conflict("No previous discussion to continue");
        }
        const previous = { ...(resume.source.payload as Omit<Partial<MessageInput>, "attachments" | "fileReferences">), text: resume.source.contentText };
        const participants = route.target.roleIds.map((id) => this.role(id));
        const previousLeader = resume.source.payload as { intent?: string; leaderRoleId?: string; requestedPlanApproval?: PlanApproval } | undefined;
        if (previousLeader?.intent === "leader") {
          if (previousLeader.leaderRoleId !== state.leaderRoleId || participants[0]?.id !== state.leaderRoleId) {
            conflict("The room Leader changed. Send a new request to the current Leader.");
          }
          const restored = resolveMessageRoutePreview({ text: previous.text, planApproval: previousLeader.requestedPlanApproval },
            { ...room, status: "idle", hasActiveJob: false }, roles);
          if (restored.kind !== "leader") conflict("Could not restore the previous Leader request");
          const event = record({ intent: "continue", continueAction: "discuss" });
          this.launchLeader(room, participants[0]!, { ...previous, intent: undefined }, restored.planApproval, resume.source.id,
            hasMedia ? event.id : undefined);
          return event;
        }
        const fullRoute = previous.intent === "coordinate" && participants.some(({ handle }) => handle === previous.coordinatorHandle);
        if (fullRoute) {
          const restored = resolveMessageRoutePreview(previous, { ...room, status: "idle", hasActiveJob: false }, roles);
          if (restored.kind === "invalid") throw new HttpError(restored.status, restored.message);
          if (restored.kind !== "coordinate") conflict("Could not restore the previous coordination");
          const event = record({ intent: "continue", continueAction: "discuss" });
          this.launchCoordination(room, this.coordinationFromRoute(restored), previous, restored.planApproval, resume.source.id, "idle", hasMedia ? event.id : undefined);
          return event;
        }
        const event = record({ intent: "continue", continueAction: "discuss" });
        const after = previous.intent === "interrupt" && heldWriterTarget(room) ? "paused" : "idle";
        this.launchDiscussion(room, participants, previous.text, previous.experiment, after, false, resume.source.id, hasMedia ? event.id : undefined,
          previous.intent === "interrupt" || (resume.source.payload as { readOnly?: boolean } | undefined)?.readOnly === true);
        return event;
      }
      case "start": {
        const author = this.role(route.writerRoleId);
        const auditor = this.role(route.auditRoleId);
        const review = input.reviewTaskHead;
        const event = record({ intent: "start", roleHandle: author.handle, reviewTaskHead: review });
        const reset = state.finalCommitSha ? {
          finalCommitSha: undefined, lastAuditedTreeSha: undefined,
          ...(!review && { taskBranch: undefined, worktreePath: undefined, baseCommitSha: undefined, setup: undefined }),
        } : {};
        const updated = this.change(room, room.status, {
          ...reset, mandateEpoch: state.mandateEpoch + 1, activePlanVersion: 0, activePlanSummary: input.text,
          planApproval: undefined, discussionResume: undefined,
          taskSourceEventId: event.id,
          writerRoleId: author.id, auditRoleId: auditor.id, test: input.test ?? state.test,
          experiment: input.experiment ?? state.experiment, consecutiveStallCount: 0,
        }, system("direct_start", input.text, { sourceEventId: event.id }), () => { this.store.supersedePlan(room.id); });
        this.launchWriter(updated, author, auditor, input.text, event.id, review);
        return event;
      }
      case "leader": {
        const lead = this.role(route.leaderRoleId);
        const event = record({ intent: "leader", roleHandle: lead.handle, leaderRoleId: lead.id, planApproval: route.planApproval,
          requestedPlanApproval: input.planApproval, test: input.test });
        this.launchLeader(room, lead, input, route.planApproval, event.id);
        return event;
      }
      case "coordinate": {
        const coordination = this.coordinationFromRoute(route);
        const event = record({
          intent: "coordinate", coordinatorHandle: coordination.lead.handle, targetHandles: input.targetHandles ?? [
            ...coordination.reviewers.map(({ handle }) => handle),
            ...(coordination.delivery ? [coordination.delivery.author.handle] : []),
            ...(coordination.delivery && coordination.delivery.auditor.id !== coordination.lead.id ? [coordination.delivery.auditor.handle] : []),
          ],
          roleHandle: coordination.delivery?.author.handle, auditHandle: coordination.delivery?.auditor.handle,
          planApproval: route.planApproval, test: input.test,
        });
        this.launchCoordination(room, coordination, input, route.planApproval, event.id, "idle");
        return event;
      }
      case "discuss": {
        const event = record({ intent: "discuss", readOnly: input.intent === "discuss" });
        this.launchDiscussion(room, route.roleIds.map((id) => this.role(id)), input.text, input.experiment, "idle", false, event.id, event.id, input.intent === "discuss");
        return event;
      }
    }
  }

  adoptPlan(roomId: string, input: PlanInput, approval: PlanApproval = "confirm") {
    const room = this.getRoom(roomId);
    this.available(room);
    if (this.sideJobs.get(roomId)?.size) conflict("Wait for the read-only side discussion to end before starting a write task");
    const source = this.store.getEvent(room.workspaceId, input.sourceEventId);
    if (source?.roomId !== roomId || !source.contentText) throw new HttpError(400, "Choose a message in this room");
    const state = room.taskState;
    const job = this.jobs.get(roomId);
    const draft = pendingPlan(room);
    if (draft || source.kind === "plan_proposed") {
      if (draft?.sourceEventId !== source.id) conflict("This proposal is no longer awaiting approval");
      if (job) conflict("Wait for the planning turn to finish");
      const lead = this.role(draft.coordinatorRoleId);
      const author = this.role(draft.writerRoleId);
      const auditor = this.role(draft.auditRoleId);
      const leaderProposed = (source.payload as { origin?: string } | undefined)?.origin === "leader";
      if (leaderProposed && [draft.request, ...input.constraints].some(leaderExecutionForbidden)) {
        conflict("The constraints prohibit a Leader write task");
      }
      if (leaderProposed && state.worktreePath && !state.finalCommitSha) {
        conflict("Finish or reset the existing write task before adopting a Leader plan");
      }
      if (input.roleHandle && input.roleHandle !== author.handle || input.auditHandle && input.auditHandle !== auditor.handle) {
        throw new HttpError(400, "The pending proposal already has an operator-authorized writer and auditor");
      }
      const { plan, updated } = this.activatePlan(room, source, {
        ...input, test: input.test ?? draft.test, experiment: input.experiment ?? draft.experiment,
        constraints: [draft.request, ...(draft.checkRequirements ?? []), ...input.constraints],
      }, author, auditor, "coding", approval, { mandateEpoch: state.mandateEpoch + 1, activeWriterRoleId: author.id });
      this.begin(updated, (active) => this.finishCoordinatedDelivery(active, lead, author, auditor, draft.request, plan.summaryMd, leaderProposed),
        [lead.id, author.id, auditor.id], draft.requestEventId);
      return plan;
    }
    const [author, auditor] = this.taskRoles(input.roleHandle, input.auditHandle, state);
    const { plan, updated } = this.activatePlan(room, source, {
      ...input, test: input.test ?? state.test, experiment: input.experiment ?? state.experiment,
    }, author, auditor, job ? "stopping" : room.status, approval, {
      mandateEpoch: state.mandateEpoch + 1, activeWriterRoleId: undefined,
    });
    if (job) {
      this.turns.signalRevocation(job);
      void this.drain(job).then(() => this.turns.retirePool((key) => key.roomId === roomId)).then(() => {
        const current = this.getRoom(roomId);
        if (current.taskState.mandateEpoch !== updated.taskState.mandateEpoch) return;
        if (job.protectionFailed) throw new WorkspaceProvisioningError();
        this.retireSessions(roomId);
        if (current.taskState.setup?.status === "running" || !current.taskState.setup && job.created && job.setupRequested) {
          const reason = "Workspace setup was interrupted; verify the setup and send Continue";
          this.change(current, "paused", {
            ...(job.created && taskLocation(job.created)), setup: { status: "interrupted", detail: reason }, pauseReason: reason,
          }, system("paused", reason));
          return;
        }
        const recovered = !current.taskState.worktreePath && job.created
          ? this.change(current, current.status, taskLocation(job.created)) : current;
        this.launchWriter(recovered, author, auditor, plan.summaryMd);
      }).catch((error: unknown) => { this.backgroundFailure(roomId, error); });
    } else {
      this.launchWriter(updated, author, auditor, plan.summaryMd);
    }
    return plan;
  }

  private activatePlan(room: RoomRecord, source: RoomEvent, input: PlanInput, author: RoleProfile, auditor: RoleProfile,
    status: RoomStatus, approval: PlanApproval, change: Partial<TaskState>) {
    const version = this.store.latestPlanVersion(room.id) + 1;
    const plan = {
      id: randomUUID(), roomId: room.id, version, sourceEventId: source.id, summaryMd: input.summary ?? source.contentText!,
      constraints: input.constraints, status: "active" as const, createdAt: Date.now(),
    };
    const reset = room.taskState.finalCommitSha ? {
      taskBranch: undefined, worktreePath: undefined, baseCommitSha: undefined, finalCommitSha: undefined, lastAuditedTreeSha: undefined,
    } : {};
    const updated = this.change(room, status, {
      ...reset, ...change, pendingPlan: undefined, planApproval: approval, pauseReason: undefined,
      stoppedSnapshot: undefined, discussionResume: undefined,
      activePlanVersion: version,
      activePlanSummary: [plan.summaryMd, ...plan.constraints].join("\n"),
      taskSourceEventId: this.mediaEventId(source),
      writerRoleId: author.id, auditRoleId: auditor.id, test: input.test, experiment: input.experiment, consecutiveStallCount: 0,
    }, { kind: "plan_adopted", actorType: approval === "delegated" ? "system" : "human",
      actorId: approval === "delegated" ? "daemon" : "operator", contentText: plan.summaryMd, payload: plan }, () => {
      this.store.adoptPlan(plan);
      this.store.indexMemory({
        workspaceId: room.workspaceId, roomId: room.id, sourceEventId: source.id, sourceKind: "plan",
        title: "Plan v" + version, rawText: plan.summaryMd,
      });
    });
    return { plan, updated };
  }

  async overrideRole(roomId: string, roleId: string, input: OverrideInput) {
    const room = this.getRoom(roomId);
    this.available(room);
    if (this.roomJobs(roomId).length) conflict("Pause the active turn before changing model settings");
    const role = this.role(roleId);
    const previous = this.store.getRoomRoleSession(roomId, roleId);
    const override = Object.values(input).some((value) => value !== undefined) ? input : undefined;
    const before = acpConfig(role, previous?.override);
    const after = acpConfig(role, override);
    this.maintenance.add(roomId);
    try {
      if (acpConfigKeys.some((key) => before[key] !== after[key])) {
        await this.turns.retirePool((key) => key.roomId === roomId && key.roleId === roleId);
      }
      const reset = acpConfigKeys.some((key) => before[key] !== undefined && after[key] === undefined);
      const session = { ...previous, roomId, roleId, profileVersion: previous?.profileVersion ?? role.profileVersion,
        ...(reset && { acpSessionId: undefined, lastSeenEventId: undefined }),
        override, sessionStatus: previous?.sessionStatus ?? "idle", updatedAt: Date.now() };
      const event = this.store.transaction(() => {
        this.store.putRoomRoleSession(session);
        return this.store.appendEvent(this.getRoom(roomId), system("model_switched", "Room model settings updated", { roleId, override }));
      });
      this.emit(roomId, "event.appended", event);
      return { roomId, roleId, ...override };
    } finally {
      this.maintenance.delete(roomId);
    }
  }

  private async drain(job: Job, target?: LiveAgent): Promise<void> {
    this.turns.signalRevocation(job);
    const results = await Promise.all((target ? [target] : [...job.agents.values()]).map((agent) => this.turns.cancelAgent(agent)));
    const outcome = await Promise.allSettled([job.finished]);
    if (results.some(({ verifiedExited }) => !verifiedExited) || job.unverified || outcome[0]?.status === "rejected") {
      throw new ProcessExitUnconfirmedError("Could not verify all room processes exited");
    }
  }

  private backgroundFailure(roomId: string, error: unknown): void {
    const room = this.getRoom(roomId);
    const unverified = error instanceof ProcessExitUnconfirmedError || error instanceof WorkspaceProvisioningError;
    this.change(room, unverified ? "needs_check" : "paused", {
      pauseReason: errorMessage(error), activeWriterRoleId: undefined,
    }, system("paused", errorMessage(error)));
  }

  private revoke(room: RoomRecord, reason: string): RoomRecord {
    const updated = this.change(room, "stopping", {
      mandateEpoch: room.taskState.mandateEpoch + 1, activeWriterRoleId: undefined, pauseReason: reason, stoppedSnapshot: undefined,
      pendingPlan: undefined,
      ...(room.taskState.setup?.status === "running" && { setup: { status: "interrupted", detail: reason } }),
    }, system("stopped", reason));
    for (const job of this.roomJobs(room.id)) this.turns.signalRevocation(job);
    return updated;
  }

  private async seal(roomId: string, job: Job | undefined, reason: string, target?: LiveAgent): Promise<RoomRecord> {
    const writerWasActive = job && (target?.mode === "edit" || [...job.agents.values()].some((agent) => agent.mode === "edit"));
    const active = this.roomJobs(roomId);
    if (job && !active.includes(job)) active.push(job);
    await Promise.all(active.map((candidate) => this.drain(candidate, candidate === job ? target : undefined)));
    await this.turns.retirePool((key) => key.roomId === roomId);
    const room = this.getRoom(roomId);
    const location = !room.taskState.worktreePath && job?.created ? taskLocation(job.created) : {};
    const state = { ...room.taskState, ...location };
    if (job?.protectionFailed) throw new WorkspaceProvisioningError();
    if (state.ownedProcessIds?.some(processTreeIsAlive)) throw new ProcessExitUnconfirmedError("An owned process is still alive");
    const stoppedSnapshot = await this.delivery.taskSnapshot(state.worktreePath);
    if (writerWasActive && job && state.writerRoleId && stoppedSnapshot) {
      await this.delivery.captureStoppedCheckpoint({ ...room, taskState: state }, state.writerRoleId, stoppedSnapshot, job.epoch).catch((error: unknown) => {
        this.append(this.getRoom(roomId), system("stopped", "Could not capture the stopped writer checkpoint: " + errorMessage(error)));
      });
    }
    const paused = this.change(room, "paused", { ...location, stoppedSnapshot, pauseReason: reason, ownedProcessIds: undefined,
      ...(state.setup === undefined && job?.created && job.setupRequested && { setup: { status: "interrupted", detail: reason } }),
    },
      system("paused", reason, stoppedSnapshot), () => { this.retireSessions(roomId); });
    if (state.worktreePath && state.baseCommitSha && stoppedSnapshot) {
      this.emit(roomId, "diff.updated", await diff(state.worktreePath, state.baseCommitSha, stoppedSnapshot));
    }
    return paused;
  }

  async stop(roomId: string): Promise<RoomRecord> {
    this.getRoom(roomId);
    await this.terminal.stop(roomId);
    const room = this.getRoom(roomId);
    if (!this.closing) this.available(room);
    this.clearQueue(roomId);
    const job = this.jobs.get(roomId);
    this.revoke(room, "Stopped by operator");
    try {
      return await this.seal(roomId, job, "Stopped by operator");
    } catch (error) {
      this.backgroundFailure(roomId, error);
      return this.getRoom(roomId);
    }
  }

  async stopTurn(roomId: string, turnId: string): Promise<StopTurnResult> {
    const room = this.getRoom(roomId);
    const job = this.roomJobs(roomId).find((candidate) => candidate.agents.has(turnId));
    const agent = job?.agents.get(turnId);
    if (agent?.stopped) return agent.stopped;
    if (!job || !agent || !job.liveTurns.has(turnId) || !this.active(job)) {
      throw new HttpError(404, "Turn is no longer active");
    }
    this.available(room);
    agent.controller.abort();
    agent.stopped = (async () => {
      const reason = "Turn stopped by operator";
      try {
        if (agent.mode === "edit") {
          this.revoke(room, reason);
          await this.seal(roomId, job, reason, agent);
        } else {
          this.turns.denyTurnApprovals(turnId);
          const result = await this.turns.cancelAgent(agent);
          await agent.finished;
          if (!result.verifiedExited || agent.unverified) {
            throw new ProcessExitUnconfirmedError("Could not verify the stopped turn's processes exited");
          }
        }
        return { turnId, stopReason: "cancelled" };
      } catch (error) {
        if (!job.side && (agent.mode === "edit" || this.active(job))) {
          this.backgroundFailure(roomId, error);
          if (error instanceof ProcessExitUnconfirmedError && agent.mode === "readonly") {
            agent.unverified = job.unverified = true;
            this.turns.signalRevocation(job);
            for (const live of job.agents.values()) void this.turns.cancelAgent(live).catch(() => undefined);
          }
        }
        throw new HttpError(409, errorMessage(error));
      }
    })();
    return agent.stopped;
  }

  private async interrupt(room: RoomRecord, job: Job, reviewer: RoleProfile, input: MessageInput, autoContinue: boolean,
    sourceEventId: number): Promise<void> {
    this.revoke(room, "Writer interrupted by operator");
    const paused = await this.seal(room.id, job, "Writer interrupted by operator");
    this.launchDiscussion(paused, [reviewer], input.text, input.experiment ?? paused.taskState.experiment, "paused", autoContinue, sourceEventId, sourceEventId, true);
  }

  async recover(): Promise<void> {
    for (const room of this.store.listRooms()) {
      const state = room.taskState;
      const alive = state.ownedProcessIds?.filter(processTreeIsAlive);
      if (!interrupted.has(room.status) || pendingPlan(room)) {
        if (alive?.length !== state.ownedProcessIds?.length) {
          this.store.updateRoom({ ...room, taskState: { ...state, ownedProcessIds: alive?.length ? alive : undefined } });
        }
        continue;
      }
      const summary = await this.delivery.taskDiff(room);
      this.change(room, "interrupted_on_restart", {
        mandateEpoch: state.mandateEpoch + 1, activeWriterRoleId: undefined,
        ownedProcessIds: alive?.length ? alive : undefined, pauseReason: "Daemon restarted; send Continue to resume",
        ...(state.setup?.status === "running" && { setup: { status: "interrupted", detail: "Daemon restarted during workspace setup" } }),
      }, system("restart_detected", "Daemon restarted; no work was resumed", {
        previousStatus: room.status, diff: summary, testCommand: state.lastTestCommand, testExitCode: state.lastTestExitCode,
      }), () => { this.retireSessions(room.id); });
    }
  }

  private retireSessions(roomId: string): void {
    for (const session of this.store.listRoomRoleSessions(roomId)) {
      if (session.sessionStatus === "running") this.store.putRoomRoleSession({ ...session, sessionStatus: "interrupted", updatedAt: Date.now() });
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.terminal.close();
    await Promise.all([...new Set([...this.jobs.keys(), ...this.sideJobs.keys()])].map((roomId) => this.stop(roomId)));
    await this.turns.close();
    await this.delivery.close();
  }

  private launchWriter(room: RoomRecord, author: RoleProfile, auditor: RoleProfile, task: string,
    sourceEventId = room.taskState.taskSourceEventId, reviewTaskHead?: string): void {
    const coding = this.change(room, "coding", {
      activeWriterRoleId: author.id, pauseReason: undefined, stoppedSnapshot: undefined, discussionResume: undefined,
      taskSourceEventId: sourceEventId,
    });
    this.begin(coding, (job) => this.delivery.runWriter(job, author, auditor, task, "idle", reviewTaskHead), [author.id, auditor.id], sourceEventId);
  }

  private coordinationFromRoute(route: Extract<MessageRoutePreview, { kind: "coordinate" }>): Coordination {
    return {
      lead: this.role(route.coordinatorRoleId),
      reviewers: route.reviewerRoleIds.map((id) => this.role(id)),
      delivery: route.writerRoleId && route.auditRoleId
        ? { author: this.role(route.writerRoleId), auditor: this.role(route.auditRoleId) } : undefined,
    };
  }

  private queueControllerHandoff(job: Job, from: RoleProfile, target: RoleProfile, summary: string, round?: number): void {
    this.append(this.current(job), { kind: "handoff_queued", actorType: "agent", actorId: from.id,
      contentText: summary, payload: { targetRoleId: target.id, origin: "controller", round } });
  }

  private async discussTurn(
    job: Job, role: RoleProfile, text: string, experiment?: CommandSpec, target?: RoleProfile, conclusion = true, options: TurnOptions = {},
  ) {
    const scene = options.readonlyScene ?? await this.delivery.scene(this.current(job));
    this.current(job);
    const copy = await this.delivery.acquireReadonlyCopy(job.roomId, scene);
    try {
      this.current(job);
      const note = experiment
        ? "\nIf verification is needed, use run_experiment_in_sandbox with a description and omit command to use operator-approved argv."
        : "";
      return await this.turns.runRole(job, role, copy.path, "readonly", text + note, {
        ...options, handoffTargetId: target?.id, experiment, conclusion, readonlyScene: scene, reuseReadonly: true,
        protectedReadonly: options.protectedReadonly ?? true,
      });
    } finally {
      if (!job.unverified) await copy.release();
    }
  }

  private launchLeader(room: RoomRecord, lead: RoleProfile, input: MessageInput, approval: PlanApproval, sourceEventId: number,
    mediaEventId = sourceEventId): void {
    const held = !!room.taskState.worktreePath && !room.taskState.finalCommitSha;
    const readOnly = leaderExecutionForbidden(input.text);
    const started = this.change(room, "discussing", {
      mandateEpoch: room.taskState.mandateEpoch + 1, pauseReason: undefined, discussionResume: { sourceEventId, roleIds: [lead.id] },
    });
    this.begin(started, async (job) => {
      job.handoffRequest = input.text;
      job.handoffReadOnly = !allowsHandoffEdits(input.text);
      const executionAllowed = () => {
        const state = this.current(job).taskState;
        return !readOnly && (!state.worktreePath || !!state.finalCommitSha) && state.leaderRoleId === lead.id;
      };
      const result = await runLeaderOrchestration({
        lead, roles: this.store.listRoles(), request: input.text, canExecute: executionAllowed,
        current: () => {
          if (job.unverified) throw new ProcessExitUnconfirmedError("Could not confirm a Leader investigation process exited");
          this.current(job);
        },
        resolveRole: (id) => this.role(id),
        model: (role) => this.store.getRoomRoleSession(room.id, role.id)?.override?.model ?? role.model,
        queue: (wave, action) => this.queueLeaderAction(job, lead, wave, action),
        runLeader: (prompt, turn) => this.discussTurn(job, lead, prompt, input.experiment, undefined, true,
          { leader: turn, skipEmptyRetry: true, explicitExperimentOnly: true }),
        prepareReadonlyBatch: async (wave) => {
          const scene = await this.delivery.scene(this.current(job));
          return ({ role, summary }) => this.discussTurn(job, role,
            "Leader readonly delegation wave " + wave + ". Investigate and return concise evidence. Do not edit.\n\n" +
            "Original operator request:\n" + input.text + "\n\nLeader assignment:\n" + summary, input.experiment, undefined, false,
            { readonlyScene: scene, skipEmptyRetry: true, explicitExperimentOnly: true, protectedReadonly: true, readonlyHandoffs: true });
        },
        classifyFailure: (error) => {
          if (error instanceof ProcessExitUnconfirmedError) throw error;
          return error instanceof TurnCancelledError ? "cancelled" : "failed";
        },
      });
      const current = this.current(job);
      if (result.kind === "finished") {
        this.change(current, held ? "paused" : "idle", { discussionResume: undefined, pauseReason: held ? room.taskState.pauseReason : undefined });
        return;
      }
      if (result.kind === "limit") {
        this.change(current, "awaiting_approval", { pauseReason: result.reason }, system("paused", result.reason));
        return;
      }
      if (!executionAllowed()) conflict("The Leader no longer has permission to propose a write task");
      const { writer, auditor, summary, requirements } = result.action;
      const roles = { coordinatorRoleId: lead.id, writerRoleId: writer.id, auditRoleId: auditor.id };
      const source = this.append(current, system("plan_proposed", summary, { ...roles, origin: "leader", wave: result.wave,
        requestEventId: job.sourceEventId, checkRequirements: requirements }));
      if (approval === "confirm") {
        const draft: PendingPlan = { ...roles, epoch: job.epoch, sourceEventId: source.id, requestEventId: job.sourceEventId,
          summary, request: input.text, checkRequirements: requirements, test: input.test, experiment: input.experiment };
        this.change(current, "awaiting_approval", { pendingPlan: draft, planApproval: approval, pauseReason: "Awaiting plan confirmation" });
        return;
      }
      this.activatePlan(current, source, { sourceEventId: source.id, constraints: [input.text, ...requirements],
        test: input.test, experiment: input.experiment }, writer, auditor, "coding", approval, { activeWriterRoleId: writer.id });
      await this.finishCoordinatedDelivery(job, lead, writer, auditor, input.text, summary, true);
    }, [lead.id], mediaEventId);
  }

  private queueLeaderAction(job: Job, lead: RoleProfile, wave: number, action: LeaderAction) {
    const current = this.current(job);
    const tasks = action.kind === "readonly_batch" ? action.tasks.map(({ role, summary }) => ({ targetRoleId: role.id, targetHandle: role.handle, summary })) :
      [{ targetRoleId: action.writer.id, targetHandle: action.writer.handle, summary: action.summary },
        { targetRoleId: action.auditor.id, targetHandle: action.auditor.handle, summary: "独立审计" }];
    const targetRoleIds = tasks.map(({ targetRoleId }) => targetRoleId);
    this.append(current, { kind: "handoff_queued", actorType: "agent", actorId: lead.id,
      contentText: tasks.map(({ summary }) => summary).join("\n"),
      payload: { origin: "tool", delegation: action.kind, wave, targetRoleId: targetRoleIds[0], targetRoleIds, tasks,
        ...(action.kind === "execution" && { writerRoleId: action.writer.id, auditRoleId: action.auditor.id, checkRequirements: action.requirements }) } });
    for (const id of targetRoleIds) job.roleIds.add(id);
  }

  private launchCoordination(
    room: RoomRecord, order: Coordination, input: MessageInput, approval: PlanApproval, sourceEventId: number,
    after: "paused" | "idle", mediaEventId = sourceEventId,
  ): void {
    const readonlyRoleIds = [order.lead.id, ...order.reviewers.map(({ id }) => id)];
    const roleIds = [...readonlyRoleIds, ...(order.delivery ? [order.delivery.author.id, order.delivery.auditor.id] : [])];
    const started = this.change(room, "discussing", {
      mandateEpoch: room.taskState.mandateEpoch + 1, pauseReason: undefined,
      discussionResume: { sourceEventId, roleIds: readonlyRoleIds },
    });
    this.begin(started, async (job) => {
      job.handoffRequest = input.text;
      const { lead, reviewers, delivery } = order;
      job.handoffReadOnly = (!!delivery && approval === "confirm") || !allowsHandoffEdits(input.text);
      let briefing = input.text;
      const route = async (target: RoleProfile) => {
        const planInstruction = delivery?.author.id === target.id
          ? " Your task_summary is the proposed execution plan. Preserve the operator's explicit requirements and prohibitions."
          : "";
        const result = await this.discussTurn(job, lead, briefing +
          "\nYou are coordinating. Queue the next operator-authorized role @" + target.handle +
          " with propose_handoff (target_handle: " + target.handle + ") and a clear task_summary." + planInstruction +
          " Finish this turn after queueing.",
        input.experiment, target, false);
        this.current(job);
        if (result.handoff?.epoch === job.epoch && result.handoff.targetId === target.id) return result.handoff.summary;
        this.change(this.current(job), "awaiting_approval", {
          pauseReason: "指挥官没有登记下一棒 @" + target.handle,
        }, system("paused", "指挥官没有登记下一棒 @" + target.handle));
      };

      for (const reviewer of reviewers.slice(0, 5)) {
        const summary = await route(reviewer);
        if (summary === undefined) return;
        const feedback = await this.discussTurn(job, reviewer,
          "User request:\n" + input.text + "\nInvestigation handoff:\n" + summary +
          "\nInvestigate in read-only mode and report evidence. You may propose_handoff back to @" + lead.handle + ".",
        input.experiment, lead);
        this.current(job);
        if (!feedback.handoff) this.queueControllerHandoff(job, reviewer, lead, "Return the investigation to the coordinator");
        briefing += "\n\n@" + reviewer.handle + " investigation:\n" + feedback.text +
          (feedback.handoff ? "\nReturn handoff: " + feedback.handoff.summary : "");
      }
      if (reviewers.length > 5) {
        this.change(this.current(job), "awaiting_approval", { pauseReason: "Reached five coordination rounds" },
          system("paused", "Reached five coordination rounds"));
        return;
      }

      if (delivery) {
        const summary = await route(delivery.author);
        if (summary === undefined) return;
        const current = this.current(job);
        const roles = { coordinatorRoleId: lead.id, writerRoleId: delivery.author.id, auditRoleId: delivery.auditor.id };
        const source = this.append(current, system("plan_proposed", summary, { ...roles, requestEventId: job.sourceEventId }));
        if (approval === "confirm") {
          const draft: PendingPlan = { ...roles, epoch: job.epoch, sourceEventId: source.id, requestEventId: job.sourceEventId, summary, request: input.text,
            test: input.test, experiment: input.experiment };
          this.change(current, "awaiting_approval", { pendingPlan: draft, planApproval: approval, pauseReason: "Awaiting plan confirmation" });
          return;
        }
        this.activatePlan(current, source, { sourceEventId: source.id, constraints: [input.text], test: input.test, experiment: input.experiment },
          delivery.author, delivery.auditor, "coding", approval, { activeWriterRoleId: delivery.author.id });
        await this.finishCoordinatedDelivery(job, lead, delivery.author, delivery.auditor, briefing, summary);
        return;
      }
      await this.discussTurn(job, lead, briefing + "\nGive the user the final conclusion and evidence.", input.experiment);
      this.change(this.current(job), after, { discussionResume: undefined });
    }, roleIds, mediaEventId);
  }

  private async finishCoordinatedDelivery(job: Job, lead: RoleProfile, author: RoleProfile, auditor: RoleProfile, briefing: string,
    summary: string, leaderSummary = false) {
    await this.delivery.runWriter(job, author, auditor, briefing + "\n\nAuthorized execution plan:\n" + summary, "discussing");
    const current = this.current(job);
    const committed = current.taskState.finalCommitSha;
    if (!committed) return;
    if (auditor.id !== lead.id) this.queueControllerHandoff(job, auditor, lead, "Report reviewed local delivery " + committed);
    const roster = leaderSummary ? formatTeamRoster(this.store.listRoles().filter(({ id }) => id !== lead.id),
      (role) => this.store.getRoomRoleSession(current.id, role.id)?.override?.model ?? role.model) : "";
    await this.discussTurn(job, lead, roster + briefing + "\n\nThe independent audit passed. Local commit: " + committed +
      "\nGive the user the final conclusion and evidence.", current.taskState.experiment);
    this.change(this.current(job), "idle", {});
  }

  private async runHandoffs(job: Job, readonly = false): Promise<boolean> {
    if (!job.handoffs.length) return true;
    const opening = this.current(job);
    const request = job.handoffRequest ?? opening.taskState.activePlanSummary;
    const canEdit = !readonly && !job.handoffReadOnly && allowsHandoffEdits(request) &&
      (opening.taskState.toolPolicy ?? "full_auto") === "full_auto";
    this.change(opening, opening.status === "coding" || opening.status === "auditing" ? opening.status : "discussing", {});
    while (job.handoffs.length) {
      const group = job.handoffs.shift()!;
      while (group.tasks.length) {
        const current = this.current(job);
        if (job.unverified) throw new ProcessExitUnconfirmedError("Could not verify a handoff process exited");
        if (job.handoffRounds >= 8) {
          const reason = "自动接力已达 8 轮，等待你的下一条消息";
          job.handoffs.length = 0;
          this.change(current, "paused", { activeWriterRoleId: undefined, pauseReason: reason }, system("paused", reason));
          return false;
        }
        const wave = ++job.handoffRounds;
        const tasks = group.tasks.splice(0, group.batch ? group.tasks.length : 1);
        const settled = await Promise.allSettled(tasks.map(async ({ role: target, summary }) => {
          const role = this.role(target.id);
          if (group.origin === "mention") {
            this.append(this.current(job), { kind: "handoff_queued", actorType: "agent", actorId: group.from.id, contentText: summary,
              payload: { targetRoleId: role.id, origin: "mention", wave } });
          }
          const edit = canEdit && !group.readonly && !leaderExecutionForbidden(summary) &&
            (requestsHandoffEdit(summary) || group.fromEdit &&
              /^(?:(?:please|请|麻烦)\s*)*(?:接手|接力|继续|take over\b|continue\b)/iu.test(summary.trim()));
          const prompt = "Original operator request:\n" + request + "\n\nHandoff from @" + group.from.handle + ":\n" + summary;
          if (!edit) {
            const protectedReadonly = Boolean(readonly || job.handoffReadOnly || group.readonly);
            await this.discussTurn(job, role, prompt, current.taskState.experiment, undefined, true, {
              protectedReadonly, readonlyHandoffs: protectedReadonly,
            });
            return;
          }
          const worktree = await this.delivery.ensureTaskWorktree(job);
          const path = worktree.taskState.worktreePath!;
          const before = await this.delivery.taskSnapshot(path);
          this.change(this.current(job), "coding", {
            activeWriterRoleId: role.id, turnSnapshot: before, lastShadowTreeSha: before?.worktreeTree, stoppedSnapshot: undefined,
            finalCommitSha: undefined, lastAuditedTreeSha: undefined, lastTestCommand: undefined, lastTestExitCode: undefined,
          }, system("code_snapshot", "Before writing turn", before));
          await this.turns.runRole(job, role, path, "edit", prompt, { conclusion: true });
          const completed = this.current(job);
          this.emit(job.roomId, "diff.updated", await this.delivery.taskDiff(completed));
        }));
        for (const result of settled) {
          if (result.status === "rejected" && !(result.reason instanceof TurnCancelledError)) throw result.reason;
        }
      }
    }
    this.change(this.current(job), opening.status, { activeWriterRoleId: opening.taskState.activeWriterRoleId });
    return true;
  }

  private launchDiscussion(
    room: RoomRecord,
    roles: RoleProfile[],
    question: string,
    experiment: CommandSpec | undefined,
    after: "paused" | "idle",
    autoContinue: boolean,
    sourceEventId: number,
    mediaEventId = sourceEventId,
    readOnly = false,
  ): void {
    const started = this.change(room, "discussing", {
      mandateEpoch: room.taskState.mandateEpoch + 1, pauseReason: undefined, discussionResume: { sourceEventId, roleIds: roles.map(({ id }) => id) },
    });
    this.begin(started, async (job) => {
      job.handoffRequest = question;
      job.handoffReadOnly = readOnly || !allowsHandoffEdits(question);
      const discussed = await Promise.allSettled(roles.map((role) => this.discussTurn(job, role, question, experiment, undefined, true, {
        protectedReadonly: job.handoffReadOnly,
      })));
      for (const result of discussed) {
        if (result.status === "rejected" && !(result.reason instanceof TurnCancelledError)) throw result.reason;
      }
      if (!await this.runHandoffs(job)) return;
      const room = this.current(job);
      if (autoContinue && discussed.every((result) => result.status === "fulfilled") && room.taskState.writerRoleId && room.taskState.auditRoleId) {
        const author = this.role(room.taskState.writerRoleId);
        const auditor = this.role(room.taskState.auditRoleId);
        this.change(room, "coding", { activeWriterRoleId: author.id, pauseReason: undefined, discussionResume: undefined });
        await this.delivery.runWriter(job, author, auditor, "Continue the active task after the operator-authorized review");
      } else {
        const writerId = room.taskState.writerRoleId;
        const reason = after === "paused" && writerId ? `复核已结束，@${this.role(writerId).handle} 的编码任务仍挂起` : undefined;
        this.change(room, after, { pauseReason: reason, discussionResume: undefined }, reason ? system("paused", reason) : undefined);
      }
    }, [...roles.map(({ id }) => id), ...(autoContinue
      ? [room.taskState.writerRoleId, room.taskState.auditRoleId].filter((id): id is string => !!id) : [])], mediaEventId);
  }

}
