import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { appendTurnChunk, type AgentChunk, type CommandSpec, type GitSnapshot, type LiveTurn, type RoleProfile, type RoomStatus, type TaskState, type WsEnvelope } from "@myharness/shared";
import { AcpClient, AcpConfigurationError, AcpProviderError, type AcpPermissionRequest } from "../acp/acp-client.js";
import { commitAudited, createExperimentWorktree, createTaskWorktree, diff, GitConflictError, inspectRepository, restore, snapshot } from "../git/git-guard.js";
import { processTreeIsAlive, ProcessExitUnconfirmedError, runCommand } from "../process/process-supervisor.js";
import { type MemoryHit, type RoomEvent, type RoomEventInput, type RoomRecord, type RoomRoleSessionRecord, Store } from "../storage/store.js";
import type { McpBridge } from "../transport/mcp-bridge.js";
import { HttpError, type MessageInput, type OverrideInput, type PlanInput, type RoleInput } from "./inputs.js";
import { automaticPermission } from "./permission-policy.js";

interface LiveAgent {
  client: AcpClient;
  sessionId?: string;
}

interface Job {
  roomId: string;
  epoch: number;
  controller: AbortController;
  agents: Set<LiveAgent>;
  effects: Set<Promise<unknown>>;
  liveTurns: Map<string, LiveTurn>;
  unverified: boolean;
  created?: Awaited<ReturnType<typeof createTaskWorktree>>;
  finished: Promise<void>;
}

interface Approval {
  id: string;
  roomId: string;
  epoch: number;
  roleId: string;
  request: AcpPermissionRequest;
  previous: RoomStatus;
  answer: (result: "allow" | "deny") => void;
}

interface Handoff {
  targetId: string;
  summary: string;
}

const interrupted = new Set<RoomStatus>(["discussing", "coding", "auditing", "stopping", "awaiting_approval"]);
const protectedStatuses = new Set<RoomStatus>(["stopping", "needs_check", "interrupted_on_restart"]);
const mentions = (text: string) => [...new Set([...text.matchAll(/@([a-z0-9][a-z0-9_-]*)/gi)].map((match) => match[1]!.toLowerCase()))];
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const sameSnapshot = (left: GitSnapshot, right: GitSnapshot) =>
  left.head === right.head && left.worktreeTree === right.worktreeTree && left.indexTree === right.indexTree;
const system = (kind: RoomEventInput["kind"], contentText?: string, payload?: unknown): RoomEventInput =>
  ({ kind, actorType: "system", actorId: "daemon", contentText, payload });

function conflict(message: string): never {
  throw new HttpError(409, message);
}

export class RoomRuntime {
  private readonly jobs = new Map<string, Job>();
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
    const changed = previous && (
      previous.rolePrompt !== input.rolePrompt || previous.acpCommand !== input.acpCommand ||
      previous.defaultAccess !== defaultAccess || JSON.stringify(previous.acpArgs) !== JSON.stringify(input.acpArgs)
    );
    const role = { ...input, defaultAccess, id: roleId ?? randomUUID(), profileVersion: (previous?.profileVersion ?? 1) + (changed ? 1 : 0) };
    this.store.putRole(role);
    return role;
  }

  createRoom(workspaceId: string, title: string): RoomRecord {
    this.workspace(workspaceId);
    const id = randomUUID();
    const now = Date.now();
    const room: RoomRecord = {
      id, workspaceId, title, status: "idle", createdAt: now, updatedAt: now,
      taskState: { roomId: id, mandateEpoch: 0, activePlanVersion: 0, activePlanSummary: "", consecutiveStallCount: 0 },
    };
    this.store.createRoom(room);
    return room;
  }

  async readRoom(roomId: string) {
    const room = this.getRoom(roomId);
    const { worktreePath, baseCommitSha } = room.taskState;
    const currentDiff = worktreePath && baseCommitSha
      ? await diff(worktreePath, baseCommitSha).catch((error: unknown) => ({ error: errorMessage(error) }))
      : undefined;
    const latest = this.getRoom(roomId);
    const job = this.jobs.get(roomId);
    return {
      ...latest, plan: this.store.getPlan(roomId), events: this.store.listEvents(roomId),
      sessions: this.store.listRoomRoleSessions(roomId), diff: currentDiff,
      streamSeq: this.sequences.get(roomId) ?? 0,
      liveTurns: job && job.epoch === latest.taskState.mandateEpoch ? [...job.liveTurns.values()] : [],
      pendingApprovals: [...this.approvals.values()].filter((approval) => approval.roomId === roomId)
        .map(({ answer: _, ...approval }) => approval),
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

  private append(room: RoomRecord, input: RoomEventInput): RoomEvent {
    const event = this.store.appendEvent(room, input);
    this.emit(room.id, "event.appended", event);
    return event;
  }

  private change(room: RoomRecord, status: RoomStatus, patch: Partial<TaskState>, event?: RoomEventInput, persist?: () => void): RoomRecord {
    const updated = { ...room, status, taskState: { ...room.taskState, ...patch }, updatedAt: Date.now() };
    const recorded = this.store.transaction(() => {
      this.store.updateRoom(updated);
      persist?.();
      return event && this.store.appendEvent(updated, event);
    });
    this.emit(room.id, "room.state_changed", { status, taskState: updated.taskState });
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

  private resolveRole(handle: string, roles = this.store.listRoles()): RoleProfile {
    const role = roles.find((item) => item.handle === handle.toLowerCase());
    if (!role) throw new HttpError(400, "No matching role @" + handle);
    return role;
  }

  private taskRoles(
    authorHandle: string | undefined,
    auditHandle: string | undefined,
    previous: Pick<TaskState, "writerRoleId" | "auditRoleId">,
    mentioned: string[] = [],
  ): [author: RoleProfile, auditor: RoleProfile] {
    const roles = this.store.listRoles();
    const selectedAuditor = auditHandle ? this.resolveRole(auditHandle, roles) : undefined;
    const writers = roles.filter(({ id }) => id !== selectedAuditor?.id);
    const author = authorHandle ? this.resolveRole(authorHandle, roles) : (
      writers.find(({ id }) => id === previous.writerRoleId) ??
      writers.find(({ defaultAccess }) => defaultAccess === "code") ?? writers[0]
    );
    const auditors = roles.filter(({ id }) => id !== author?.id);
    const auditor = selectedAuditor ?? auditors.find(({ id }) => id === previous.auditRoleId) ??
      auditors.find(({ defaultAccess, handle }) => defaultAccess === "audit" && mentioned.includes(handle)) ??
      auditors.find(({ defaultAccess }) => defaultAccess === "audit") ?? auditors[0];
    if (!author || !auditor) throw new HttpError(400, "Configure two distinct roles first");
    if (author.id === auditor.id) throw new HttpError(400, "Use a separate auditor");
    return [author, auditor];
  }

  private active(job: Job): boolean {
    return !job.controller.signal.aborted && this.getRoom(job.roomId).taskState.mandateEpoch === job.epoch;
  }

  private current(job: Job): RoomRecord {
    if (!this.active(job)) throw new Error("Room authorization was revoked");
    return this.getRoom(job.roomId);
  }

  private begin(room: RoomRecord, work: (job: Job) => Promise<void>): void {
    if (this.jobs.has(room.id)) conflict("A room turn is already running");
    const job: Job = {
      roomId: room.id, epoch: room.taskState.mandateEpoch, controller: new AbortController(),
      agents: new Set(), effects: new Set(), liveTurns: new Map(), unverified: false, finished: Promise.resolve(),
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
    const handles = mentions(input.text);
    const handle = input.roleHandle ?? handles[0];
    const job = this.jobs.get(room.id);
    const state = room.taskState;
    const writer = state.writerRoleId ? this.store.getRole(state.writerRoleId) : undefined;
    const raw = input.text.trim();
    const explicitlyContinues = /^(?:继续|continue|resume)[。！!.]?$/i.test(raw);
    const reviewing = /复杂|做法|方向|方案|暂停|质疑|核对|review|too complex/i.test(raw);
    let intent = input.intent;
    if (!intent) {
      if (explicitlyContinues) intent = "continue";
      else if (job && state.activeWriterRoleId && handle && handle.toLowerCase() !== writer?.handle && reviewing) intent = "interrupt";
      else if (!job && handle) {
        const taskVerb = /^(?:(?:请|帮我|麻烦|please|can you)\s*)*(?:修|改|补|实现|fix\b|patch\b|implement\b)/i
          .test(raw.replace(/^(?:@[a-z0-9_-]+[\s,，:：]*)+/i, "").trim());
        intent = taskVerb ? "start" : "discuss";
      }
    }
    const record = () => this.append(room, {
      kind: "human_message", actorType: "human", actorId: "operator", contentText: input.text,
      payload: { intent, roleHandle: input.roleHandle, experiment: input.experiment },
    });
    if (!intent) return record();
    if (intent === "interrupt") {
      if (!job || !state.activeWriterRoleId || !handle) conflict("No active writer and reviewer to interrupt");
      const reviewer = this.resolveRole(handle);
      if (reviewer.id === state.activeWriterRoleId) throw new HttpError(400, "Pick a different role for the interruption");
      const event = record();
      const continueAfterReview = /没问题就让.*继续|if.*(?:fine|ok).*continue/i.test(raw);
      void this.interrupt(room, job, reviewer, input, continueAfterReview).catch((error: unknown) => {
        this.backgroundFailure(room.id, error);
      });
      return event;
    }
    if (job) conflict("Wait for the current turn or stop it first");
    if (intent === "continue") {
      if (room.status !== "paused" && room.status !== "interrupted_on_restart" && room.status !== "awaiting_approval") {
        conflict("Room is not paused");
      }
      if (!writer || !state.auditRoleId) {
        const discussion = this.store.listEvents(roomId).findLast((event) =>
          event.kind === "human_message" && (event.payload as { intent?: string } | undefined)?.intent === "discuss");
        if (!discussion?.contentText) conflict("No previous discussion to continue");
        const input = discussion.payload as Pick<MessageInput, "roleHandle" | "experiment">;
        const original = discussion.contentText;
        const roles = (input.roleHandle ? [input.roleHandle] : mentions(original)).map((name) => this.resolveRole(name));
        if (!roles.length) conflict("No role to resume the discussion");
        const event = record();
        this.launchDiscussion(room, roles, original, input.experiment, "idle");
        return event;
      }
      const auditor = this.role(state.auditRoleId);
      const event = record();
      this.launchWriter(room, writer, auditor, input.text);
      return event;
    }
    if (protectedStatuses.has(room.status)) conflict("Send Continue to resume an interrupted task");
    if (intent === "start") {
      const [author, auditor] = this.taskRoles(handle, input.auditHandle,
        { auditRoleId: state.finalCommitSha ? undefined : state.auditRoleId }, handles);
      if (writer && !state.finalCommitSha && state.writerRoleId !== author.id) conflict("Continue the current writer or adopt a new plan");
      const event = record();
      const reset = state.finalCommitSha ? {
        taskBranch: undefined, worktreePath: undefined, baseCommitSha: undefined, finalCommitSha: undefined, lastAuditedTreeSha: undefined,
      } : {};
      const updated = this.change(room, room.status, {
        ...reset, mandateEpoch: state.mandateEpoch + 1, activePlanVersion: 0, activePlanSummary: input.text,
        writerRoleId: author.id, auditRoleId: auditor.id, test: input.test ?? state.test,
        experiment: input.experiment ?? state.experiment, consecutiveStallCount: 0,
      }, system("direct_start", input.text, { sourceEventId: event.id }), () => { this.store.supersedePlan(room.id); });
      this.launchWriter(updated, author, auditor, input.text);
      return event;
    }
    const roles = (input.roleHandle ? [input.roleHandle] : handles).map((name) => this.resolveRole(name));
    if (!roles.length) throw new HttpError(400, "Mention at least one role for discussion");
    const event = record();
    this.launchDiscussion(room, roles, input.text, input.experiment, room.status === "paused" ? "paused" : "idle");
    return event;
  }

  adoptPlan(roomId: string, input: PlanInput) {
    const room = this.getRoom(roomId);
    this.available(room);
    const source = this.store.getEvent(room.workspaceId, input.sourceEventId);
    if (source?.roomId !== roomId || !source.contentText) throw new HttpError(400, "Choose a message in this room");
    const state = room.taskState;
    const [author, auditor] = this.taskRoles(input.roleHandle, input.auditHandle, state);
    const version = this.store.latestPlanVersion(roomId) + 1;
    const plan = {
      id: randomUUID(), roomId, version, sourceEventId: source.id, summaryMd: source.contentText,
      constraints: input.constraints, status: "active" as const, createdAt: Date.now(),
    };
    const job = this.jobs.get(roomId);
    const reset = state.finalCommitSha ? {
      taskBranch: undefined, worktreePath: undefined, baseCommitSha: undefined, finalCommitSha: undefined, lastAuditedTreeSha: undefined,
    } : {};
    const updated = this.change(room, job ? "stopping" : room.status, {
      ...reset, mandateEpoch: state.mandateEpoch + 1, activePlanVersion: version,
      activePlanSummary: [plan.summaryMd, ...plan.constraints].join("\n"),
      writerRoleId: author.id, auditRoleId: auditor.id, test: input.test ?? state.test, experiment: input.experiment ?? state.experiment,
      activeWriterRoleId: undefined, consecutiveStallCount: 0,
    }, { kind: "plan_adopted", actorType: "human", actorId: "operator", contentText: plan.summaryMd, payload: plan }, () => {
      this.store.adoptPlan(plan);
      this.store.indexMemory({
        workspaceId: room.workspaceId, roomId, sourceEventId: source.id, sourceKind: "plan",
        title: "Plan v" + version, rawText: plan.summaryMd,
      });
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

  resolveApproval(roomId: string, approvalId: string, decision: "allow" | "deny") {
    const room = this.getRoom(roomId);
    const approval = this.approvals.get(approvalId);
    if (!approval || approval.roomId !== roomId || approval.epoch !== room.taskState.mandateEpoch) {
      conflict("Approval is no longer active");
    }
    this.finishApproval(approval, decision);
    return { id: approvalId, decision };
  }

  private requestApproval(job: Job, role: RoleProfile, request: AcpPermissionRequest): Promise<"allow" | "deny"> {
    if (!this.active(job)) return Promise.resolve("deny");
    const room = this.getRoom(job.roomId);
    const earlier = [...this.approvals.values()].find((item) => item.roomId === room.id);
    const id = randomUUID();
    return new Promise((answer) => {
      this.approvals.set(id, { id, roomId: room.id, epoch: job.epoch, roleId: role.id, request,
        previous: earlier?.previous ?? room.status, answer });
      const payload = { id, roleId: role.id, request, epoch: job.epoch };
      this.change(room, "awaiting_approval", {}, system("approval_requested", request.toolCall.title ?? undefined, payload));
      this.emit(room.id, "approval.requested", payload);
    });
  }

  private finishApproval(approval: Approval, decision: "allow" | "deny"): void {
    this.approvals.delete(approval.id);
    const room = this.getRoom(approval.roomId);
    const live = room.taskState.mandateEpoch === approval.epoch;
    const payload = { id: approval.id, decision: live ? decision : "deny", epoch: approval.epoch };
    const event = { ...system("approval_resolved", undefined, payload), mandateEpoch: approval.epoch };
    const others = [...this.approvals.values()].some((item) => item.roomId === room.id && item.epoch === approval.epoch);
    if (live && !others && room.status === "awaiting_approval") this.change(room, approval.previous, {}, event);
    else this.append(room, event);
    this.emit(room.id, "approval.resolved", payload);
    approval.answer(payload.decision);
  }

  private signalRevocation(job: Job): void {
    job.controller.abort();
    for (const approval of this.approvals.values()) {
      if (approval.roomId === job.roomId && approval.epoch === job.epoch) this.finishApproval(approval, "deny");
    }
  }

  private async drain(job: Job): Promise<void> {
    this.signalRevocation(job);
    const results = await Promise.all([...job.agents].map(async ({ client, sessionId }) => {
      if (sessionId) await client.cancel(sessionId).catch(() => {});
      return client.forceKillTree();
    }));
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
    }, system("stopped", reason));
    const job = this.jobs.get(room.id);
    if (job) this.signalRevocation(job);
    return updated;
  }

  private async seal(roomId: string, job: Job | undefined, reason: string): Promise<RoomRecord> {
    if (job) await this.drain(job);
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

  private async interrupt(room: RoomRecord, job: Job, reviewer: RoleProfile, input: MessageInput, autoContinue: boolean): Promise<void> {
    this.revoke(room, "Writer interrupted by operator");
    const paused = await this.seal(room.id, job, "Writer interrupted by operator");
    this.launchDiscussion(paused, [reviewer], input.text, input.experiment ?? paused.taskState.experiment, "paused", autoContinue);
  }

  async revertTurn(roomId: string, expected: GitSnapshot): Promise<RoomRecord> {
    const room = this.getRoom(roomId);
    this.available(room);
    if (this.jobs.has(roomId)) conflict("Stop the current turn before reverting");
    const { worktreePath, taskBranch, turnSnapshot, stoppedSnapshot } = room.taskState;
    if (room.status !== "paused" || !worktreePath || !turnSnapshot || !stoppedSnapshot || !sameSnapshot(stoppedSnapshot, expected)) {
      conflict("The selected stopped snapshot is no longer current");
    }
    this.maintenance.add(roomId);
    try {
      await restore(worktreePath, turnSnapshot, expected, taskBranch);
      const state = this.getRoom(roomId);
      this.emit(roomId, "diff.updated", await diff(worktreePath, state.taskState.baseCommitSha!));
      return this.change(state, "paused", {
        stoppedSnapshot: turnSnapshot, pauseReason: "Turn restored", lastAuditedTreeSha: undefined,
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
      if (!interrupted.has(room.status)) continue;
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
  }

  private launchWriter(room: RoomRecord, author: RoleProfile, auditor: RoleProfile, task: string): void {
    const coding = this.change(room, "coding", {
      activeWriterRoleId: author.id, pauseReason: undefined, stoppedSnapshot: undefined, ownedProcessIds: undefined,
    });
    this.begin(coding, (job) => this.runWriter(job, author, auditor, task));
  }

  private async runWriter(job: Job, author: RoleProfile, auditor: RoleProfile, task: string): Promise<void> {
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
    for (let round = 1; round <= 5; round++) {
      const before = await snapshot(cwd);
      room = this.current(job);
      this.change(room, "coding", {
        activeWriterRoleId: author.id, lastShadowTreeSha: before.worktreeTree, turnSnapshot: before,
        lastAuditedTreeSha: undefined, lastTestCommand: undefined, lastTestExitCode: undefined,
      }, system("code_snapshot", "Before writing turn", before));
      const written = await this.runRole(job, author, cwd, "edit", guidance, auditor.id);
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
          "Do not edit. End your reply with AUDIT_PASS on its own line if correct and complete, or AUDIT_MISSING: followed by the missing item.",
        ].filter(Boolean).join("\n\n");
        result = await this.runRole(job, auditor, copy.path, "readonly", instructions, author.id);
      } finally {
        await copy.cleanup();
      }
      room = this.current(job);
      // Some clients concatenate a progress sentence and the final verdict without a newline.
      const pass = /(?:^|[\r\n。！？.!?])\s*AUDIT_PASS[。.!]?\s*$/u.test(result.text) && !/AUDIT_MISSING\s*:/i.test(result.text) &&
        (!evidence || (evidence.code === 0 && !evidence.timedOut));
      this.append(room, { kind: "audit_verdict", actorType: "agent", actorId: auditor.id, contentText: result.text,
        payload: { pass, tree: reviewed.worktreeTree, testExitCode: evidence?.code } });
      if (pass) {
        try {
          const sha = await commitAudited(cwd, reviewed, "fix: " + room.title.replace(/[\r\n]+/g, " ").slice(0, 100),
            room.taskState.taskBranch, () => { this.current(job); });
          room = this.current(job);
          this.change(room, "idle", {
            lastAuditedTreeSha: reviewed.worktreeTree, finalCommitSha: sha, activeWriterRoleId: undefined,
          }, { kind: "commit_created", actorType: "agent", actorId: author.id, contentText: sha,
            payload: { tree: reviewed.worktreeTree, branch: room.taskState.taskBranch } });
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
      const stalled = madeProgress ? 0 : room.taskState.consecutiveStallCount + 1;
      if (stalled >= 2 || round === 5) {
        const reason = stalled >= 2 ? "Two audit rounds made no code progress" : "Reached five audit rounds";
        this.change(room, "awaiting_approval", {
          consecutiveStallCount: stalled, pauseReason: reason,
        }, system("paused", reason));
        return;
      }
      this.change(room, "coding", { activeWriterRoleId: author.id, consecutiveStallCount: stalled });
      guidance = "Address the independent audit and continue the active task.\n" + (result.handoff?.summary ?? result.text);
    }
  }

  private launchDiscussion(
    room: RoomRecord,
    roles: RoleProfile[],
    question: string,
    experiment: CommandSpec | undefined,
    after: "paused" | "idle",
    autoContinue = false,
  ): void {
    const started = this.change(room, "discussing", {});
    this.begin(started, async (job) => {
      const scene = await this.scene(this.current(job));
      const discuss = async (role: RoleProfile, prompt: string, target?: string) => {
        const copy = await createExperimentWorktree(scene.repoRoot, scene.head, scene.tree);
        try {
          this.current(job);
          const note = experiment ? "\nIf a verification is needed, call run_experiment_in_sandbox with a short description. The operator configured the command." : "";
          return await this.runRole(job, role, copy.path, "readonly", prompt + note, target, experiment);
        } finally {
          await copy.cleanup();
        }
      };
      const [primary, next] = roles;
      if (primary && next && /拉着|delegate|hand.?off/i.test(question)) {
        const result = await discuss(primary, question, next.id);
        if (result.handoff) await discuss(next, result.handoff.summary);
      } else {
        const discussed = await Promise.allSettled(roles.map((role) => discuss(role, question)));
        const failed = discussed.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      }
      const room = this.current(job);
      if (autoContinue && room.taskState.writerRoleId && room.taskState.auditRoleId) {
        const author = this.role(room.taskState.writerRoleId);
        const auditor = this.role(room.taskState.auditRoleId);
        this.change(room, "coding", { activeWriterRoleId: author.id, pauseReason: undefined });
        await this.runWriter(job, author, auditor, "Continue the active task after the operator-authorized review");
      } else {
        this.change(room, after, {}, after === "paused" ? system("paused", "Review finished; waiting for Continue") : undefined);
      }
    });
  }

  private async scene(room: RoomRecord) {
    const { worktreePath } = room.taskState;
    const { repoRoot } = this.workspace(room.workspaceId);
    if (!worktreePath) return { repoRoot, head: "HEAD", tree: undefined };
    const current = await snapshot(worktreePath);
    return { repoRoot, head: current.head, tree: current.worktreeTree };
  }

  private async execute(job: Job, cwd: string, command: CommandSpec) {
    this.current(job);
    let pid: number | undefined;
    try {
      return await runCommand(command.command, command.args, {
        cwd, signal: job.controller.signal, timeoutMs: command.timeoutMs ?? 120_000,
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
    allowedHandoff?: string,
    experiment?: CommandSpec,
  ): Promise<{ text: string; handoff?: Handoff }> {
    const room = this.current(job);
    const state = room.taskState;
    const roleSession = this.store.getRoomRoleSession(room.id, role.id);
    let pid: number | undefined;
    const client = new AcpClient({ command: role.acpCommand, args: role.acpArgs, cwd,
      onProcessStart: (id) => { pid = id; this.ownProcess(job, id, true); },
    });
    const active: LiveAgent = { client };
    job.agents.add(active);
    const turnId = randomUUID();
    const sources = new Map<number, MemoryHit>();
    let handoff: Handoff | undefined;
    let binding: ReturnType<McpBridge["bind"]> | undefined;
    try {
      const capabilities = await client.start();
      this.current(job);
      const resumed = mode === "edit" && capabilities.supportsLoadSession &&
        roleSession?.profileVersion === role.profileVersion && roleSession.cwd === cwd ? roleSession.acpSessionId : undefined;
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
      binding = this.mcp.bind({
        handoff: (target, summary, requirements) => {
          const current = this.current(job);
          const next = allowedHandoff ? this.role(allowedHandoff) : undefined;
          if (!next || next.handle !== target.toLowerCase() || handoff) throw new Error("Handoff is outside the current authorization");
          const queued = this.append(current, {
            kind: "handoff_queued", actorType: "agent", actorId: role.id, contentText: summary,
            payload: { targetRoleId: next.id, requirements },
          });
          handoff = { targetId: next.id, summary: [summary, ...(requirements ?? [])].join("\n") };
          return { queued: true, handoffId: queued.id };
        },
        search: (query, limit) => {
          this.current(job);
          const hits = this.store.searchMemory(room.workspaceId, query, limit);
          for (const hit of hits) sources.set(hit.id, hit);
          return hits;
        },
        source: (eventId) => {
          this.current(job);
          return this.getMemorySource(room.workspaceId, eventId);
        },
        experiment: async (description, command) => {
          const effect = this.runExperiment(job, role, description, experiment ?? state.experiment, command);
          job.effects.add(effect);
          try {
            return await effect;
          } finally {
            job.effects.delete(effect);
          }
        },
      }, capabilities.supportsMcpHttp);
      const mcpServer = binding.server;
      const config = { model: role.model, effort: role.effort, speedTier: role.speedTier, ...roleSession?.override };
      const created = await client.createOrLoadSession({
        sessionId: resumed, cwd, rolePrompt: role.rolePrompt, mode, ...config, mcpServers: [mcpServer],
      });
      active.sessionId = created.sessionId;
      this.current(job);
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
        onEvent: ({ channel, delta }) => {
          if (!delta || !this.active(job)) return;
          const live = job.liveTurns.get(turnId)!;
          const chunk: AgentChunk = {
            roleId: role.id, turnId, channel, delta,
            ...(!live.lastSeq && { startedAt: live.startedAt, configOptions: live.configOptions }),
          };
          job.liveTurns.set(turnId, appendTurnChunk(live, chunk, (this.sequences.get(room.id) ?? 0) + 1));
          this.emit(room.id, "agent.chunk", chunk);
        },
        onPermissionRequest: async (request) => {
          if (request.sessionId !== created.sessionId || !this.active(job)) return "deny";
          const decision = await automaticPermission(request.toolCall, cwd, mode, mcpServer.name);
          if (!this.active(job)) return "deny";
          const task = this.getRoom(job.roomId).taskState;
          if (mode === "edit" && (task.activeWriterRoleId !== role.id || task.worktreePath !== cwd)) return "deny";
          return decision ?? this.requestApproval(job, role, request);
        },
      });
      const current = this.getRoom(room.id);
      const { thought, tool } = job.liveTurns.get(turnId)!;
      job.liveTurns.delete(turnId);
      const event = { kind: "agent_message" as const, actorType: "agent" as const, actorId: role.id,
        mandateEpoch: job.epoch, contentText: result.finalText,
        payload: { turnId, stopReason: result.stopReason, configOptions: created.configOptions, memorySources: [...sources.values()],
          ...(thought || tool.length ? { activity: { thought, tool } } : {}) } };
      if (!this.active(job)) {
        this.append(current, event);
        throw new Error("Turn was revoked");
      }
      this.store.putRoomRoleSession({
        ...checkpoint, lastSeenEventId: delta.at(-1)?.id ?? (cursor || undefined), sessionStatus: "idle", updatedAt: Date.now(),
      });
      this.append(current, event);
      if (result.stopReason !== "end_turn") throw new Error("Unexpected ACP stop reason " + result.stopReason);
      return { text: result.finalText, handoff };
    } finally {
      job.liveTurns.delete(turnId);
      binding?.release();
      for (const approval of this.approvals.values()) {
        if (approval.roomId === room.id && approval.roleId === role.id && approval.epoch === job.epoch) this.finishApproval(approval, "deny");
      }
      const exited = await client.forceKillTree();
      if (!exited.verifiedExited) {
        job.unverified = true;
        throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
      }
      if (pid !== undefined) this.ownProcess(job, pid, false);
      const last = this.store.getRoomRoleSession(room.id, role.id);
      if (this.active(job) && last?.sessionStatus === "running" && last.acpSessionId === active.sessionId) {
        this.store.putRoomRoleSession({ ...last, sessionStatus: "interrupted", updatedAt: Date.now() });
      }
      job.agents.delete(active);
    }
  }

  private async runExperiment(
    job: Job, role: RoleProfile, description: string, authorized: CommandSpec | undefined, command: CommandSpec | undefined,
  ) {
    if (!authorized || (command && (command.command !== authorized.command ||
      JSON.stringify(command.args) !== JSON.stringify(authorized.args)))) {
      throw new Error("The operator did not authorize that experiment command");
    }
    const scene = await this.scene(this.current(job));
    this.current(job);
    const copy = await createExperimentWorktree(scene.repoRoot, scene.head, scene.tree);
    let result: Awaited<ReturnType<RoomRuntime["execute"]>>;
    try {
      result = await this.execute(job, copy.path, authorized);
    } finally {
      await copy.cleanup();
    }
    const current = this.current(job);
    const payload = { ...result, command: authorized, worktreePath: copy.path };
    const text = description + "\n" + result.output;
    const event = this.store.transaction(() => {
      const recorded = this.store.appendEvent(current, {
        kind: "experiment_result", actorType: "agent", actorId: role.id, contentText: text, payload,
      });
      this.store.indexMemory({
        workspaceId: current.workspaceId, roomId: current.id, sourceEventId: recorded.id, sourceKind: "experiment",
        title: description, rawText: text,
      });
      return recorded;
    });
    this.emit(current.id, "event.appended", event);
    return { ...payload, eventId: event.id };
  }
}
