import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { appendTurnChunk, findRoleMentions, heldWriterTarget, normalizeRoleHandle, resolveMessageRoutePreview, resolveMessageTaskRoles,
  type AgentChunk, type AgentToolActivity, type ApprovalScope, type CommandSpec, type ContinueTarget, type DeleteResult, type DeniedTool,
  type EmptyFailure, type GitSnapshot, type LiveTurn, type MessageRoutePreview, type PendingPlan, type PlanApproval, type RoleProfile, type RoomStatus, type RoomUpdateInput,
  type StopTurnResult, type TaskState, type WsEnvelope } from "@myharness/shared";
import { AcpClient, AcpConfigurationError, AcpProviderError, type AcpPermissionRequest } from "../acp/acp-client.js";
import { roleLaunchArgs } from "../acp/launch-args.js";
import { commitAudited, createExperimentWorktree, createTaskWorktree, currentHead, diff, GitConflictError,
  inspectRepository, removeRoomWorktrees, restore, snapshot } from "../git/git-guard.js";
import { processTreeIsAlive, ProcessExitUnconfirmedError, runCommand } from "../process/process-supervisor.js";
import { type MemoryHit, type MemoryItemInput, type RoomEvent, type RoomEventInput, type RoomRecord, type RoomRoleSessionRecord, Store } from "../storage/store.js";
import type { McpBridge } from "../transport/mcp-bridge.js";
import { HttpError, type MessageInput, type OverrideInput, type PlanInput, type RoleInput } from "./inputs.js";
import { inspectToolPermission, type ToolPermissionCheck } from "./permission-policy.js";
import { prepareAutonomousExperiment } from "./experiment-policy.js";

interface LiveAgent {
  client: AcpClient;
  mode: "readonly" | "edit";
  controller: AbortController;
  finished: Promise<void>;
  effects: Set<Promise<unknown>>;
  unverified?: boolean;
  sessionId?: string;
  cancellation?: ReturnType<AcpClient["forceKillTree"]>;
  stopped?: Promise<StopTurnResult>;
}

interface Job {
  roomId: string;
  epoch: number;
  controller: AbortController;
  roleIds: Set<string>;
  agents: Map<string, LiveAgent>;
  effects: Set<Promise<unknown>>;
  liveTurns: Map<string, LiveTurn>;
  retries: Map<string, TurnRetry>;
  unverified: boolean;
  created?: Awaited<ReturnType<typeof createTaskWorktree>>;
  finished: Promise<void>;
}

interface TurnRetry {
  tools: DeniedTool[];
  resume: () => void;
}

interface Approval {
  id: string;
  roomId: string;
  epoch: number;
  roleId: string;
  turnId: string;
  request: AcpPermissionRequest;
  roomScopeAvailable?: true;
  workspaceScopeAvailable?: true;
  context: { cwd: string; mode: "readonly" | "edit"; mcpServer: string };
  previous: RoomStatus;
  answer: (result: "allow" | "deny") => void;
}

interface Handoff {
  targetId: string;
  summary: string;
  epoch: number;
}

interface Coordination {
  lead: RoleProfile;
  reviewers: RoleProfile[];
  delivery?: { author: RoleProfile; auditor: RoleProfile };
}

interface ExperimentScene {
  repoRoot: string;
  head: string;
  tree?: string;
}

interface ReadonlyCopy {
  scene: ExperimentScene;
  ready: ReturnType<typeof createExperimentWorktree>;
  users: number;
  retired: boolean;
}

interface TurnOptions {
  handoffTargetId?: string;
  experiment?: CommandSpec;
  conclusion?: boolean;
  readonlyScene?: ExperimentScene;
  reuseReadonly?: boolean;
}

const interrupted = new Set<RoomStatus>(["discussing", "coding", "auditing", "stopping", "awaiting_approval"]);
const mentions = (text: string) => [...new Set(findRoleMentions(text).map(({ handle }) => handle))];
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
function permissionLabel(request: AcpPermissionRequest): string {
  const { title, name, kind } = request.toolCall;
  return (title || name || kind || "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 240) || "Tool request";
}
const sameSnapshot = (left: GitSnapshot, right: GitSnapshot) =>
  left.head === right.head && left.worktreeTree === right.worktreeTree && left.indexTree === right.indexTree;
const system = (kind: RoomEventInput["kind"], contentText?: string, payload?: unknown): RoomEventInput =>
  ({ kind, actorType: "system", actorId: "daemon", contentText, payload });
const auditRounds = 5;

function pendingPlan(room: RoomRecord): PendingPlan | undefined {
  const plan = room.taskState.pendingPlan;
  return room.status === "awaiting_approval" && plan?.epoch === room.taskState.mandateEpoch ? plan : undefined;
}

function conflict(message: string): never {
  throw new HttpError(409, message);
}

class TurnCancelledError extends Error {
  constructor() {
    super("Turn stopped by operator");
  }
}

class EmptyTurnError extends Error {
  constructor(readonly turnId: string, readonly failure: EmptyFailure) {
    super("ACP ended the turn without a reply after a tool failure");
  }
}

export class RoomRuntime {
  private readonly jobs = new Map<string, Job>();
  private readonly readonlyCopies = new Map<string, ReadonlyCopy>();
  private readonly approvals = new Map<string, Approval>();
  private readonly maintenance = new Set<string>();
  private readonly listeners = new Set<(event: WsEnvelope) => void>();
  private readonly sequences = new Map<string, number>();
  private closing = false;

  constructor(readonly store: Store, private readonly dataDir: string, private readonly mcp: McpBridge) {}

  subscribe(listener: (event: WsEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getRoom(id: string): RoomRecord {
    const room = this.store.getRoom(id);
    if (!room) throw new HttpError(404, "Room not found");
    return room;
  }

  private workspace(id: string) {
    const workspace = this.store.getWorkspace(id);
    if (!workspace) throw new HttpError(404, "Workspace not found");
    return workspace;
  }

  private role(id: string): RoleProfile {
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

  putRole(input: RoleInput, roleId?: string): RoleProfile {
    const previous = roleId ? this.role(roleId) : undefined;
    if (this.store.listRoles().some((role) => role.handle === input.handle && role.id !== roleId)) {
      conflict("Role handle already exists");
    }
    const defaultAccess = input.defaultAccess ?? previous?.defaultAccess ?? "discuss";
    const isolateHostPlugins = input.isolateHostPlugins ?? previous?.isolateHostPlugins;
    const changed = previous && (
      previous.handle !== input.handle || previous.displayName !== input.displayName || previous.rolePrompt !== input.rolePrompt ||
      previous.acpCommand !== input.acpCommand ||
      !!previous.isolateHostPlugins !== !!isolateHostPlugins ||
      previous.defaultAccess !== defaultAccess || JSON.stringify(previous.acpArgs) !== JSON.stringify(input.acpArgs)
    );
    const avatar = input.avatar === null ? undefined : input.avatar ?? previous?.avatar;
    const role = { ...input, avatar, defaultAccess, isolateHostPlugins, id: roleId ?? randomUUID(),
      profileVersion: (previous?.profileVersion ?? 1) + (changed ? 1 : 0) };
    this.store.putRole(role);
    return role;
  }

  createRoom(workspaceId: string, title: string): RoomRecord {
    this.workspace(workspaceId);
    const id = randomUUID();
    const now = Date.now();
    const room: RoomRecord = {
      id, workspaceId, title, status: "idle", createdAt: now, updatedAt: now,
      taskState: { roomId: id, mandateEpoch: 0, activePlanVersion: 0, activePlanSummary: "", consecutiveStallCount: 0, toolPolicy: "ask_unknown" },
    };
    this.store.createRoom(room);
    return room;
  }

  updateRoom(roomId: string, input: RoomUpdateInput): RoomRecord {
    const room = this.getRoom(roomId);
    if (this.maintenance.has(roomId)) conflict("Room is waiting for Git cleanup");
    const updated = {
      ...room, title: input.title ?? room.title, updatedAt: Date.now(),
      taskState: input.toolPolicy ? { ...room.taskState, toolPolicy: input.toolPolicy } : room.taskState,
    };
    this.store.updateRoom(updated);
    if (input.toolPolicy) {
      this.emit(roomId, "room.state_changed", { status: updated.status, taskState: updated.taskState });
      if (input.toolPolicy === "auto_deny") {
        for (const approval of this.approvals.values()) {
          if (approval.roomId === roomId && approval.epoch === updated.taskState.mandateEpoch) this.finishApproval(approval, "deny");
        }
      }
    }
    return this.getRoom(roomId);
  }

  async deleteRoom(roomId: string): Promise<DeleteResult> {
    const room = this.getRoom(roomId);
    if (this.jobs.has(roomId) || this.maintenance.has(roomId) ||
      ["coding", "auditing", "discussing", "stopping", "needs_check"].includes(room.status) ||
      room.taskState.ownedProcessIds?.some(processTreeIsAlive)) {
      conflict("Room is active or its processes need verification");
    }
    this.maintenance.add(roomId);
    try {
      await this.disposeReadonlyCopy(roomId);
      await removeRoomWorktrees(this.workspace(room.workspaceId).repoRoot, this.dataDir, roomId);
      this.store.deleteRoom(roomId);
      this.sequences.delete(roomId);
      return { id: roomId, deleted: true };
    } catch (error) {
      if (error instanceof GitConflictError) conflict(error.message);
      throw error;
    } finally {
      this.maintenance.delete(roomId);
    }
  }

  deleteRole(roleId: string): DeleteResult {
    this.role(roleId);
    if ([...this.jobs.values()].some((job) => job.roleIds.has(roleId)) ||
      this.store.listRooms().some((room) => {
        const plan = pendingPlan(room);
        return plan && [plan.coordinatorRoleId, plan.writerRoleId, plan.auditRoleId].includes(roleId) ||
          !room.taskState.finalCommitSha && [room.taskState.writerRoleId, room.taskState.auditRoleId].includes(roleId);
      })) {
      conflict("Role is still assigned to a running or unfinished task");
    }
    this.store.deleteRole(roleId);
    return { id: roleId, deleted: true };
  }

  async readRoom(roomId: string) {
    const room = this.getRoom(roomId);
    const { worktreePath, baseCommitSha } = room.taskState;
    const currentDiff = worktreePath && baseCommitSha
      ? await diff(worktreePath, baseCommitSha).catch((error: unknown) => ({ error: errorMessage(error) }))
      : undefined;
    const latest = this.getRoom(roomId);
    const job = this.jobs.get(roomId);
    const events = this.store.listEvents(roomId);
    return {
      ...latest, plan: this.store.getPlan(roomId), events,
      sessions: this.store.listRoomRoleSessions(roomId), diff: currentDiff,
      hasActiveJob: !!job, continueTarget: this.continueTarget(latest, !!job, events),
      streamSeq: this.sequences.get(roomId) ?? 0,
      retryableTurnIds: job && job.epoch === latest.taskState.mandateEpoch ? [...job.retries.keys()] : [],
      liveTurns: job && job.epoch === latest.taskState.mandateEpoch ? [...job.liveTurns.values()] : [],
      pendingApprovals: [...this.approvals.values()].filter((approval) => approval.roomId === roomId)
        .map(({ answer: _, context: _context, ...approval }) => approval),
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
    const updated = { ...room, status, taskState: { ...room.taskState, ...patch }, updatedAt: Date.now() };
    const recorded = this.store.transaction(() => {
      this.store.updateRoom(updated);
      persist?.();
      return event && this.persistEvent(updated, event);
    });
    const hasActiveJob = ["discussing", "coding", "auditing", "stopping"].includes(status) ||
      status === "awaiting_approval" && [...this.approvals.values()].some((approval) => approval.roomId === room.id);
    this.emit(room.id, "room.state_changed", {
      status, taskState: updated.taskState, hasActiveJob, continueTarget: this.continueTarget(updated, hasActiveJob),
    });
    if (recorded) this.emit(room.id, "event.appended", recorded);
    return updated;
  }

  private available(room: RoomRecord): void {
    if (this.closing || this.maintenance.has(room.id) || room.status === "stopping" || room.status === "needs_check") {
      conflict("Room is waiting for process or Git verification");
    }
    if (room.status === "interrupted_on_restart" && room.taskState.ownedProcessIds?.some(processTreeIsAlive)) {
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

  private readonlyResume(room: RoomRecord, events?: RoomEvent[]): { source: RoomEvent; roleIds: string[] } | undefined {
    if (!["paused", "interrupted_on_restart", "awaiting_approval"].includes(room.status)) return;
    const checkpoint = room.taskState.discussionResume;
    if (checkpoint) {
      const source = events?.find(({ id }) => id === checkpoint.sourceEventId) ??
        this.store.getEvent(room.workspaceId, checkpoint.sourceEventId);
      if (source?.roomId === room.id && source.kind === "human_message" && source.contentText &&
        checkpoint.roleIds.length && checkpoint.roleIds.every((id) => this.store.getRole(id))) {
        return { source, roleIds: checkpoint.roleIds };
      }
      return;
    }

    // Older rooms stored the request only in their event stream.
    const held = heldWriterTarget(room);
    if (held && room.status !== "interrupted_on_restart") return;
    const history = events ?? this.store.listEvents(room.id);
    if (held) {
      const recovered = history.findLast(({ kind }) => kind === "restart_detected")?.payload as { previousStatus?: RoomStatus } | undefined;
      if (recovered?.previousStatus !== "discussing") return;
    }
    const source = history.findLast((event) => {
      if (event.kind === "direct_start" || event.kind === "plan_adopted" || event.kind === "commit_created") return true;
      const intent = (event.payload as Partial<MessageInput> | undefined)?.intent;
      return event.kind === "human_message" && (intent === "discuss" || intent === "coordinate" || intent === "interrupt");
    });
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

  private continueTarget(room: RoomRecord, active: boolean, events?: RoomEvent[]): ContinueTarget | undefined {
    if (active || pendingPlan(room)) return;
    const readonly = this.readonlyResume(room, events);
    if (readonly) return { roleIds: readonly.roleIds, action: "discuss" };
    const held = heldWriterTarget(room);
    return held && this.store.getRole(held.roleIds[0]!) && this.store.getRole(room.taskState.auditRoleId!) ? held : undefined;
  }

  private active(job: Job): boolean {
    return !job.controller.signal.aborted && this.getRoom(job.roomId).taskState.mandateEpoch === job.epoch;
  }

  private current(job: Job): RoomRecord {
    if (!this.active(job)) throw new Error("Room authorization was revoked");
    return this.getRoom(job.roomId);
  }

  private begin(room: RoomRecord, work: (job: Job) => Promise<void>, roleIds: string[]): void {
    if (this.jobs.has(room.id)) conflict("A room turn is already running");
    const job: Job = {
      roomId: room.id, epoch: room.taskState.mandateEpoch, controller: new AbortController(), roleIds: new Set(roleIds),
      agents: new Map(), effects: new Set(), liveTurns: new Map(), retries: new Map(), unverified: false, finished: Promise.resolve(),
    };
    this.jobs.set(room.id, job);
    job.finished = Promise.resolve().then(async () => {
      try {
        await work(job);
      } finally {
        await Promise.allSettled(job.effects);
        if (job.unverified) throw new ProcessExitUnconfirmedError("Could not verify a room process exited");
      }
    }).catch((error: unknown) => {
      const current = this.getRoom(job.roomId);
      if (!this.active(job)) {
        this.append(current, { ...system("stopped", "Old turn ended after authorization was revoked"), mandateEpoch: job.epoch });
        if (error instanceof ProcessExitUnconfirmedError) throw error;
        return;
      }
      const unverified = error instanceof ProcessExitUnconfirmedError;
      const provider = error instanceof AcpProviderError;
      const blocked = provider && error.kind === "quota_exhausted";
      this.change(current, unverified ? "needs_check" : blocked ? "awaiting_approval" : "paused", {
        activeWriterRoleId: undefined, pauseReason: errorMessage(error),
      }, system(blocked ? "quota_exhausted" : "paused", errorMessage(error),
        error instanceof AcpConfigurationError ? { configOptions: error.configOptions } : undefined));
    }).finally(() => {
      if (this.jobs.get(room.id) === job) this.jobs.delete(room.id);
    });
    void job.finished.catch(() => {});
  }

  sendMessage(roomId: string, input: MessageInput) {
    const room = this.getRoom(roomId);
    this.available(room);
    const job = this.jobs.get(room.id);
    const state = room.taskState;
    const roles = this.store.listRoles();
    const route = resolveMessageRoutePreview(input, { ...room, hasActiveJob: !!job, continueTarget: this.continueTarget(room, !!job) }, roles);
    if (route.kind === "invalid") throw new HttpError(route.status, route.message);

    const record = (payload: Record<string, unknown> = {}) => this.append(room, {
      kind: "human_message", actorType: "human", actorId: "operator", contentText: input.text,
      payload: { roleHandle: input.roleHandle, experiment: input.experiment, ...payload },
    });
    switch (route.kind) {
      case "note":
        return record();
      case "delegate_plan": {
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
          this.launchWriter(room, author, auditor, input.text);
          return event;
        }
        const resume = this.readonlyResume(room);
        if (!resume?.source.contentText || !route.target.roleIds.every((id) => resume.roleIds.includes(id))) {
          conflict("No previous discussion to continue");
        }
        const previous: MessageInput = { ...(resume.source.payload as Partial<MessageInput>), text: resume.source.contentText };
        const participants = route.target.roleIds.map((id) => this.role(id));
        const fullRoute = previous.intent === "coordinate" && participants.some(({ handle }) => handle === previous.coordinatorHandle);
        if (fullRoute) {
          const restored = resolveMessageRoutePreview(previous, { ...room, status: "idle", hasActiveJob: false }, roles);
          if (restored.kind === "invalid") throw new HttpError(restored.status, restored.message);
          if (restored.kind !== "coordinate") conflict("Could not restore the previous coordination");
          const event = record({ intent: "continue", continueAction: "discuss" });
          this.launchCoordination(room, this.coordinationFromRoute(restored), previous, restored.planApproval, resume.source.id, "idle");
          return event;
        }
        const event = record({ intent: "continue", continueAction: "discuss" });
        const after = previous.intent === "interrupt" && heldWriterTarget(room) ? "paused" : "idle";
        this.launchDiscussion(room, participants, previous.text, previous.experiment, after, false, resume.source.id);
        return event;
      }
      case "start": {
        const author = this.role(route.writerRoleId);
        const auditor = this.role(route.auditRoleId);
        const event = record({ intent: "start", roleHandle: author.handle });
        const reset = state.finalCommitSha ? {
          taskBranch: undefined, worktreePath: undefined, baseCommitSha: undefined, finalCommitSha: undefined, lastAuditedTreeSha: undefined,
        } : {};
        const updated = this.change(room, room.status, {
          ...reset, mandateEpoch: state.mandateEpoch + 1, activePlanVersion: 0, activePlanSummary: input.text,
          planApproval: undefined, discussionResume: undefined,
          writerRoleId: author.id, auditRoleId: auditor.id, test: input.test ?? state.test,
          experiment: input.experiment ?? state.experiment, consecutiveStallCount: 0,
        }, system("direct_start", input.text, { sourceEventId: event.id }), () => { this.store.supersedePlan(room.id); });
        this.launchWriter(updated, author, auditor, input.text);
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
        const event = record({ intent: "discuss" });
        this.launchDiscussion(room, route.roleIds.map((id) => this.role(id)), input.text, input.experiment, "idle", false, event.id);
        return event;
      }
    }
  }

  adoptPlan(roomId: string, input: PlanInput, approval: PlanApproval = "confirm") {
    const room = this.getRoom(roomId);
    this.available(room);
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
      if (input.roleHandle && input.roleHandle !== author.handle || input.auditHandle && input.auditHandle !== auditor.handle) {
        throw new HttpError(400, "The pending proposal already has an operator-authorized writer and auditor");
      }
      const { plan, updated } = this.activatePlan(room, source, {
        ...input, test: input.test ?? draft.test, experiment: input.experiment ?? draft.experiment,
        constraints: [draft.request, ...input.constraints],
      }, author, auditor, "coding", approval, { mandateEpoch: state.mandateEpoch + 1, activeWriterRoleId: author.id });
      this.begin(updated, (active) => this.finishCoordinatedDelivery(active, lead, author, auditor, draft.request, plan.summaryMd),
        [lead.id, author.id, auditor.id]);
      return plan;
    }
    const [author, auditor] = this.taskRoles(input.roleHandle, input.auditHandle, state);
    const { plan, updated } = this.activatePlan(room, source, {
      ...input, test: input.test ?? state.test, experiment: input.experiment ?? state.experiment,
    }, author, auditor, job ? "stopping" : room.status, approval, {
      mandateEpoch: state.mandateEpoch + 1, activeWriterRoleId: undefined,
    });
    if (job) {
      this.signalRevocation(job);
      void this.drain(job).then(() => {
        const current = this.getRoom(roomId);
        if (current.taskState.mandateEpoch !== updated.taskState.mandateEpoch) return;
        this.retireSessions(roomId);
        const recovered = !current.taskState.worktreePath && job.created
          ? this.change(current, current.status, this.taskLocation(job.created)) : current;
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

  overrideRole(roomId: string, roleId: string, input: OverrideInput) {
    const room = this.getRoom(roomId);
    this.available(room);
    if (this.jobs.has(roomId)) conflict("Pause the active turn before changing model settings");
    const role = this.role(roleId);
    const previous = this.store.getRoomRoleSession(roomId, roleId);
    const override = Object.values(input).some((value) => value !== undefined) ? input : undefined;
    const session = { ...previous, roomId, roleId, profileVersion: previous?.profileVersion ?? role.profileVersion,
      override, sessionStatus: previous?.sessionStatus ?? "idle", updatedAt: Date.now() };
    const event = this.store.transaction(() => {
      this.store.putRoomRoleSession(session);
      return this.store.appendEvent(room, system("model_switched", "Room model settings updated", { roleId, override }));
    });
    this.emit(roomId, "event.appended", event);
    return { roomId, roleId, ...override };
  }

  async resolveApproval(roomId: string, approvalId: string, decision: "allow" | "deny", scope: ApprovalScope = "once") {
    const approval = this.approvals.get(approvalId);
    if (!approval || approval.roomId !== roomId || approval.epoch !== this.getRoom(roomId).taskState.mandateEpoch) {
      conflict("Approval is no longer active");
    }
    if (decision === "deny") {
      this.finishApproval(approval, "deny");
      return { id: approvalId, decision };
    }
    const context = approval.context;
    const checkActive = () => {
      const job = this.jobs.get(roomId);
      const turn = job?.agents.get(approval.turnId);
      const task = this.getRoom(roomId).taskState;
      if (this.approvals.get(approvalId) !== approval || task.mandateEpoch !== approval.epoch || !job || !this.active(job) ||
          !turn || turn.controller.signal.aborted || turn.sessionId !== approval.request.sessionId ||
          context.mode === "edit" && (task.activeWriterRoleId !== approval.roleId || task.worktreePath !== context.cwd)) {
        conflict("Approval is no longer active");
      }
    };
    checkActive();
    const checked = await inspectToolPermission(approval.request.toolCall, context.cwd, context.mode, context.mcpServer);
    checkActive();
    if (checked.decision === "deny") {
      this.finishApproval(approval, "deny");
      conflict("This tool no longer satisfies the permission policy");
    }
    if (scope === "room" && !checked.roomPrefix) throw new HttpError(400, "This tool does not support room scope");
    if (scope === "workspace" && !checked.grantKey) throw new HttpError(400, "This tool does not support workspace scope");
    this.finishApproval(approval, "allow", {
      ...(scope === "room" && { commandPrefix: checked.roomPrefix }),
      ...(scope === "workspace" && { grantKey: checked.grantKey }),
    });
    return { id: approvalId, decision, ...(scope !== "once" && { scope }) };
  }

  private requestApproval(
    job: Job, role: RoleProfile, turnId: string, request: AcpPermissionRequest,
    context: Approval["context"], checked: ToolPermissionCheck,
  ): Promise<"allow" | "deny"> {
    if (!this.active(job)) return Promise.resolve("deny");
    const room = this.getRoom(job.roomId);
    const earlier = [...this.approvals.values()].find((item) => item.roomId === room.id);
    const id = randomUUID();
    const payload = {
      id, roleId: role.id, turnId, request, epoch: job.epoch,
      ...(checked.roomPrefix && { roomScopeAvailable: true as const }),
      ...(checked.grantKey && { workspaceScopeAvailable: true as const }),
    };
    return new Promise((answer) => {
      this.approvals.set(id, { ...payload, context, roomId: room.id,
        previous: earlier?.previous ?? room.status, answer });
      this.change(room, "awaiting_approval", {}, system("approval_requested", permissionLabel(request), payload));
      this.emit(room.id, "approval.requested", payload);
    });
  }

  private finishApproval(
    approval: Approval, decision: "allow" | "deny", { commandPrefix, grantKey }: { commandPrefix?: string; grantKey?: string } = {},
  ): void {
    const room = this.getRoom(approval.roomId);
    const live = room.taskState.mandateEpoch === approval.epoch;
    const granted = live && decision === "allow";
    const payload = { id: approval.id, decision: live ? decision : "deny", epoch: approval.epoch,
      ...(granted && commandPrefix ? { scope: "room", commandPrefix } : {}),
      ...(granted && grantKey ? { scope: "workspace", grantKey } : {}) };
    const event = { ...system("approval_resolved", undefined, payload), mandateEpoch: approval.epoch };
    const others = [...this.approvals.values()].some((item) => item.id !== approval.id && item.roomId === room.id && item.epoch === approval.epoch);
    const persist = granted && grantKey ? () => this.store.putWorkspaceToolGrant(room.workspaceId, grantKey, permissionLabel(approval.request)) : undefined;
    if (live && !others && room.status === "awaiting_approval") this.change(room, approval.previous, {}, event, persist);
    else if (persist) {
      const recorded = this.store.transaction(() => {
        persist();
        return this.persistEvent(room, event);
      });
      this.emit(room.id, "event.appended", recorded);
    } else this.append(room, event);
    this.approvals.delete(approval.id);
    this.emit(room.id, "approval.resolved", payload);
    approval.answer(payload.decision);
  }

  private signalRevocation(job: Job): void {
    job.controller.abort();
    for (const approval of this.approvals.values()) {
      if (approval.roomId === job.roomId && approval.epoch === job.epoch) this.finishApproval(approval, "deny");
    }
  }

  private denyTurnApprovals(turnId: string): void {
    for (const approval of this.approvals.values()) {
      if (approval.turnId === turnId) this.finishApproval(approval, "deny");
    }
  }

  private cancelAgent(agent: LiveAgent): ReturnType<AcpClient["forceKillTree"]> {
    return agent.cancellation ??= (async () => {
      if (agent.sessionId) await agent.client.cancel(agent.sessionId).catch(() => {});
      return agent.client.forceKillTree();
    })();
  }

  private async drain(job: Job, target?: LiveAgent): Promise<void> {
    this.signalRevocation(job);
    const results = await Promise.all((target ? [target] : [...job.agents.values()]).map((agent) => this.cancelAgent(agent)));
    const outcome = await Promise.allSettled([job.finished]);
    if (results.some(({ verifiedExited }) => !verifiedExited) || job.unverified || outcome[0]?.status === "rejected") {
      throw new ProcessExitUnconfirmedError("Could not verify all room processes exited");
    }
  }

  private backgroundFailure(roomId: string, error: unknown): void {
    const room = this.getRoom(roomId);
    const unverified = error instanceof ProcessExitUnconfirmedError;
    this.change(room, unverified ? "needs_check" : "paused", {
      pauseReason: errorMessage(error), activeWriterRoleId: undefined,
    }, system("paused", errorMessage(error)));
  }

  private revoke(room: RoomRecord, reason: string): RoomRecord {
    const updated = this.change(room, "stopping", {
      mandateEpoch: room.taskState.mandateEpoch + 1, activeWriterRoleId: undefined, pauseReason: reason, stoppedSnapshot: undefined,
      pendingPlan: undefined,
    }, system("stopped", reason));
    const job = this.jobs.get(room.id);
    if (job) this.signalRevocation(job);
    return updated;
  }

  private async seal(roomId: string, job: Job | undefined, reason: string, target?: LiveAgent): Promise<RoomRecord> {
    if (job) await this.drain(job, target);
    const room = this.getRoom(roomId);
    const location = !room.taskState.worktreePath && job?.created ? this.taskLocation(job.created) : {};
    const state = { ...room.taskState, ...location };
    if (state.ownedProcessIds?.some(processTreeIsAlive)) throw new ProcessExitUnconfirmedError("An owned process is still alive");
    const stoppedSnapshot = state.worktreePath ? await snapshot(state.worktreePath) : undefined;
    const paused = this.change(room, "paused", { ...location, stoppedSnapshot, pauseReason: reason, ownedProcessIds: undefined },
      system("paused", reason, stoppedSnapshot), () => { this.retireSessions(roomId); });
    if (state.worktreePath && state.baseCommitSha) this.emit(roomId, "diff.updated", await diff(state.worktreePath, state.baseCommitSha, stoppedSnapshot));
    return paused;
  }

  async stop(roomId: string): Promise<RoomRecord> {
    const room = this.getRoom(roomId);
    if (!this.closing) this.available(room);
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
    const job = this.jobs.get(roomId);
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
          this.denyTurnApprovals(turnId);
          const result = await this.cancelAgent(agent);
          await agent.finished;
          if (!result.verifiedExited || agent.unverified) {
            throw new ProcessExitUnconfirmedError("Could not verify the stopped turn's processes exited");
          }
        }
        return { turnId, stopReason: "cancelled" };
      } catch (error) {
        if (agent.mode === "edit" || this.active(job)) this.backgroundFailure(roomId, error);
        throw new HttpError(409, errorMessage(error));
      }
    })();
    return agent.stopped;
  }

  private async interrupt(room: RoomRecord, job: Job, reviewer: RoleProfile, input: MessageInput, autoContinue: boolean,
    sourceEventId: number): Promise<void> {
    this.revoke(room, "Writer interrupted by operator");
    const paused = await this.seal(room.id, job, "Writer interrupted by operator");
    this.launchDiscussion(paused, [reviewer], input.text, input.experiment ?? paused.taskState.experiment, "paused", autoContinue, sourceEventId);
  }

  async revertTurn(roomId: string, expected: GitSnapshot): Promise<RoomRecord> {
    const room = this.getRoom(roomId);
    this.available(room);
    if (this.jobs.has(roomId)) conflict("Stop the current turn before reverting");
    const { worktreePath, taskBranch, turnSnapshot, stoppedSnapshot } = room.taskState;
    const heldWhileIdle = room.status === "idle" && !!heldWriterTarget(room);
    if ((room.status !== "paused" && !heldWhileIdle) || !worktreePath || !turnSnapshot || !stoppedSnapshot || !sameSnapshot(stoppedSnapshot, expected)) {
      conflict("The selected stopped snapshot is no longer current");
    }
    this.maintenance.add(roomId);
    try {
      await restore(worktreePath, turnSnapshot, expected, taskBranch);
      const state = this.getRoom(roomId);
      this.emit(roomId, "diff.updated", await diff(worktreePath, state.taskState.baseCommitSha!));
      return this.change(state, heldWhileIdle ? "idle" : "paused", {
        stoppedSnapshot: turnSnapshot, pauseReason: heldWhileIdle ? undefined : "Turn restored", lastAuditedTreeSha: undefined,
        lastTestCommand: undefined, lastTestExitCode: undefined,
      }, system("code_snapshot", "Worktree and index restored", turnSnapshot));
    } catch (error) {
      if (error instanceof GitConflictError) return conflict(error.message);
      throw error;
    } finally {
      this.maintenance.delete(roomId);
    }
  }

  async recover(): Promise<void> {
    for (const room of this.store.listRooms()) {
      if (!interrupted.has(room.status) || pendingPlan(room)) continue;
      const state = room.taskState;
      const summary = state.worktreePath && state.baseCommitSha
        ? await diff(state.worktreePath, state.baseCommitSha).catch((error: unknown) => ({ error: errorMessage(error) }))
        : undefined;
      this.change(room, "interrupted_on_restart", {
        mandateEpoch: state.mandateEpoch + 1, activeWriterRoleId: undefined,
        ownedProcessIds: state.ownedProcessIds?.filter(processTreeIsAlive), pauseReason: "Daemon restarted; send Continue to resume",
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

  private taskLocation({ worktreePath, branch, baseCommitSha }: Awaited<ReturnType<typeof createTaskWorktree>>) {
    return { worktreePath, taskBranch: branch, baseCommitSha };
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.jobs.keys()].map((roomId) => this.stop(roomId)));
    await Promise.all([...this.readonlyCopies].filter(([, copy]) => copy.users === 0)
      .map(([roomId]) => this.disposeReadonlyCopy(roomId)));
  }

  private launchWriter(room: RoomRecord, author: RoleProfile, auditor: RoleProfile, task: string): void {
    const coding = this.change(room, "coding", {
      activeWriterRoleId: author.id, pauseReason: undefined, stoppedSnapshot: undefined, ownedProcessIds: undefined, discussionResume: undefined,
    });
    this.begin(coding, (job) => this.runWriter(job, author, auditor, task), [author.id, auditor.id]);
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

  private async disposeReadonlyCopy(roomId: string): Promise<void> {
    const copy = this.readonlyCopies.get(roomId);
    if (!copy) return;
    if (copy.users) conflict("The readonly worktree is still in use");
    await (await copy.ready).cleanup();
    this.readonlyCopies.delete(roomId);
  }

  private async acquireReadonlyCopy(roomId: string, scene: ExperimentScene) {
    let copy = this.readonlyCopies.get(roomId);
    if (!copy || copy.scene.repoRoot !== scene.repoRoot || copy.scene.head !== scene.head || copy.scene.tree !== scene.tree) {
      const previous = copy;
      if (previous) previous.retired = true;
      const ready = (async () => {
        if (previous && previous.users === 0) await (await previous.ready).cleanup();
        return createExperimentWorktree(scene.repoRoot, scene.head, scene.tree);
      })();
      copy = { scene, ready, users: 0, retired: false };
      this.readonlyCopies.set(roomId, copy);
    }
    const entry = copy;
    entry.users++;
    let worktree: Awaited<ReadonlyCopy["ready"]>;
    try {
      worktree = await entry.ready;
    } catch (error) {
      entry.users--;
      if (this.readonlyCopies.get(roomId) === entry) this.readonlyCopies.delete(roomId);
      throw error;
    }
    return {
      path: worktree.path,
      release: async () => {
        entry.users--;
        if (entry.retired && entry.users === 0) await worktree.cleanup();
      },
    };
  }

  private async discussTurn(
    job: Job, role: RoleProfile, text: string, experiment?: CommandSpec, target?: RoleProfile, conclusion = true,
  ) {
    const scene = await this.scene(this.current(job));
    this.current(job);
    const copy = await this.acquireReadonlyCopy(job.roomId, scene);
    try {
      this.current(job);
      const note = experiment
        ? "\nIf verification is needed, use run_experiment_in_sandbox with a description and omit command to use operator-approved argv."
        : "";
      return await this.runRole(job, role, copy.path, "readonly", text + note, {
        handoffTargetId: target?.id, experiment, conclusion, readonlyScene: scene, reuseReadonly: true,
      });
    } finally {
      if (!job.unverified) await copy.release();
    }
  }

  private launchCoordination(
    room: RoomRecord, order: Coordination, input: MessageInput, approval: PlanApproval, sourceEventId: number,
    after: "paused" | "idle",
  ): void {
    const readonlyRoleIds = [order.lead.id, ...order.reviewers.map(({ id }) => id)];
    const roleIds = [...readonlyRoleIds, ...(order.delivery ? [order.delivery.author.id, order.delivery.auditor.id] : [])];
    const started = this.change(room, "discussing", {
      mandateEpoch: room.taskState.mandateEpoch + 1, pauseReason: undefined,
      discussionResume: { sourceEventId, roleIds: readonlyRoleIds },
    });
    this.begin(started, async (job) => {
      const { lead, reviewers, delivery } = order;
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
        const source = this.append(current, system("plan_proposed", summary, roles));
        if (approval === "confirm") {
          const draft: PendingPlan = { ...roles, epoch: job.epoch, sourceEventId: source.id, summary, request: input.text,
            test: input.test, experiment: input.experiment };
          this.change(current, "awaiting_approval", { pendingPlan: draft, planApproval: approval, pauseReason: "Awaiting plan confirmation" });
          return;
        }
        this.activatePlan(current, source, { sourceEventId: source.id, constraints: [input.text], test: input.test, experiment: input.experiment },
          delivery.author, delivery.auditor, "coding", approval, { activeWriterRoleId: delivery.author.id });
        await this.finishCoordinatedDelivery(job, lead, delivery.author, delivery.auditor, briefing, summary);
        return;
      }
      await this.discussTurn(job, lead, briefing + "\nGive the user the final conclusion and evidence. Do not delegate another turn.", input.experiment);
      this.change(this.current(job), after, { discussionResume: undefined });
    }, roleIds);
  }

  private async finishCoordinatedDelivery(job: Job, lead: RoleProfile, author: RoleProfile, auditor: RoleProfile, briefing: string, summary: string) {
    await this.runWriter(job, author, auditor, briefing + "\n\nAuthorized execution plan:\n" + summary, "discussing");
    const current = this.current(job);
    const committed = current.taskState.finalCommitSha;
    if (!committed) return;
    if (auditor.id !== lead.id) this.queueControllerHandoff(job, auditor, lead, "Report reviewed local delivery " + committed);
    await this.discussTurn(job, lead, briefing + "\n\nThe independent audit passed. Local commit: " + committed +
      "\nGive the user the final conclusion and evidence. Do not delegate another turn.", current.taskState.experiment);
    this.change(this.current(job), "idle", {});
  }

  private async runWriter(job: Job, author: RoleProfile, auditor: RoleProfile, task: string, afterDelivery: "idle" | "discussing" = "idle"): Promise<void> {
    let room = this.current(job);
    const workspace = this.workspace(room.workspaceId);
    if (!room.taskState.worktreePath) {
      const parent = join(this.dataDir, "worktrees");
      await mkdir(parent, { recursive: true });
      this.current(job);
      const name = room.id + "-" + job.epoch;
      job.created = await createTaskWorktree(workspace.repoRoot, join(parent, name), "feat/myharness-" + name);
      room = this.change(this.current(job), "coding", this.taskLocation(job.created));
    }
    const cwd = room.taskState.worktreePath!;
    const base = room.taskState.baseCommitSha!;
    let guidance = task;
    let previousIssue: string | undefined;
    let stalled = 0;
    for (let round = 1; round <= auditRounds; round++) {
      const before = await snapshot(cwd);
      room = this.current(job);
      this.change(room, "coding", {
        activeWriterRoleId: author.id, lastShadowTreeSha: before.worktreeTree, turnSnapshot: before,
        lastAuditedTreeSha: undefined, lastTestCommand: undefined, lastTestExitCode: undefined,
      }, system("code_snapshot", "Before writing turn", before));
      const written = await this.runRole(job, author, cwd, "edit", guidance, { handoffTargetId: auditor.id });
      room = this.current(job);
      const test = room.taskState.test;
      let evidence: Awaited<ReturnType<typeof runCommand>> | undefined;
      if (test) {
        evidence = await this.execute(job, cwd, test);
        room = this.current(job);
        this.change(room, "coding", {
          lastTestCommand: JSON.stringify([test.command, ...test.args]), lastTestExitCode: evidence.code ?? undefined,
        }, system("test_result", "Task verification finished", { command: test, ...evidence }));
      }
      const reviewed = await snapshot(cwd);
      this.current(job);
      if (reviewed.head !== before.head) throw new GitConflictError("Task HEAD changed during the writer turn");
      const exactDiff = await diff(cwd, base, reviewed);
      room = this.current(job);
      if (!written.handoff) this.queueControllerHandoff(job, author, auditor, "Review the actual code changes and verification", round);
      this.change(room, "auditing", { activeWriterRoleId: undefined });
      this.emit(room.id, "diff.updated", exactDiff);
      const copy = await createExperimentWorktree(workspace.repoRoot, reviewed.head, reviewed.worktreeTree);
      let result: Awaited<ReturnType<RoomRuntime["runRole"]>>;
      try {
        this.current(job);
        const evidenceText = evidence && test ? JSON.stringify({ command: test, ...evidence }) : "No validation command was configured";
        const instructions = [
          written.handoff?.summary, "Independently review the changed code and verification. Your Git worktree is a disposable review copy.",
          "Base commit: " + base, "Audited worktree tree: " + reviewed.worktreeTree, "Git diff --stat:\n" + exactDiff.stat,
          "Changed files:\n" + exactDiff.files.join("\n"), "Git patch:\n" + exactDiff.patch.slice(0, 36000),
          "Actual command and result:\n" + evidenceText.slice(0, 18000),
          "Do not edit. Check the operator's explicit requirements and prohibitions. End the reply with AUDIT_PASS on its own line if correct and complete. Otherwise use AUDIT_MISSING: stable-issue-key | details. Use the same key for the same unresolved issue in later rounds.",
        ].filter(Boolean).join("\n\n");
        result = await this.runRole(job, auditor, copy.path, "readonly", instructions, {
          handoffTargetId: author.id,
          readonlyScene: { repoRoot: workspace.repoRoot, head: reviewed.head, tree: reviewed.worktreeTree },
        });
      } finally {
        await copy.cleanup();
      }
      room = this.current(job);
      // Some clients concatenate a progress sentence and the final verdict without a newline.
      const missing = result.text.match(/(?:^|[\r\n。！？.!?])\s*AUDIT_MISSING\s*[:：]\s*(\S[\s\S]*)$/i)?.[1]?.trim();
      const testFailed = !!evidence && (evidence.code !== 0 || evidence.timedOut);
      const issue = missing ?? (testFailed ? "verification | Fix the failed verification command and exit result." : undefined);
      const issueKey = issue?.split("|", 1)[0]?.trim().toLowerCase().replace(/\s+/g, " ");
      const pass = /(?:^|[\r\n。！？.!?])\s*AUDIT_PASS[。.!]?\s*$/u.test(result.text) &&
        !/AUDIT_MISSING/i.test(result.text) && !issue;
      this.append(room, { kind: "audit_verdict", actorType: "agent", actorId: auditor.id, contentText: result.text,
        payload: { pass, round, issueKey, tree: reviewed.worktreeTree, testExitCode: evidence?.code } });
      if (pass) {
        try {
          const sha = await commitAudited(cwd, reviewed, "fix: " + room.title.replace(/[\r\n]+/g, " ").slice(0, 100),
            room.taskState.taskBranch, () => { this.current(job); });
          room = this.current(job);
          this.change(room, afterDelivery, {
            lastAuditedTreeSha: reviewed.worktreeTree, finalCommitSha: sha, activeWriterRoleId: undefined,
          }, { kind: "commit_created", actorType: "agent", actorId: author.id, contentText: sha,
            payload: { tree: reviewed.worktreeTree, branch: room.taskState.taskBranch,
              summary: result.text, testExitCode: evidence?.code } });
          return;
        } catch (error) {
          if (!(error instanceof GitConflictError)) throw error;
          this.change(this.current(job), "paused", {
            pauseReason: "Worktree changed after audit; review again", lastAuditedTreeSha: undefined,
          }, system("paused", error.message));
          return;
        }
      }
      const madeProgress = before.worktreeTree !== reviewed.worktreeTree;
      room = this.current(job);
      stalled = !issueKey || madeProgress ? 0 : issueKey === previousIssue ? stalled + 1 : 1;
      previousIssue = issueKey;
      if (!issue || stalled >= 2 || round === auditRounds) {
        const reason = !issue ? "Could not identify a valid independent audit verdict" :
          stalled >= 2 ? "Two audit rounds made no code progress on the same issue" : "Reached five audit rounds";
        this.change(room, "awaiting_approval", {
          consecutiveStallCount: stalled, pauseReason: reason,
        }, system("paused", reason, { issueKey, round, detail: issue }));
        return;
      }
      if (!result.handoff) this.queueControllerHandoff(job, auditor, author, issue, round);
      this.change(room, "coding", { activeWriterRoleId: author.id, consecutiveStallCount: stalled });
      guidance = "Address the independent audit and continue the active task.\nAUDIT_MISSING: " + issue +
        (result.handoff ? "\nRepair handoff: " + result.handoff.summary : "");
    }
  }

  private launchDiscussion(
    room: RoomRecord,
    roles: RoleProfile[],
    question: string,
    experiment: CommandSpec | undefined,
    after: "paused" | "idle",
    autoContinue: boolean,
    sourceEventId: number,
  ): void {
    const started = this.change(room, "discussing", {
      pauseReason: undefined, discussionResume: { sourceEventId, roleIds: roles.map(({ id }) => id) },
    });
    this.begin(started, async (job) => {
      const discussed = await Promise.allSettled(roles.map((role) => this.discussTurn(job, role, question, experiment)));
      for (const result of discussed) {
        if (result.status === "rejected" && !(result.reason instanceof TurnCancelledError)) throw result.reason;
      }
      const room = this.current(job);
      if (autoContinue && discussed.every((result) => result.status === "fulfilled") && room.taskState.writerRoleId && room.taskState.auditRoleId) {
        const author = this.role(room.taskState.writerRoleId);
        const auditor = this.role(room.taskState.auditRoleId);
        this.change(room, "coding", { activeWriterRoleId: author.id, pauseReason: undefined, discussionResume: undefined });
        await this.runWriter(job, author, auditor, "Continue the active task after the operator-authorized review");
      } else {
        const writerId = room.taskState.writerRoleId;
        const reason = after === "paused" && writerId ? `复核已结束，@${this.role(writerId).handle} 的编码任务仍挂起` : undefined;
        this.change(room, after, { pauseReason: reason, discussionResume: undefined }, reason ? system("paused", reason) : undefined);
      }
    }, [...roles.map(({ id }) => id), ...(autoContinue
      ? [room.taskState.writerRoleId, room.taskState.auditRoleId].filter((id): id is string => !!id) : [])]);
  }

  private async scene(room: RoomRecord): Promise<ExperimentScene> {
    const { worktreePath } = room.taskState;
    const { repoRoot } = this.workspace(room.workspaceId);
    if (!worktreePath) return { repoRoot, head: await currentHead(repoRoot), tree: undefined };
    const current = await snapshot(worktreePath);
    return { repoRoot, head: current.head, tree: current.worktreeTree };
  }

  private async execute(job: Job, cwd: string, command: CommandSpec & { env?: NodeJS.ProcessEnv }, turnSignal?: AbortSignal) {
    this.current(job);
    const signal = turnSignal ? AbortSignal.any([job.controller.signal, turnSignal]) : job.controller.signal;
    let pid: number | undefined;
    try {
      return await runCommand(command.command, command.args, {
        cwd, env: command.env, signal, timeoutMs: command.timeoutMs ?? 120_000,
        onProcessStart: (id) => { pid = id; this.ownProcess(job, id, true); },
      });
    } catch (error) {
      if (error instanceof ProcessExitUnconfirmedError) job.unverified = true;
      throw error;
    } finally {
      if (pid !== undefined && !processTreeIsAlive(pid)) this.ownProcess(job, pid, false);
    }
  }

  private ownProcess(job: Job, pid: number, add: boolean): void {
    const room = add ? this.current(job) : this.getRoom(job.roomId);
    if (room.taskState.mandateEpoch !== job.epoch) return;
    const processes = room.taskState.ownedProcessIds ?? [];
    this.store.updateRoom({
      ...room,
      taskState: { ...room.taskState, ownedProcessIds: add ? [...processes, pid] : processes.filter((id) => id !== pid) },
    });
  }

  private async runRole(
    job: Job,
    role: RoleProfile,
    cwd: string,
    mode: "readonly" | "edit",
    text: string,
    options: TurnOptions = {},
  ): Promise<{ text: string; handoff?: Handoff }> {
    for (;;) {
      this.current(job);
      try {
        return await this.runRoleAttempt(job, role, cwd, mode, text, options);
      } catch (error) {
        if (!(error instanceof EmptyTurnError)) throw error;
        this.current(job);
        await this.waitForTurnRetry(job, error);
      }
    }
  }

  private waitForTurnRetry(job: Job, { turnId, failure }: EmptyTurnError): Promise<void> {
    const signal = job.controller.signal;
    return new Promise((resolve, reject) => {
      const finish = () => {
        signal.removeEventListener("abort", abort);
        job.retries.delete(turnId);
        this.emit(job.roomId, "turn.retries_changed", { retryableTurnIds: [...job.retries.keys()] });
      };
      const abort = () => {
        finish();
        reject(new TurnCancelledError());
      };
      job.retries.set(turnId, { tools: failure.deniedTools, resume: () => { finish(); resolve(); } });
      signal.addEventListener("abort", abort, { once: true });
      this.emit(job.roomId, "turn.retries_changed", { retryableTurnIds: [...job.retries.keys()] });
    });
  }

  retryTurn(roomId: string, turnId: string, trustGrantKey?: string): { turnId: string } {
    const room = this.getRoom(roomId);
    this.available(room);
    const job = this.jobs.get(roomId);
    const retry = job?.retries.get(turnId);
    if (!job || !retry || !this.active(job)) throw new HttpError(404, "Turn is no longer waiting to retry");
    if (trustGrantKey !== undefined) {
      const grant = retry.tools.find(({ grantKey }) => grantKey === trustGrantKey);
      if (!grant) throw new HttpError(400, "This tool cannot be trusted from the selected turn");
      this.store.putWorkspaceToolGrant(room.workspaceId, trustGrantKey, grant.label);
    }
    retry.resume();
    return { turnId };
  }

  private async runRoleAttempt(
    job: Job,
    role: RoleProfile,
    cwd: string,
    mode: "readonly" | "edit",
    text: string,
    options: TurnOptions = {},
  ): Promise<{ text: string; handoff?: Handoff }> {
    const room = this.current(job);
    const state = room.taskState;
    const roleSession = this.store.getRoomRoleSession(room.id, role.id);
    let pid: number | undefined;
    const client = new AcpClient({ command: role.acpCommand, args: roleLaunchArgs(role, join(this.dataDir, "agy-isolation", role.id)), cwd,
      onProcessStart: (id) => { pid = id; this.ownProcess(job, id, true); },
    });
    const turnId = randomUUID();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const active: LiveAgent = { client, mode, controller: new AbortController(), finished, effects: new Set() };
    job.agents.set(turnId, active);
    const signal = active.controller.signal;
    const turnActive = () => !signal.aborted && this.active(job);
    const currentTurn = () => {
      if (signal.aborted) throw new TurnCancelledError();
      return this.current(job);
    };
    const streamedText: string[] = [];
    const deniedTools = new Map<string, DeniedTool>();
    const toolStatuses = new Map<string, AgentToolActivity["status"]>();
    const sources = new Map<number, MemoryHit>();
    let handoff: Handoff | undefined;
    let binding: ReturnType<McpBridge["bind"]> | undefined;
    try {
      const capabilities = await client.start();
      currentTurn();
      let resumed = (mode === "edit" || options.reuseReadonly) && capabilities.supportsLoadSession &&
        roleSession?.profileVersion === role.profileVersion && roleSession.cwd === cwd ? roleSession.acpSessionId : undefined;
      binding = this.mcp.bind({
        handoff: (target, summary, requirements) => {
          const current = currentTurn();
          const next = options.handoffTargetId ? this.role(options.handoffTargetId) : undefined;
          if (!next || next.handle !== target.trim().replace(/^@/, "").toLowerCase() || handoff) {
            throw new Error("Handoff is outside the current authorization");
          }
          const queued = this.append(current, {
            kind: "handoff_queued", actorType: "agent", actorId: role.id, contentText: summary,
            payload: { targetRoleId: next.id, requirements, origin: "tool" },
          });
          handoff = { targetId: next.id, epoch: job.epoch, summary: [summary, ...(requirements ?? [])].join("\n") };
          return { queued: true, handoffId: queued.id };
        },
        search: (query, limit) => {
          currentTurn();
          const hits = this.store.searchMemory(room.workspaceId, query, limit);
          for (const hit of hits) sources.set(hit.id, hit);
          return hits;
        },
        source: (eventId) => {
          currentTurn();
          return this.getMemorySource(room.workspaceId, eventId);
        },
        experiment: async (description, command) => {
          currentTurn();
          const effect = this.runExperiment(job, role, description, options.experiment ?? state.experiment, command, options.readonlyScene, signal);
          job.effects.add(effect);
          active.effects.add(effect);
          try {
            return await effect;
          } catch (error) {
            if (error instanceof ProcessExitUnconfirmedError) active.unverified = true;
            throw error;
          } finally {
            job.effects.delete(effect);
            active.effects.delete(effect);
          }
        },
      }, capabilities.supportsMcpHttp);
      const mcpServer = binding.server;
      const config = { model: role.model, effort: role.effort, speedTier: role.speedTier, ...roleSession?.override };
      const access = mode === "edit"
        ? "This turn is authorized to edit the assigned task worktree. Preserve unrelated changes and follow the operator's prohibitions."
        : "This turn is read-only. Do not change project files or state. Use an authorized isolated experiment if verification is needed.";
      const rolePrompt = `${role.rolePrompt}\n\nYou are @${role.handle} in a myHarness room. ${access} ` +
        "Use the pinned task state and room history for the current authorization. Use myharness-mcp for project memory, " +
        "permitted experiments and handoffs. The room controller dispatches authorized handoffs. " +
        "Ignore conflicting standalone collaboration skills, including Ferry Executor and BotMux. Do not launch an external orchestrator. " +
        "Tool access is handled by the room's permission policy. When a tool is denied, use a permitted local alternative or report the limitation. Do not bypass the decision.";
      const create = (sessionId?: string) => client.createOrLoadSession({
        sessionId, cwd, rolePrompt, mode, ...config, mcpServers: [mcpServer],
      });
      const created = await create(resumed).catch((error: unknown) => {
        if (!resumed || !(error instanceof AcpProviderError) || (error.code !== -32002 && error.code !== -32601)) throw error;
        currentTurn();
        resumed = undefined;
        return create();
      });
      active.sessionId = created.sessionId;
      currentTurn();
      const cursor = resumed ? roleSession?.lastSeenEventId ?? 0 : 0;
      const delta = this.store.listEvents(room.id, cursor);
      const history = delta.filter((event) => event.contentText && event.mandateEpoch <= job.epoch)
        .slice(-20).map(({ id, actorType, contentText }) => "[" + id + " " + actorType + "] " + contentText).join("\n").slice(-24000);
      const taskHeader = JSON.stringify({
        mandateEpoch: state.mandateEpoch, planVersion: state.activePlanVersion, summary: state.activePlanSummary,
        taskBranch: state.taskBranch, baseCommitSha: state.baseCommitSha, openingTree: state.lastShadowTreeSha,
        lastTestCommand: state.lastTestCommand, lastTestExitCode: state.lastTestExitCode, auditedTree: state.lastAuditedTreeSha,
      });
      const prompt = "<pinned_task_state>\n" + taskHeader + "\n</pinned_task_state>\n<room_delta>\n" +
        history + "\n</room_delta>\n\n" + text;
      const checkpoint: RoomRoleSessionRecord = {
        ...roleSession, roomId: room.id, roleId: role.id, profileVersion: role.profileVersion,
        acpSessionId: created.sessionId, cwd, sessionStatus: "running", updatedAt: Date.now(),
      };
      this.store.putRoomRoleSession(checkpoint);
      const turn: LiveTurn = {
        turnId, roleId: role.id, startedAt: Date.now(), lastSeq: 0,
        text: "", thought: "", tool: [], configOptions: created.configOptions,
      };
      job.liveTurns.set(turnId, turn);
      const result = await client.prompt({
        sessionId: created.sessionId, text: prompt,
        onEvent: ({ channel, delta, toolUpdate }) => {
          if ((!delta && !toolUpdate) || !turnActive()) return;
          if (channel === "text") streamedText.push(delta);
          if (toolUpdate && (toolUpdate.status || !toolStatuses.has(toolUpdate.id))) {
            toolStatuses.set(toolUpdate.id, toolUpdate.status);
          }
          const live = job.liveTurns.get(turnId)!;
          const chunk: AgentChunk = {
            roleId: role.id, turnId, channel, delta, toolUpdate,
            ...(!live.lastSeq && { startedAt: live.startedAt, configOptions: live.configOptions }),
          };
          job.liveTurns.set(turnId, appendTurnChunk(live, chunk, (this.sequences.get(room.id) ?? 0) + 1));
          this.emit(room.id, "agent.chunk", chunk);
        },
        onPermissionRequest: async (request) => {
          const canAuthorize = () => {
            if (request.sessionId !== created.sessionId || !turnActive()) return false;
            const task = this.getRoom(job.roomId).taskState;
            return mode !== "edit" || (task.activeWriterRoleId === role.id && task.worktreePath === cwd);
          };
          if (!canAuthorize()) return "deny";
          const context = { cwd, mode, mcpServer: mcpServer.name };
          let checked = await inspectToolPermission(request.toolCall, cwd, mode, mcpServer.name);
          if (!canAuthorize()) return "deny";
          if (checked.decision === "allow") return "allow";
          if (checked.decision === undefined) {
            if (checked.roomPrefix && this.store.hasRoomCommandGrant(room.id, checked.roomPrefix) ||
                checked.grantKey && this.store.hasWorkspaceToolGrant(room.workspaceId, checked.grantKey)) return "allow";
            if (this.getRoom(room.id).taskState.toolPolicy !== "auto_deny") {
              const decision = await this.requestApproval(job, role, turnId, request, context, checked);
              if (!canAuthorize()) return "deny";
              if (decision === "allow") return "allow";
              checked = await inspectToolPermission(request.toolCall, cwd, mode, mcpServer.name);
              if (!canAuthorize()) return "deny";
            }
          }
          const label = permissionLabel(request);
          const grantKey = checked.decision === undefined ? checked.grantKey : undefined;
          const denial: DeniedTool = { label, ...(grantKey && { grantKey }) };
          deniedTools.set(JSON.stringify(denial), denial);
          this.append(this.current(job), { kind: "tool_denied", actorType: "agent", actorId: role.id,
            contentText: label, payload: { turnId, kind: request.toolCall.kind, ...(grantKey && { grantKey }) } });
          return "deny";
        },
      }).catch((error: unknown) => {
        if (turnActive()) throw error;
        return { stopReason: "cancelled", finalText: "" };
      });
      const current = this.getRoom(room.id);
      const cancelled = !turnActive();
      const stopReason = cancelled ? "cancelled" : result.stopReason;
      const finalText = cancelled ? streamedText.join("") : result.finalText;
      const { thought, tool, toolActivity } = job.liveTurns.get(turnId)!;
      job.liveTurns.delete(turnId);
      const toolsFailed = toolStatuses.size > 0 && [...toolStatuses.values()].every((status) => status === "failed");
      const emptyFailure: EmptyFailure | undefined = stopReason === "end_turn" && !finalText.trim() && (deniedTools.size || toolsFailed)
        ? { reason: deniedTools.size ? "tool_denied" : "tools_failed", deniedTools: [...deniedTools.values()] } : undefined;
      const event = { kind: "agent_message" as const, actorType: "agent" as const, actorId: role.id,
        mandateEpoch: job.epoch, contentText: finalText,
        payload: { turnId, stopReason, configOptions: created.configOptions, memorySources: [...sources.values()],
          ...(emptyFailure && { emptyFailure }),
          ...(thought || tool.length || toolActivity?.length ? { activity: { thought, tool, toolActivity } } : {}) } };
      if (!this.active(job)) {
        this.append(current, event);
        throw new Error("Turn was revoked");
      }
      this.store.putRoomRoleSession({
        ...checkpoint, lastSeenEventId: delta.at(-1)?.id ?? (cursor || undefined),
        ...(emptyFailure && { acpSessionId: undefined }),
        sessionStatus: cancelled || emptyFailure ? "interrupted" : "idle", updatedAt: Date.now(),
      });
      this.append(current, event, options.conclusion && !handoff && !emptyFailure && stopReason === "end_turn");
      if (cancelled) throw new TurnCancelledError();
      if (emptyFailure) {
        active.controller.abort();
        throw new EmptyTurnError(turnId, emptyFailure);
      }
      if (stopReason !== "end_turn") throw new Error("Unexpected ACP stop reason " + stopReason);
      return { text: finalText, handoff };
    } finally {
      try {
        job.liveTurns.delete(turnId);
        binding?.release();
        this.denyTurnApprovals(turnId);
        if (signal.aborted) await Promise.allSettled(active.effects);
        const exited = await client.forceKillTree();
        if (!exited.verifiedExited) {
          active.unverified = job.unverified = true;
          throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
        }
        if (pid !== undefined) this.ownProcess(job, pid, false);
        const last = this.store.getRoomRoleSession(room.id, role.id);
        if (this.active(job) && last?.sessionStatus === "running" && last.acpSessionId === active.sessionId) {
          this.store.putRoomRoleSession({ ...last, sessionStatus: "interrupted", updatedAt: Date.now() });
        }
      } finally {
        job.agents.delete(turnId);
        finish();
      }
    }
  }

  private async runExperiment(
    job: Job, role: RoleProfile, description: string, authorized: CommandSpec | undefined, command: CommandSpec | undefined,
    readonlyScene?: ExperimentScene,
    turnSignal?: AbortSignal,
  ) {
    turnSignal?.throwIfAborted();
    if (authorized && command && (command.command !== authorized.command ||
      JSON.stringify(command.args) !== JSON.stringify(authorized.args))) {
      throw new Error("The operator did not authorize that experiment command");
    }
    if (!authorized && (!readonlyScene || !command)) throw new Error("Provide a permitted read-only Git experiment or obtain operator authorization");
    const requested = (authorized ?? command)!;
    const current = this.current(job);
    const scene = readonlyScene ?? await this.scene(current);
    this.current(job);
    const copy = await createExperimentWorktree(scene.repoRoot, scene.head, scene.tree, { indexOnly: !authorized });
    let result: Awaited<ReturnType<RoomRuntime["execute"]>>;
    try {
      turnSignal?.throwIfAborted();
      const executable = authorized ?? await prepareAutonomousExperiment(copy.path, requested);
      result = await this.execute(job, copy.path, executable, turnSignal);
    } finally {
      await copy.cleanup();
    }
    const payload = { ...result, command: requested, worktreePath: copy.path, autonomous: !authorized };
    const text = description + "\n" + result.output;
    turnSignal?.throwIfAborted();
    const completed = this.current(job);
    const event = this.store.transaction(() => {
      const recorded = this.store.appendEvent(completed, {
        kind: "experiment_result", actorType: "agent", actorId: role.id, contentText: text, payload,
      });
      this.store.indexMemory({
        workspaceId: completed.workspaceId, roomId: completed.id, sourceEventId: recorded.id, sourceKind: "experiment",
        title: description, rawText: text,
      });
      return recorded;
    });
    this.emit(completed.id, "event.appended", event);
    return { ...payload, eventId: event.id };
  }
}
