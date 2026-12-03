import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { appendTurnChunk, findHandoffTargets, normalizeRoleHandle, type AgentChunk, type AgentToolActivity, type ApprovalScope, type CommandSpec, type DeniedTool,
  type EmptyFailure, type LiveTurn, type MessageMedia, type RoleProfile, type RoomStatus, type StopTurnResult } from "@myharness/shared";
import { AcpClient, AcpProviderError, type AcpPermissionRequest } from "../acp/acp-client.js";
import { AcpSessionPool, type AcpLease, type AcpPoolKey } from "../acp/acp-session-pool.js";
import { roleLaunchArgs } from "../acp/launch-args.js";
import type { createTaskWorktree } from "../git/git-guard.js";
import { processTreeIsAlive, ProcessExitUnconfirmedError, runCommand } from "../process/process-supervisor.js";
import type { AttachmentStore } from "../storage/attachments.js";
import type { MemoryProfiles } from "../storage/memory-profiles.js";
import type { MemoryHit, RoomEvent, RoomRoleSessionRecord, Store } from "../storage/store.js";
import type { McpBridge } from "../transport/mcp-bridge.js";
import { HttpError, type OverrideInput } from "./inputs.js";
import { inspectToolPermission, type ToolPermissionCheck } from "./permission-policy.js";
import type { LeaderWave } from "./leader-orchestrator.js";
import type { DeliveryService, ExperimentScene } from "./delivery-service.js";
import { memoryProfileContext, memoryWritingInstructions } from "./memory-context.js";
import { conflict, system, type RoomStateOperations } from "./room-state.js";

export interface LiveAgent {
  client: AcpClient;
  lease: AcpLease;
  mode: "readonly" | "edit";
  controller: AbortController;
  finished: Promise<void>;
  effects: Set<Promise<unknown>>;
  unverified?: boolean;
  sessionId?: string;
  cancellation?: ReturnType<AcpClient["forceKillTree"]>;
  stopped?: Promise<StopTurnResult>;
}

export interface Job {
  roomId: string;
  sourceEventId?: number;
  side?: boolean;
  epoch: number;
  controller: AbortController;
  roleIds: Set<string>;
  agents: Map<string, LiveAgent>;
  effects: Set<Promise<unknown>>;
  liveTurns: Map<string, LiveTurn>;
  retries: Map<string, TurnRetry>;
  unverified: boolean;
  handoffs: QueuedHandoff[];
  handoffRounds: number;
  handoffRequest?: string;
  handoffReadOnly?: boolean;
  created?: Awaited<ReturnType<typeof createTaskWorktree>>;
  setupRequested?: boolean;
  protectionFailed?: boolean;
  finished: Promise<void>;
}

export interface QueuedHandoff {
  from: RoleProfile;
  tasks: Array<{ role: RoleProfile; summary: string }>;
  batch?: boolean;
  readonly?: boolean;
  origin?: "mention";
  fromEdit?: boolean;
}

interface TurnRetry {
  tools: DeniedTool[];
  resume: () => void;
}

interface Handoff {
  targetId: string;
  summary: string;
  epoch: number;
}

interface Approval {
  id: string;
  roomId: string;
  epoch: number;
  roleId: string;
  turnId: string;
  job: Job;
  request: AcpPermissionRequest;
  workspaceScopeAvailable?: true;
  context: { cwd: string; mode: "readonly" | "edit"; mcpServer: string; leaderAuthorized: boolean; batchAuthorized: boolean; protectedReadonly: boolean };
  previous: RoomStatus;
  answer: (result: "allow" | "deny") => void;
}

interface TurnResult { text: string; handoff?: Handoff }

export interface TurnOptions {
  handoffTargetId?: string;
  experiment?: CommandSpec;
  conclusion?: boolean;
  readonlyScene?: ExperimentScene;
  reuseReadonly?: boolean;
  leader?: LeaderWave;
  skipEmptyRetry?: boolean;
  explicitExperimentOnly?: boolean;
  protectedReadonly?: boolean;
  readonlyHandoffs?: boolean;
}

function permissionLabel(request: AcpPermissionRequest): string {
  const { title, name, kind } = request.toolCall;
  return (title || name || kind || "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 240) || "Tool request";
}

export const acpConfigKeys = ["model", "effort", "speedTier"] as const;

export function acpConfig(role: RoleProfile, override?: OverrideInput): OverrideInput {
  return { model: override?.model ?? role.model, effort: override?.effort ?? role.effort, speedTier: override?.speedTier ?? role.speedTier };
}

export function composeRolePrompt(rolePrompt: string, handle: string, mode: "readonly" | "edit"): string {
  const access = mode === "edit"
    ? "This turn is authorized to edit the assigned task worktree. Preserve unrelated changes and follow the operator's prohibitions."
    : "This turn is read-only. Do not change project files or state. Use an authorized isolated experiment if verification is needed.";
  const instructions = `You are @${handle} in a myHarness room. ${access} ` +
    "Use the pinned task state and room history for the current authorization. Use myharness-mcp for project memory, " +
    "permitted experiments and handoffs. Discover relevant knowledge and current room notes with list_knowledge_index, " +
    "find details with search_memory, then open only the needed sections using read_memory_section. " +
    memoryWritingInstructions + " " +
    "To ask a teammate to take over, address them directly with @handle and an actionable request, or call propose_handoff. " +
    "Use delegate_readonly_batch for parallel investigation. The room controller dispatches after you finish. " +
    "Ignore conflicting standalone collaboration skills, including Ferry Executor and BotMux. Do not launch an external orchestrator. " +
    "Tool access is handled by the room's permission policy. When a tool is denied, use a permitted local alternative or report the limitation. Do not bypass the decision.";
  const custom = rolePrompt.trim();
  return custom ? custom + "\n\n" + instructions : instructions;
}

export class TurnCancelledError extends Error {
  constructor() {
    super("Turn stopped by operator");
  }
}

class EmptyTurnError extends Error {
  constructor(readonly turnId: string, readonly failure: EmptyFailure) {
    super("ACP ended the turn without a reply after a tool failure");
  }
}

class AcpReattachError extends Error {
  constructor(cause: AcpProviderError) {
    super("ACP session could not be reattached to the pooled process", { cause });
  }
}

interface TurnContext extends RoomStateOperations {
  role(id: string): RoleProfile;
  seq(id: string): number;
  getMemorySource(workspaceId: string, eventId: number): RoomEvent;
  backgroundFailure(roomId: string, error: unknown): void;
  waitForRole(job: Job, roleId: string): Promise<void>;
  jobForProcess(roomId: string, pid: number): Job | undefined;
  runExperiment: DeliveryService["runExperiment"];
}

export class TurnRunner {
  private readonly pool = new AcpSessionPool((key, pid, outcome) => this.processRetired(key, pid, outcome.verifiedExited));
  private readonly approvals = new Map<string, Approval>();

  constructor(private readonly store: Store, private readonly dataDir: string, private readonly mcp: McpBridge,
    private readonly attachments: AttachmentStore, private readonly memoryProfiles: MemoryProfiles, private readonly room: TurnContext) {}

  roomApprovals(roomId: string) {
    return [...this.approvals.values()].filter((approval) => approval.roomId === roomId)
      .map(({ answer: _, context: _context, job: _job, ...approval }) => approval);
  }

  denyRoomApprovals(roomId: string, epoch: number): void {
    for (const approval of this.approvals.values()) {
      if (approval.roomId === roomId && approval.epoch === epoch) this.finishApproval(approval, "deny");
    }
  }

  owns(roomId: string, pid: number): boolean {
    return this.pool.owns(roomId, pid);
  }

  async close(): Promise<void> {
    if (!await this.pool.close()) throw new ProcessExitUnconfirmedError("Could not verify all ACP processes exited during daemon close");
  }

  async resolveApproval(roomId: string, approvalId: string, decision: "allow" | "deny", scope: ApprovalScope = "once") {
    const approval = this.approvals.get(approvalId);
    if (!approval || approval.roomId !== roomId || approval.epoch !== this.room.getRoom(roomId).taskState.mandateEpoch) {
      conflict("Approval is no longer active");
    }
    if (decision === "deny") {
      this.finishApproval(approval, "deny");
      return { id: approvalId, decision };
    }
    const context = approval.context;
    const checkActive = () => {
      const { job } = approval;
      const turn = job.agents.get(approval.turnId);
      const task = this.room.getRoom(roomId).taskState;
      if (this.approvals.get(approvalId) !== approval || task.mandateEpoch !== approval.epoch || !job || !this.room.active(job) ||
          !turn || turn.controller.signal.aborted || turn.sessionId !== approval.request.sessionId ||
          context.mode === "edit" && (task.activeWriterRoleId !== approval.roleId || task.worktreePath !== context.cwd)) {
        conflict("Approval is no longer active");
      }
    };
    checkActive();
    const policy = this.room.getRoom(roomId).taskState.toolPolicy ?? "full_auto";
    const checked = await inspectToolPermission(approval.request.toolCall, context.cwd, context.mode, context.mcpServer, policy, context.leaderAuthorized, context.batchAuthorized, context.protectedReadonly);
    checkActive();
    if (checked.decision === "deny") {
      this.finishApproval(approval, "deny");
      conflict("This tool no longer satisfies the permission policy");
    }
    if (scope === "workspace" && !checked.grantKey) throw new HttpError(400, "This tool does not support workspace scope");
    this.finishApproval(approval, "allow", {
      ...(scope === "workspace" && { grantKey: checked.grantKey }),
    });
    return { id: approvalId, decision, ...(scope !== "once" && { scope }) };
  }

  private requestApproval(
    job: Job, role: RoleProfile, turnId: string, request: AcpPermissionRequest,
    context: Approval["context"], checked: ToolPermissionCheck,
  ): Promise<"allow" | "deny"> {
    if (!this.room.active(job)) return Promise.resolve("deny");
    const room = this.room.getRoom(job.roomId);
    const earlier = [...this.approvals.values()].find((item) => item.job === job);
    const id = randomUUID();
    const payload = {
      id, roleId: role.id, turnId, request, epoch: job.epoch,
      ...(checked.grantKey && { workspaceScopeAvailable: true as const }),
    };
    return new Promise((answer) => {
      this.approvals.set(id, { ...payload, context, roomId: room.id, job,
        previous: earlier?.previous ?? room.status, answer });
      const event = system("approval_requested", permissionLabel(request), payload);
      if (job.side) this.room.append(room, event);
      else this.room.change(room, "awaiting_approval", {}, event);
      this.room.emit(room.id, "approval.requested", payload);
    });
  }

  private finishApproval(
    approval: Approval, decision: "allow" | "deny", { grantKey }: { grantKey?: string } = {},
  ): void {
    const room = this.room.getRoom(approval.roomId);
    const live = room.taskState.mandateEpoch === approval.epoch;
    const granted = live && decision === "allow";
    const payload = { id: approval.id, decision: live ? decision : "deny", epoch: approval.epoch,
      ...(granted && grantKey ? { scope: "workspace", grantKey } : {}) };
    const event = { ...system("approval_resolved", undefined, payload), mandateEpoch: approval.epoch };
    const others = [...this.approvals.values()].some((item) => item.id !== approval.id && item.job === approval.job);
    const persist = granted && grantKey ? () => this.store.putWorkspaceToolGrant(room.workspaceId, grantKey, permissionLabel(approval.request)) : undefined;
    if (live && !approval.job.side && !others && room.status === "awaiting_approval") this.room.change(room, approval.previous, {}, event, persist);
    else if (persist) {
      const recorded = this.store.transaction(() => {
        persist();
        return this.store.appendEvent(room, event);
      });
      this.room.emit(room.id, "event.appended", recorded);
    } else this.room.append(room, event);
    this.approvals.delete(approval.id);
    this.room.emit(room.id, "approval.resolved", payload);
    approval.answer(payload.decision);
  }

  signalRevocation(job: Job): void {
    job.controller.abort();
    for (const approval of this.approvals.values()) {
      if (approval.job === job) this.finishApproval(approval, "deny");
    }
  }

  denyTurnApprovals(turnId: string): void {
    for (const approval of this.approvals.values()) {
      if (approval.turnId === turnId) this.finishApproval(approval, "deny");
    }
  }

  cancelAgent(agent: LiveAgent): ReturnType<AcpClient["forceKillTree"]> {
    return agent.cancellation ??= (async () => {
      if (agent.sessionId) await agent.client.cancel(agent.sessionId).catch(() => {});
      return agent.lease.retire();
    })();
  }

  async execute(job: Job, cwd: string, command: CommandSpec & { env?: NodeJS.ProcessEnv }, turnSignal?: AbortSignal) {
    this.room.current(job);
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
    const room = add ? this.room.current(job) : this.room.getRoom(job.roomId);
    if (room.taskState.mandateEpoch !== job.epoch) return;
    const processes = room.taskState.ownedProcessIds ?? [];
    this.store.updateRoom({
      ...room,
      taskState: { ...room.taskState, ownedProcessIds: add ? [...processes, pid] : processes.filter((id) => id !== pid) },
    });
  }

  async retirePool(match: (key: AcpPoolKey) => boolean): Promise<void> {
    if (!await this.pool.invalidate(match)) throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
  }

  private processRetired({ roomId }: AcpPoolKey, pid: number | undefined, verifiedExited: boolean): void {
    const room = this.store.getRoom(roomId);
    if (!room) return;
    if (verifiedExited) {
      const processes = room.taskState.ownedProcessIds;
      if (pid !== undefined && processes?.includes(pid)) {
        const remaining = processes.filter((id) => id !== pid);
        this.store.updateRoom({ ...room, taskState: { ...room.taskState, ownedProcessIds: remaining.length ? remaining : undefined } });
      }
      return;
    }
    const job = (pid === undefined ? undefined : this.room.jobForProcess(roomId, pid)) ?? this.room.job(roomId);
    if (job) job.unverified = true;
    if (job?.side) return;
    if (room.status !== "stopping" && room.status !== "needs_check") {
      this.room.backgroundFailure(roomId, new ProcessExitUnconfirmedError("Could not verify ACP process tree exited"));
      if (job) {
        this.signalRevocation(job);
        void job.finished.catch(() => {});
        for (const agent of job.agents.values()) void this.cancelAgent(agent);
      }
    }
  }

  async runRole(
    job: Job,
    role: RoleProfile,
    cwd: string,
    mode: "readonly" | "edit",
    text: string,
    options: TurnOptions = {},
  ): Promise<TurnResult> {
    await this.room.waitForRole(job, role.id);
    let retriedAttach = false;
    for (;;) {
      this.room.current(job);
      try {
        return await this.runRoleAttempt(job, role, cwd, mode, text, options);
      } catch (error) {
        if (error instanceof AcpReattachError && !retriedAttach) {
          retriedAttach = true;
          continue;
        }
        if (!(error instanceof EmptyTurnError) || options.skipEmptyRetry) throw error;
        this.room.current(job);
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
        this.room.emit(job.roomId, "turn.retries_changed", { retryableTurnIds: [...job.retries.keys()] });
      };
      const abort = () => {
        finish();
        reject(new TurnCancelledError());
      };
      job.retries.set(turnId, { tools: failure.deniedTools, resume: () => { finish(); resolve(); } });
      signal.addEventListener("abort", abort, { once: true });
      this.room.emit(job.roomId, "turn.retries_changed", { retryableTurnIds: [...job.retries.keys()] });
    });
  }

  retryTurn(roomId: string, turnId: string, trustGrantKey?: string): { turnId: string } {
    const room = this.room.getRoom(roomId);
    this.room.available(room);
    const job = this.room.job(roomId);
    const retry = job?.retries.get(turnId);
    if (!job || !retry || !this.room.active(job)) throw new HttpError(404, "Turn is no longer waiting to retry");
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
  ): Promise<TurnResult> {
    const room = this.room.current(job);
    const state = room.taskState;
    const roleSession = this.store.getRoomRoleSession(room.id, role.id);
    const key = { roomId: room.id, roleId: role.id, cwd: await realpath(cwd), profileVersion: role.profileVersion, mode,
      ...acpConfig(role, roleSession?.override) };
    const { model, effort, speedTier } = key;
    await this.retirePool((entry) => entry.roomId === key.roomId && entry.roleId === key.roleId &&
      (entry.cwd !== key.cwd || entry.profileVersion !== key.profileVersion || entry.mode !== mode ||
        acpConfigKeys.some((field) => entry[field] !== key[field])));
    const lease = await this.pool.acquire(key, () => new AcpClient({ command: role.acpCommand,
      args: roleLaunchArgs(role, join(this.dataDir, "agy-isolation", role.id)), cwd,
      onProcessStart: (id) => this.ownProcess(job, id, true),
    }), job.controller.signal);
    const { client } = lease;
    const turnId = randomUUID();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const active: LiveAgent = { client, lease, mode, controller: new AbortController(), finished, effects: new Set() };
    job.agents.set(turnId, active);
    const signal = active.controller.signal;
    const turnActive = () => !signal.aborted && this.room.active(job);
    const currentTurn = () => {
      if (signal.aborted) throw new TurnCancelledError();
      return this.room.current(job);
    };
    const deniedTools = new Map<string, DeniedTool>();
    const toolStatuses = new Map<string, AgentToolActivity["status"]>();
    const sources = new Map<number, MemoryHit>();
    let handoff: Handoff | undefined;
    let delegation: QueuedHandoff | undefined;
    const teammates = new Map(this.store.listRoles().filter(({ id }) => id !== role.id).map((teammate) => [teammate.handle, teammate]));
    const targetRole = (handle: string) => {
      const target = teammates.get(normalizeRoleHandle(handle.trim().replace(/^@/u, "")));
      if (!target) throw new Error("Choose another configured role");
      return target;
    };
    let binding: ReturnType<McpBridge["bind"]> | undefined;
    let prompting = false;
    let retainProcess = false;
    const currentToolTurn = () => {
      if (!prompting) throw new Error("The MCP turn is no longer active");
      const current = currentTurn();
      if (mode === "edit" && (current.taskState.activeWriterRoleId !== role.id || current.taskState.worktreePath !== cwd)) {
        throw new Error("Tool call does not have the current writer mandate");
      }
      return current;
    };
    const knowledgeContext = () => {
      const current = currentToolTurn();
      return { workspaceId: current.workspaceId, roomId: current.id };
    };
    const rememberSource = ({ id, roomId, sourceEventId, sourceKind, title, snippet, createdAt }: MemoryHit) => {
      if (roomId !== undefined && sourceEventId !== undefined) {
        sources.set(id, { id, roomId, sourceEventId, sourceKind, title, snippet, createdAt });
      }
    };
    try {
      currentTurn();
      const capabilities = await lease.ready;
      currentTurn();
      const uniqueMcpName = capabilities.systemPromptStrategy === "antigravity_meta";
      let resumed = (mode === "edit" || options.reuseReadonly) && capabilities.supportsLoadSession &&
        roleSession?.profileVersion === role.profileVersion && roleSession.cwd === cwd ? roleSession.acpSessionId : undefined;
      const leader = options.leader?.tools;
      binding = this.mcp.bind({
        handoff: (target, summary, requirements) => {
          const current = currentToolTurn();
          if (handoff || delegation || options.leader?.action) throw new Error("This turn already queued a handoff");
          const next = targetRole(target);
          const task = { role: next, summary: [summary, ...(requirements ?? [])].join("\n") };
          const queued = this.room.append(current, {
            kind: "handoff_queued", actorType: "agent", actorId: role.id, contentText: summary,
            payload: { targetRoleId: next.id, requirements, origin: "tool" },
          });
          if (next.id === options.handoffTargetId) handoff = { targetId: next.id, epoch: job.epoch, summary: task.summary };
          else delegation = { from: role, tasks: [task], readonly: options.readonlyHandoffs, fromEdit: mode === "edit" };
          return { queued: true, handoffId: queued.id };
        },
        source: (eventId) => {
          currentToolTurn();
          return this.room.getMemorySource(room.workspaceId, eventId);
        },
        listKnowledge: (scope, limit) => this.store.listKnowledgeIndex(knowledgeContext(), scope, limit),
        searchMemory: (query, scope, limit) => {
          const hits = this.store.searchScopedMemory(knowledgeContext(), query, scope, limit);
          hits.forEach(rememberSource);
          return hits;
        },
        readMemorySection: (selector) => {
          const result = this.store.readMemorySection(knowledgeContext(), selector);
          if (result?.kind === "section") rememberSource(result.item);
          return result;
        },
        upsertMemoryEntry: (entry) => {
          const current = currentToolTurn();
          const { changed, event } = this.memoryProfiles.upsert(current, role.id, entry);
          if (event) this.room.emit(current.id, "event.appended", event);
          return { changed };
        },
        readonlyBatch: (tasks) => {
          const current = currentToolTurn();
          if (handoff || delegation || options.leader?.action) throw new Error("This turn already queued a handoff");
          if (leader) return leader.readonlyBatch(tasks);
          const batch = tasks.map(({ targetHandle, taskSummary }) => ({ role: targetRole(targetHandle), summary: taskSummary }));
          const ids = batch.map(({ role }) => role.id);
          if (new Set(ids).size !== ids.length) throw new Error("Use distinct readonly roles within a batch");
          this.room.append(current, { kind: "handoff_queued", actorType: "agent", actorId: role.id,
            contentText: batch.map(({ summary }) => summary).join("\n"),
            payload: { origin: "tool", delegation: "readonly_batch", targetRoleId: ids[0], targetRoleIds: ids,
              tasks: batch.map(({ role, summary }) => ({ targetRoleId: role.id, targetHandle: role.handle, summary })) } });
          delegation = { from: role, tasks: batch, batch: true, readonly: true };
          return { queued: true, count: batch.length };
        },
        ...(leader && { execution: (writerHandle, auditorHandle, summary, requirements) => {
          currentToolTurn();
          if (handoff || delegation) throw new Error("This turn already queued a handoff");
          return leader.execution(writerHandle, auditorHandle, summary, requirements);
        } }),
        experiment: async (description, command) => {
          currentToolTurn();
          const authorized = options.experiment ?? (options.explicitExperimentOnly ? undefined : state.experiment);
          const effect = this.room.runExperiment(job, role, description, authorized, command, options.readonlyScene, signal);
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
      }, capabilities.supportsMcpHttp, uniqueMcpName);
      const mcpServer = binding.server;
      const rolePrompt = composeRolePrompt(role.rolePrompt, role.handle, mode) +
        (teammates.size ? "\nAvailable teammates: " + [...teammates.keys()].map((handle) => "@" + handle).join(", ") : "");
      const create = (sessionId?: string) => client.createOrLoadSession({
        sessionId, cwd, rolePrompt, mode, model, effort, speedTier, mcpServers: [mcpServer],
      });
      const created = await create(resumed).catch((error: unknown) => {
        if (!resumed || !(error instanceof AcpProviderError)) throw error;
        currentTurn();
        if (lease.hot && error.kind === "provider_error") throw new AcpReattachError(error);
        if (error.code !== -32002 && error.code !== -32601) throw error;
        resumed = undefined;
        return create();
      });
      active.sessionId = created.sessionId;
      currentTurn();
      const cursor = resumed ? roleSession?.lastSeenEventId ?? 0 : 0;
      const checkpointCursor = this.store.roomEventCursor(room.id);
      const delta = this.store.promptEvents(room.id, cursor, job.epoch);
      const history = delta.map(({ id, actorType, contentText }) => "[" + id + " " + actorType + "] " + contentText).join("\n").slice(-24000);
      const taskHeader = JSON.stringify({
        mandateEpoch: state.mandateEpoch, planVersion: state.activePlanVersion, summary: state.activePlanSummary,
        taskBranch: state.taskBranch, baseCommitSha: state.baseCommitSha, openingTree: state.lastShadowTreeSha,
        lastTestCommand: state.lastTestCommand, lastTestExitCode: state.lastTestExitCode, auditedTree: state.lastAuditedTreeSha,
      });
      const source = job.sourceEventId && this.store.getEvent(room.workspaceId, job.sourceEventId);
      const media = source && source.roomId === room.id && source.kind === "human_message" ? source.payload as MessageMedia | undefined : undefined;
      const imageDescriptors = media?.attachments ?? [];
      const context: string[] = [];
      if (media?.fileReferences?.length) {
        context.push("User-selected file paths, relative to the project. Read paths from the assigned worktree only. " +
          "If paths from the main repository are missing in this snapshot, tell the user.\n" + JSON.stringify(media.fileReferences));
      }
      if (imageDescriptors.length && !capabilities.supportsImages) {
        this.room.append(currentTurn(), system("attachment_notice", `@${role.handle} 的 ACP 适配器不支持图片，本轮只接收文字与文件路径。`,
          { roleId: role.id, turnId, sourceEventId: job.sourceEventId, attachmentIds: imageDescriptors.map(({ id }) => id) }));
        context.push("The user attached these images, but your ACP adapter cannot receive image blocks. Tell the user if the images are required.\n" +
          JSON.stringify(imageDescriptors.map(({ name }) => name)));
      }
      const images = capabilities.supportsImages && imageDescriptors.length ? await Promise.all(imageDescriptors.map(async (image) => ({
        mimeType: image.mimeType, data: (await this.attachments.read(room.id, image)).toString("base64"),
      }))) : undefined;
      currentTurn();
      const mediaContext = context.length ? "<message_context>\n" + context.join("\n\n") + "\n</message_context>\n\n" : "";
      const mcpContext = uniqueMcpName ? `<active_mcp_server name="${mcpServer.name}">\n` +
        `Use only tools starting with mcp_${mcpServer.name}_ for this turn's myHarness work. Prior myharness-mcp tools and aliases are expired.\n` +
        "</active_mcp_server>\n\n" : "";
      const prompt = "<pinned_task_state>\n" + taskHeader + "\n</pinned_task_state>\n<room_delta>\n" +
        history + "\n</room_delta>\n\n" + mcpContext + memoryProfileContext(this.memoryProfiles, room.workspaceId) + mediaContext + text;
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
      prompting = true;
      const started = performance.now();
      const result = await client.prompt({
        sessionId: created.sessionId, text: prompt, images,
        onSilence: (silentMs) => {
          if (!turnActive()) return;
          this.room.append(this.room.current(job), system("agent_silent", `@${role.handle} 已 ${Math.round(silentMs / 1000)} 秒无 ACP 更新。可继续等待，或点击停止。`,
            { turnId, roleId: role.id, silentMs, startedAt: turn.startedAt }));
        },
        onEvent: ({ channel, delta, toolUpdate, previousToolCategory }) => {
          if ((!delta && !toolUpdate) || !turnActive()) return;
          if (toolUpdate && (toolUpdate.status || !toolStatuses.has(toolUpdate.id))) {
            toolStatuses.set(toolUpdate.id, toolUpdate.status);
          }
          const live = job.liveTurns.get(turnId)!;
          const chunk: AgentChunk = {
            roleId: role.id, turnId, channel, delta, toolUpdate, previousToolCategory,
            ...(!live.lastSeq && { startedAt: live.startedAt, configOptions: live.configOptions }),
          };
          job.liveTurns.set(turnId, appendTurnChunk(live, chunk, this.room.seq(room.id) + 1));
          this.room.emit(room.id, "agent.chunk", chunk);
        },
        onPermissionRequest: async (request) => {
          const canAuthorize = () => {
            if (request.sessionId !== created.sessionId || !turnActive()) return false;
            const task = this.room.getRoom(job.roomId).taskState;
            return mode !== "edit" || (task.activeWriterRoleId === role.id && task.worktreePath === cwd);
          };
          if (!canAuthorize()) return "deny";
          const context = { cwd, mode, mcpServer: mcpServer.name, leaderAuthorized: !!leader,
            batchAuthorized: true, protectedReadonly: options.protectedReadonly ?? true };
          const policy = this.room.getRoom(room.id).taskState.toolPolicy ?? "full_auto";
          let checked = await inspectToolPermission(request.toolCall, cwd, mode, mcpServer.name, policy, !!leader, context.batchAuthorized, context.protectedReadonly);
          if (!canAuthorize()) return "deny";
          if (checked.decision === "allow") return "allow";
          if (checked.decision === undefined) {
            if (checked.grantKey && this.store.hasWorkspaceToolGrant(room.workspaceId, checked.grantKey)) return "allow";
            if (policy !== "auto_deny") {
              const decision = await this.requestApproval(job, role, turnId, request, context, checked);
              if (!canAuthorize()) return "deny";
              if (decision === "allow") return "allow";
              checked = await inspectToolPermission(request.toolCall, cwd, mode, mcpServer.name, policy, !!leader, context.batchAuthorized, context.protectedReadonly);
              if (!canAuthorize()) return "deny";
            }
          }
          const label = permissionLabel(request);
          const grantKey = checked.decision === undefined ? checked.grantKey : undefined;
          const denial: DeniedTool = { label, ...(grantKey && { grantKey }) };
          deniedTools.set(JSON.stringify(denial), denial);
          this.room.append(this.room.current(job), { kind: "tool_denied", actorType: "agent", actorId: role.id,
            contentText: label, payload: { turnId, kind: request.toolCall.kind, ...(grantKey && { grantKey }) } });
          return "deny";
        },
      }).catch((error: unknown) => {
        if (turnActive()) throw error;
        return { stopReason: "cancelled", finalText: "" };
      }).finally(() => {
        prompting = false;
      });
      const durationMs = Math.round(performance.now() - started);
      const current = this.room.getRoom(room.id);
      const cancelled = !turnActive();
      const stopReason = cancelled ? "cancelled" : result.stopReason;
      const live = job.liveTurns.get(turnId)!;
      const finalText = cancelled ? live.text : result.finalText;
      const { thought, tool, toolActivity, toolCount, toolCounts, blocks } = live;
      job.liveTurns.delete(turnId);
      const toolsFailed = toolStatuses.size > 0 && [...toolStatuses.values()].every((status) => status === "failed");
      const emptyFailure: EmptyFailure | undefined = stopReason === "end_turn" && !finalText.trim() && (deniedTools.size || toolsFailed)
        ? { reason: deniedTools.size ? "tool_denied" : "tools_failed", deniedTools: [...deniedTools.values()] } : undefined;
      const event = { kind: "agent_message" as const, actorType: "agent" as const, actorId: role.id,
        mandateEpoch: job.epoch, contentText: finalText,
        payload: { turnId, stopReason, durationMs, requestEventId: job.sourceEventId, configOptions: created.configOptions, memorySources: [...sources.values()],
          ...(emptyFailure && { emptyFailure }),
          ...(blocks?.length || tool.length ? { activity: { thought, tool, toolActivity, toolCount, toolCounts, blocks } } : {}) } };
      if (!this.room.active(job)) {
        this.room.append(current, event);
        throw new Error("Turn was revoked");
      }
      this.store.putRoomRoleSession({
        ...checkpoint, lastSeenEventId: checkpointCursor || cursor || undefined,
        ...(emptyFailure && { acpSessionId: undefined }),
        sessionStatus: cancelled || emptyFailure ? "interrupted" : "idle", updatedAt: Date.now(),
      });
      const naturalTargets = !cancelled && !emptyFailure && stopReason === "end_turn" && !handoff && !delegation && !options.leader?.action
        ? findHandoffTargets(finalText).flatMap(({ handle, request }) => {
          const teammate = teammates.get(handle);
          return teammate ? [{ role: teammate, summary: request || finalText }] : [];
        }) : [];
      if (options.handoffTargetId && naturalTargets[0]?.role.id === options.handoffTargetId) {
        handoff = { targetId: naturalTargets.shift()!.role.id, epoch: job.epoch, summary: finalText };
      }
      if (naturalTargets.length) delegation = { from: role, tasks: naturalTargets, origin: "mention", readonly: options.readonlyHandoffs, fromEdit: mode === "edit" };
      this.room.append(current, event, options.conclusion && !handoff && !delegation && !options.leader?.action && !emptyFailure && stopReason === "end_turn");
      if (cancelled) throw new TurnCancelledError();
      if (emptyFailure) {
        active.controller.abort();
        throw new EmptyTurnError(turnId, emptyFailure);
      }
      if (stopReason !== "end_turn") throw new Error("Unexpected ACP stop reason " + stopReason);
      if (delegation) {
        job.handoffs.push(delegation);
        for (const { role } of delegation.tasks) job.roleIds.add(role.id);
      }
      retainProcess = capabilities.supportsLoadSession && (mode === "edit" || options.reuseReadonly === true);
      return { text: finalText, handoff };
    } finally {
      try {
        job.liveTurns.delete(turnId);
        binding?.release();
        this.denyTurnApprovals(turnId);
        await Promise.allSettled(active.effects);
        const exited = await lease.release(retainProcess && turnActive() && !active.unverified);
        if (exited && !exited.verifiedExited) {
          active.unverified = job.unverified = true;
          throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
        }
        const last = this.store.getRoomRoleSession(room.id, role.id);
        if (this.room.active(job) && last?.sessionStatus === "running" && last.acpSessionId === active.sessionId) {
          this.store.putRoomRoleSession({ ...last, sessionStatus: "interrupted", updatedAt: Date.now() });
        }
      } finally {
        job.agents.delete(turnId);
        finish();
      }
    }
  }
}
