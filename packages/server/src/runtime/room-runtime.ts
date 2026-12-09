import { randomUUID } from "node:crypto";
import { resolveMessageRoutePreview, type DeleteResult, type DiffSourceKind, type GitSnapshot, type MessageMedia,
  type RoleProfile, type RoomStatus, type RoomUpdateInput, type RoomFileReference, type RoomFileSource,
  type RoomQueueItem, type StopTurnResult, type TaskState, type RoomStateChanged, type WorkspaceSettingsUpdate, type WsEnvelope } from "@myharness/shared";
import { AcpConfigurationError, AcpProviderError } from "../acp/acp-client.js";
import { currentHead, diff, GitConflictError, inspectRepository } from "../git/git-guard.js";
import type { DeliveryHeads } from "../git/delivery.js";
import { processTreeIsAlive, ProcessExitUnconfirmedError } from "../process/process-supervisor.js";
import { AttachmentStore, attachmentIdPattern } from "../storage/attachments.js";
import { MemoryProfiles } from "../storage/memory-profiles.js";
import type { MemoryItemInput, RoomEvent, RoomEventInput, RoomRecord, Store } from "../storage/store.js";
import type { McpBridge } from "../transport/mcp-bridge.js";
import { roomFileError, validateRoomFileReference } from "../transport/room-files.js";
import { HttpError, type MessageInput, type OverrideInput, type RoleInput } from "./inputs.js";
import { Organization } from "./organization.js";
import { DeliveryService, taskLocation, WorkspaceProvisioningError } from "./delivery-service.js";
import { acpConfig, acpConfigKeys, TurnCancelledError, TurnRunner, type Job, type LiveAgent } from "./turn-runner.js";
import { conflict, errorMessage, system } from "./room-state.js";
import { TerminalService } from "./terminal-service.js";

export { composeRolePrompt } from "./turn-runner.js";

type MessageResult = RoomEvent | { queued: true; item: RoomQueueItem };
type QueuedMessage = { item: RoomQueueItem; input: MessageInput };
const maximumQueueSize = 16;
const maximumQueuedImageBytes = 24 * 1024 * 1024;
const interrupted = new Set<RoomStatus>(["discussing", "coding", "auditing", "stopping", "awaiting_approval"]);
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
  private readonly organization: Organization;
  private closing = false;

  constructor(readonly store: Store, private readonly dataDir: string, mcp: McpBridge) {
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
      seq: (id) => this.sequences.get(id) ?? 0,
      getMemorySource: this.getMemorySource.bind(this),
      backgroundFailure: this.backgroundFailure.bind(this),
      jobForRetry: (roomId, turnId) => this.roomJobs(roomId).find((job) => job.retries.has(turnId)),
      jobForProcess: (roomId, pid) => this.roomJobs(roomId).find((job) =>
        [...job.agents.values()].some((agent) => agent.client.pid === pid)),
    });
    this.delivery = new DeliveryService(store, dataDir, this.turns, this.maintenance, {
      ...state,
      closing: () => this.closing,
      resetState: (room, state) => this.saveState(room, "idle", state),
    });
    this.organization = new Organization(this.turns, this.delivery, state, (id) => this.role(id), () => store.listRoles());
    this.terminal = new TerminalService({
      ...state, fileRoot: this.fileRoot.bind(this),
    }, this.maintenance, dataDir);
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
      taskState: { roomId: id, mandateEpoch: 0, inboxGroup: "idle", team: this.store.defaultTeam() },
    };
    this.store.createRoom(room);
    return room;
  }

  updateRoom(roomId: string, input: RoomUpdateInput): RoomRecord {
    const room = this.getRoom(roomId);
    this.available(room);
    if (input.team) {
      if (this.roomJobs(roomId).length || room.taskState.organization && room.taskState.organization.phase !== "done") conflict("Finish the task before changing team slots");
      const team = input.team;
      const ids = [team.neonRoleId, team.astraRoleId, ...team.subagentRoleIds];
      new Set(ids).forEach((id) => this.role(id));
    }
    const updated = { ...room, title: input.title ?? room.title, updatedAt: Date.now(),
      taskState: { ...room.taskState, team: input.team ?? room.taskState.team } };
    this.store.updateRoom(updated);
    this.publishState(updated);
    return updated;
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
      const releaseChildren = await this.organization.retainedChildren(roomId);
      await this.delivery.removeWorktrees(room);
      await releaseChildren();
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
      this.store.listRooms().some(({ taskState: { team } }) => team &&
        [team.neonRoleId, team.astraRoleId, ...team.subagentRoleIds].includes(roleId))) {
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
  childDiff(roomId: string, nodeId: string) { return this.organization.childDiff(roomId, nodeId, this.dataDir); }

  async resetTask(roomId: string) {
    const releaseChildren = await this.organization.retainedChildren(roomId);
    const result = await this.delivery.resetTask(roomId);
    await releaseChildren();
    this.clearQueue(roomId);
    return result;
  }
  revertTurn(roomId: string, expected: GitSnapshot) { return this.delivery.revertTurn(roomId, expected); }
  retryTurn(roomId: string, turnId: string) { return this.turns.retryTurn(roomId, turnId); }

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

  roomSummary<T extends RoomRecord>(room: T): T {
    // Direct chats do not change a suspended task or its persisted delivery state.
    if (room.status === "idle" && this.sideJobs.has(room.id)) {
      return { ...room, taskState: { ...room.taskState, inboxGroup: "running" } };
    }
    return room;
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
      ...this.roomSummary(latest), ...page,
      sessions: this.store.listRoomRoleSessions(roomId), diff: currentDiff,
      hasActiveJob: !!jobs.length,
      activeRoleIds: this.activeRoles(latest, jobs), queue: this.queueItems(roomId),
      streamSeq: this.sequences.get(roomId) ?? 0,
      retryableTurnIds: jobs.flatMap((job) => [...job.retries.keys()]),
      liveTurns: jobs.flatMap((job) => [...job.liveTurns.values()]),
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
    const scope = room.taskState.organization?.request || room.title;
    if (event.kind === "commit_created" && text) {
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
    taskState.inboxGroup = taskState.organization?.decision || ["paused", "interrupted_on_restart", "needs_check", "awaiting_approval"].includes(status) ? "decision"
      : status !== "idle" ? "running" : taskState.finalCommitSha && taskState.finalCommitSha !== taskState.deliveredTaskSha ? "merge" : "idle";
    const updated = { ...room, status, taskState, updatedAt: Date.now() };
    const recorded = this.store.transaction(() => {
      this.store.updateRoom(updated);
      persist?.();
      return event && this.persistEvent(updated, event);
    });
    this.publishState(updated);
    if (recorded) this.emit(room.id, "event.appended", recorded);
    if (this.pendingMessages.has(room.id)) queueMicrotask(() => this.drainQueue(room.id));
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

  private roomJobs(roomId: string): Job[] {
    const main = this.jobs.get(roomId);
    return [...(main ? [main] : []), ...(this.sideJobs.get(roomId) ?? [])];
  }

  private roleAssigned(roleId: string): boolean {
    return [...this.jobs.values(), ...[...this.sideJobs.values()].flatMap((jobs) => [...jobs])]
      .some((job) => job.roleIds.has(roleId));
  }

  private activeRoles(room: RoomRecord, jobs = this.roomJobs(room.id)): string[] {
    const active = jobs.filter((job) => job.epoch === room.taskState.mandateEpoch);
    const nodes = active.some((job) => !job.side) ? room.taskState.organization?.nodes.filter((node) => node.status === "running") ?? [] : [];
    return [...new Set([...nodes.map((node) => node.roleId), ...active.flatMap((job) => job.side || !nodes.length ? [...job.roleIds] : [])])];
  }

  private publishState(room: RoomRecord): void {
    const jobs = this.roomJobs(room.id).filter((job) => job.epoch === room.taskState.mandateEpoch);
    const hasActiveJob = !!jobs.length || ["discussing", "coding", "auditing", "stopping"].includes(room.status);
    this.emit(room.id, "room.state_changed", {
      status: room.status, taskState: this.roomSummary(room).taskState, hasActiveJob,
      activeRoleIds: this.activeRoles(room, jobs), activeTurnIds: jobs.flatMap((job) => [...job.liveTurns.keys()]),
    } satisfies RoomStateChanged);
  }

  private preview(room: RoomRecord, input: MessageInput) {
    return resolveMessageRoutePreview(input, this.store.listRoles(), room);
  }

  private busy(room: RoomRecord, route: { kind: "neon" | "direct"; roleId: string }) {
    const jobs = this.roomJobs(room.id);
    return jobs.length > 0 && (route.kind === "neon" || this.activeRoles(room, jobs).includes(route.roleId));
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
        if (!room || this.closing || this.maintenance.has(roomId) || !["idle", "discussing", "coding", "auditing"].includes(room.status)) return;
        const route = this.preview(room, entry.input);
        if (route.kind !== "invalid" && (this.busy(room, route) || route.kind === "neon" && room.status !== "idle")) return;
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
      agents: new Map(), liveTurns: new Map(), retries: new Map(), unverified: false, finished: Promise.resolve(),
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
    }).catch((error: unknown) => {
      const current = this.getRoom(job.roomId);
      if (job.side) {
        if (this.active(job) && !(error instanceof TurnCancelledError)) {
          this.append(current, system("paused", "Direct conversation ended: " + errorMessage(error), { sideDiscussion: true }));
        }
        if (error instanceof ProcessExitUnconfirmedError) {
          this.backgroundFailure(job.roomId, error);
          throw error;
        }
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
        pauseReason: errorMessage(error),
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
      if (current && job.side && !this.roomJobs(room.id).length && current.status === "discussing") this.change(current, "idle", {});
      else if (current) this.publishState(current);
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

  async sendMessage(roomId: string, input: MessageInput, queued?: RoomQueueItem): Promise<MessageResult> {
    const { fileReferences, attachments, reviewTaskHead } = input;
    const opening = this.getRoom(roomId);
    this.available(opening);
    const route = this.preview(opening, input);
    if (route.kind === "invalid") throw new HttpError(route.status, route.message);
    if (reviewTaskHead && (route.kind !== "neon" || opening.taskState.finalCommitSha !== reviewTaskHead)) conflict("Review comments must target the current reviewed task");
    if (this.busy(opening, route) || route.kind === "neon" && !queued && this.pendingMessages.has(roomId)) return this.enqueue(roomId, input, [route.roleId], queued);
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
    const route = this.preview(room, input);
    if (route.kind === "invalid") throw new HttpError(route.status, route.message);
    if (this.busy(room, route)) return this.enqueue(roomId, input, [route.roleId], queued);
    if (route.kind === "neon" && room.taskState.organization?.decision) conflict("Select an option on the open decision card");
    const role = this.role(route.roleId);
    const event = this.append(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: input.text, payload: media });
    onRecord?.();
    if (route.kind === "direct") {
      const state = ["idle", "interrupted_on_restart", "paused"].includes(room.status)
        ? this.change(room, "discussing", { pauseReason: undefined }) : room;
      this.begin(state, async (job) => {
        await this.organization.direct(job, role, input.text);
      }, [role.id], event.id, true);
    } else {
      const next = this.change(room, "discussing", { mandateEpoch: room.taskState.mandateEpoch + 1,
        organization: { request: input.text, phase: "neon", revisionCount: 0, nodes: [] }, test: input.test,
        taskSourceEventId: event.id, pauseReason: undefined, stoppedSnapshot: undefined });
      this.begin(next, (job) => this.organization.run(job), [role.id], event.id);
    }
    return event;
  }

  resume(roomId: string): RoomRecord {
    const room = this.getRoom(roomId);
    this.available(room);
    const org = room.taskState.organization;
    if (this.roomJobs(roomId).length || !org || org.phase === "done" || org.decision ||
      !["paused", "interrupted_on_restart", "awaiting_approval"].includes(room.status)) conflict("No interrupted task to resume");
    return this.restartOrganization(room, {});
  }

  dismissNotice(roomId: string): RoomRecord {
    const room = this.getRoom(roomId);
    if (this.roomJobs(roomId).length) conflict("Stop the active task before dismissing this notice");
    if (!["interrupted_on_restart", "paused", "needs_check", "awaiting_approval"].includes(room.status)) conflict("There is no room notice to dismiss");
    // Keep the task branch, worktree and chat history; only clear the blocking banner state.
    return this.change(room, "idle", { pauseReason: undefined });
  }

  decide(roomId: string, cardId: string, optionId: string): RoomRecord {
    const room = this.getRoom(roomId);
    this.available(room);
    const org = room.taskState.organization;
    const card = org?.decision;
    const selected = card?.options.find((option) => option.id === optionId);
    if (this.roomJobs(roomId).length || !card || !selected || card.id !== cardId || org?.phase !== "decision") conflict("Decision is obsolete or the option is invalid");
    return this.restartOrganization(room, { phase: card.kind === "revision_limit" && optionId === "revise" ? "astra" : org.resumePhase ?? "astra", decision: undefined, resumePhase: undefined,
      feedback: [org.feedback, "Operator decision: " + card.question, selected.id + ": " + selected.label].filter(Boolean).join("\n") },
      { kind: "human_message", actorType: "human", actorId: "operator", contentText: selected.label, payload: { cardId, optionId } });
  }

  private restartOrganization(room: RoomRecord, patch: Partial<NonNullable<TaskState["organization"]>>, event?: RoomEventInput) {
    const next = this.change(room, "discussing", { mandateEpoch: room.taskState.mandateEpoch + 1, pauseReason: undefined,
      organization: { ...room.taskState.organization!, ...patch } }, event);
    this.begin(next, (job) => this.organization.run(job), [next.taskState.team!.neonRoleId], next.taskState.taskSourceEventId);
    return next;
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

  private async drain(job: Job): Promise<void> {
    this.turns.signalRevocation(job);
    const results = await Promise.all([...job.agents.values()].map((agent) => this.turns.cancelAgent(agent)));
    const outcome = await Promise.allSettled([job.finished]);
    if (results.some(({ verifiedExited }) => !verifiedExited) || job.unverified || outcome[0]?.status === "rejected") {
      throw new ProcessExitUnconfirmedError("Could not verify all room processes exited");
    }
  }

  private backgroundFailure(roomId: string, error: unknown): void {
    const room = this.getRoom(roomId);
    const unverified = error instanceof ProcessExitUnconfirmedError || error instanceof WorkspaceProvisioningError;
    this.change(room, unverified ? "needs_check" : "paused", {
      pauseReason: errorMessage(error),
    }, system("paused", errorMessage(error)));
  }

  private revoke(room: RoomRecord, reason: string): RoomRecord {
    const updated = this.change(room, "stopping", {
      mandateEpoch: room.taskState.mandateEpoch + 1, pauseReason: reason, stoppedSnapshot: undefined,
      organization: this.stoppedOrganization(room),
      ...(room.taskState.setup?.status === "running" && { setup: { status: "interrupted", detail: reason } }),
    }, system("stopped", reason));
    for (const job of this.roomJobs(room.id)) this.turns.signalRevocation(job);
    return updated;
  }

  private async seal(roomId: string, job: Job | undefined, reason: string, target?: LiveAgent): Promise<RoomRecord> {
    const writerWasActive = job && (target?.writesTask || [...job.agents.values()].some((agent) => agent.writesTask));
    const active = this.roomJobs(roomId);
    if (job && !active.includes(job)) active.push(job);
    await Promise.all(active.map((candidate) => this.drain(candidate)));
    await this.turns.retirePool((key) => key.roomId === roomId);
    const room = this.getRoom(roomId);
    const location = !room.taskState.worktreePath && job?.created ? taskLocation(job.created) : {};
    const state = { ...room.taskState, ...location };
    if (job?.protectionFailed) throw new WorkspaceProvisioningError();
    if (state.ownedProcessIds?.some(processTreeIsAlive)) throw new ProcessExitUnconfirmedError("An owned process is still alive");
    const stoppedSnapshot = await this.delivery.taskSnapshot(state.worktreePath);
    const writer = state.organization?.nodes.findLast((node) => node.worktree === state.worktreePath && node.status === "stopped");
    if (writerWasActive && job && writer && stoppedSnapshot) {
      await this.delivery.captureStoppedCheckpoint({ ...room, taskState: state }, writer.roleId, stoppedSnapshot, job.epoch).catch((error: unknown) => {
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
        if (agent.writesTask) {
          this.revoke(room, reason);
          await this.seal(roomId, job, reason, agent);
        } else {
          const result = await this.turns.cancelAgent(agent);
          await agent.finished;
          if (!result.verifiedExited || agent.unverified) {
            throw new ProcessExitUnconfirmedError("Could not verify the stopped turn's processes exited");
          }
        }
        return { turnId, stopReason: "cancelled" };
      } catch (error) {
        if (!job.side && (agent.writesTask || this.active(job))) {
          this.backgroundFailure(roomId, error);
          if (error instanceof ProcessExitUnconfirmedError && !agent.writesTask) {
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

  private stoppedOrganization(room: RoomRecord) {
    const org = room.taskState.organization;
    if (org) return { ...org, nodes: org.nodes.map((node) => node.status === "running" ? { ...node, status: "stopped" as const, endedAt: Date.now() } : node) };
  }

  async recover(): Promise<void> {
    for (const room of this.store.listRooms()) {
      const state = room.taskState;
      const alive = state.ownedProcessIds?.filter(processTreeIsAlive);
      if (!interrupted.has(room.status) || state.organization?.decision) {
        if (alive?.length !== state.ownedProcessIds?.length) {
          this.store.updateRoom({ ...room, taskState: { ...state, ownedProcessIds: alive?.length ? alive : undefined } });
        }
        continue;
      }
      const summary = await this.delivery.taskDiff(room);
      const restartPayload = {
        previousStatus: room.status, diff: summary, testCommand: state.lastTestCommand, testExitCode: state.lastTestExitCode,
      };
      if (!state.organization || state.organization.phase === "done") {
        // A plain direct conversation has no resumable organization. Record the
        // restart for the timeline, then return the room to idle instead of
        // locking it behind a permanent "interrupted" banner.
        this.change(room, "idle", {
          mandateEpoch: state.mandateEpoch + 1, pauseReason: undefined,
          ...(state.organization && { organization: this.stoppedOrganization(room) }),
          ownedProcessIds: alive?.length ? alive : undefined,
          ...(state.setup?.status === "running" && { setup: { status: "interrupted", detail: "Daemon restarted during workspace setup" } }),
        }, system("restart_detected", "Daemon restarted; no unfinished task, room returned to idle", restartPayload),
          () => { this.retireSessions(room.id); });
        continue;
      }
      this.change(room, "interrupted_on_restart", {
        mandateEpoch: state.mandateEpoch + 1, organization: this.stoppedOrganization(room),
        ownedProcessIds: alive?.length ? alive : undefined, pauseReason: "Daemon restarted; send Continue to resume",
        ...(state.setup?.status === "running" && { setup: { status: "interrupted", detail: "Daemon restarted during workspace setup" } }),
      }, system("restart_detected", "Daemon restarted; no work was resumed", restartPayload), () => { this.retireSessions(room.id); });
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

}
