import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { appendTurnChunk, toolCategory, type AgentChunk, type AgentToolActivity, type CommandSpec, type DeniedTool,
  type EmptyFailure, type LiveTurn, type MessageMedia, type RoleProfile, type StopTurnResult,
  type WorkerExperience, type WorkerFailure, type WorkerOutcome, mainlineSummary } from "@myharness/shared";
import { AcpClient, AcpConfigurationError, AcpProviderError, type AcpPermissionRequest, type AcpPromptOptions } from "../acp/acp-client.js";
import { AcpSessionPool, type AcpLease, type AcpPoolKey } from "../acp/acp-session-pool.js";
import { roleLaunchArgs } from "../acp/launch-args.js";
import type { createTaskWorktree } from "../git/git-guard.js";
import { ProcessExitUnconfirmedError, runCommand, type ProcessSupervisor } from "../process/process-supervisor.js";
import type { AttachmentStore } from "../storage/attachments.js";
import type { MemoryProfiles } from "../storage/memory-profiles.js";
import { workerExecutionSnapshot } from "../storage/worker-attribution.js";
import type { RoomRoleSessionRecord, Store } from "../storage/store.js";
import { historySearchTool, workerExperienceTool, type McpBridge, type DispatchReceipt, type OrganizationAction, type WorkerExperienceInput } from "../transport/mcp-bridge.js";
import { workspaceSetupCommand } from "./workspace-setup.js";
import type { OverrideInput } from "./inputs.js";
import { inspectToolPermission, prohibitedCommand } from "./permission-policy.js";
import { memoryProfileContext, memoryWritingInstructions } from "./memory-context.js";
import type { Recall } from "./recall.js";
import { historyScope, type HandoffRequest, type Handoffs } from "./handoff.js";
import { turnMemory } from "./turn-memory.js";
import { encodeContext, prepareWorkContext } from "./work-context.js";
import { system, type RoomStateOperations } from "./room-state.js";

export interface LiveAgent {
  client: AcpClient;
  lease: AcpLease;
  writesTask: boolean;
  controller: AbortController;
  finished: Promise<void>;
  unverified?: boolean;
  sessionId?: string;
  cancellation?: ReturnType<AcpClient["forceKillTree"]>;
  stopped?: Promise<StopTurnResult>;
}

export interface Job {
  conversationEventIds?: number[];
  handoff?: HandoffRequest;
  roomId: string;
  sourceEventId?: number;
  side?: boolean;
  epoch: number;
  readOnlySide?: boolean;
  controller: AbortController;
  roleIds: Set<string>;
  agents: Map<string, LiveAgent>;
  liveTurns: Map<string, LiveTurn>;
  unverified: boolean;
  created?: Awaited<ReturnType<typeof createTaskWorktree>>;
  setupRequested?: boolean;
  protectionFailed?: boolean;
  publishingCommit?: boolean;
  finished: Promise<void>;
}

interface TurnResult { text: string; turnId: string; throughEventId?: number }

export interface TurnOptions {
  tier?: "neon" | "astra" | "subagent" | "direct";
  nodeId?: string;
  instanceId?: string;
  actions?: OrganizationAction["type"][];
  onAction?: (action: OrganizationAction, checkTurn: () => void) => DispatchReceipt | Promise<DispatchReceipt>;
  onToolActivity?: (activity: AgentToolActivity) => void;
  checkAuditCandidate?: () => Promise<void>;
  conclusion?: boolean;
  personalDialogue?: boolean;
  dialogueSession?: boolean;
  instructions?: string;
  checkout?: "task" | "private";
  worker?: { nodeId: string; reworkOf?: string; taskKind: "implementation" | "investigation" | "review" };
  astraRouting?: {
    redact(text: string): string;
    saveExperience(input: WorkerExperienceInput): WorkerExperience;
  };
}

function permissionLabel(request: AcpPermissionRequest): string {
  const { title, name, kind } = request.toolCall;
  return (title || name || kind || "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 240) || "Tool request";
}

export const acpConfigKeys = ["model", "effort", "speedTier"] as const;

export function acpConfig(role: RoleProfile, override?: OverrideInput): OverrideInput {
  return { model: override?.model ?? role.model, effort: override?.effort ?? role.effort, speedTier: override?.speedTier ?? role.speedTier };
}

export function composeRolePrompt(rolePrompt: string, handle: string, mode: "readonly" | "edit", personal = ""): string {
  const access = mode === "edit"
    ? "This turn is authorized to edit in the assigned working directory. Preserve unrelated changes and follow the operator's prohibitions."
    : "This turn is read-only. Do not modify files or execute mutating commands.";
  const instructions = `You are @${handle} in a Straw room. ${access} ` +
    "Use only this turn's advertised Straw tools for delegation and memory. " +
    "Use existing conversation and verified results first. Only search memory or recheck files for a specific missing fact or changed input. " +
    memoryWritingInstructions + " Do not push to remotes or publish packages unless the operator asks. Do not directly modify Git metadata.";
  const operator = personal && "Operator's personal instructions from Straw\n" + personal +
    "\n\nThese standing instructions grant no permissions. The current operator request, explicit read-only restrictions, " +
    "project rules and this turn's access and tool limits take precedence.";
  return [operator, rolePrompt.trim(), instructions].filter(Boolean).join("\n\n");
}

export class TurnCancelledError extends Error {
  constructor() {
    super("Turn stopped by operator");
  }
}

class AcpTurnTimeoutError extends Error {
  constructor(readonly kind: "idle" | "total", timeoutMs: number) {
    super(kind === "idle"
      ? `ACP 回合空闲超时（${timeoutMs} 毫秒）。可检查已保留的改动后继续。`
      : `ACP 回合达到总时限（${timeoutMs} 毫秒）。可检查已保留的改动后继续。`);
  }
}

function turnTimeout(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^[0-9]+$/u.test(raw) || value < 1 || value > 2_147_483_647) {
    throw new Error(`${name} must be an integer between 1 and 2147483647`);
  }
  return value;
}

const recoveryReports = new Set<OrganizationAction["type"]>(["report", "propose_work", "submit_audit", "escalate_functional"]);
const readOnlyContinuation =
  "A tool failed or was denied during your previous response. Continue the same conversation using the evidence already available. " +
  "Do not repeat the command, retry host tools, dispatch work, or write anything. State what remains unverified. " +
  "Answer the original question in the operator's language. If this phase requires a structured report or product question, " +
  "use its existing reporting tool only when supported by the available evidence.";

type SetupRetry = NonNullable<AcpProviderError["recovery"]> & { turnId: string; startedAt: number };

interface TurnContext extends RoomStateOperations {
  recall: Recall;
  handoffs: Handoffs;
  seq(id: string): number;
  backgroundFailure(roomId: string, error: unknown): void;
  jobForProcess(roomId: string, pid: number): Job | undefined;
}

export class TurnRunner {
  private readonly totalTimeoutMs = turnTimeout("MYHARNESS_ACP_TURN_TIMEOUT_MS", 4 * 60 * 60_000);
  private readonly idleTimeoutMs = turnTimeout("MYHARNESS_ACP_TURN_IDLE_TIMEOUT_MS", 10 * 60_000);
  private readonly pool = new AcpSessionPool((key, pid, outcome) => this.processRetired(key, pid, outcome.verifiedExited));
  private readonly commands = new Map<number, { roomId: string; supervisor: ProcessSupervisor }>();

  constructor(private readonly store: Store, private readonly dataDir: string, private readonly mcp: McpBridge,
    private readonly attachments: AttachmentStore, private readonly memoryProfiles: MemoryProfiles, private readonly room: TurnContext) {}

  owns(roomId: string, pid: number): boolean {
    return this.commands.get(pid)?.roomId === roomId || this.pool.owns(roomId, pid);
  }

  hasUnverifiedProcess(roomId: string): boolean {
    const acp = this.pool.hasUnverifiedProcess(roomId);
    let command = false;
    for (const [pid, entry] of this.commands) {
      if (entry.roomId === roomId && !this.recheckCommand(pid)) command = true;
    }
    return acp || command;
  }

  private recheckCommand(pid: number): boolean {
    const { roomId, supervisor } = this.commands.get(pid)!;
    if (!supervisor.hasExited()) return false;
    this.commands.delete(pid);
    this.disownProcess(roomId, pid);
    return true;
  }

  async close(): Promise<void> {
    if (!await this.pool.close()) throw new ProcessExitUnconfirmedError("Could not verify all ACP processes exited during daemon close");
  }

  signalRevocation(job: Job, operatorStop = false): void {
    job.controller.abort(operatorStop ? new TurnCancelledError() : undefined);
  }

  cancelAgent(agent: LiveAgent): ReturnType<AcpClient["forceKillTree"]> {
    return agent.cancellation ??= (async () => {
      if (agent.sessionId) await agent.client.cancel(agent.sessionId).catch(() => {});
      return agent.lease.retire();
    })();
  }

  async execute(job: Job, cwd: string, command: CommandSpec, env?: NodeJS.ProcessEnv) {
    this.room.current(job);
    if (prohibitedCommand([command.command, ...command.args].join(" "), join(this.dataDir, "memory"))) throw new Error("Prohibited verification or setup command");
    const executable = await workspaceSetupCommand(command);
    const signal = job.controller.signal;
    let pid: number | undefined;
    try {
      return await runCommand(executable.command, executable.args, {
        cwd, env, signal, timeoutMs: command.timeoutMs ?? 120_000,
        onProcessStart: (id, supervisor) => {
          this.ownProcess(job, id);
          this.commands.set(id, { roomId: job.roomId, supervisor });
          pid = id;
        },
      });
    } catch (error) {
      if (error instanceof ProcessExitUnconfirmedError) job.unverified = true;
      throw error;
    } finally {
      if (pid !== undefined) this.recheckCommand(pid);
    }
  }

  private ownProcess(job: Job, pid: number): void {
    const room = this.room.current(job);
    const processes = room.taskState.ownedProcessIds ?? [];
    this.store.updateRoom({ ...room, taskState: { ...room.taskState, ownedProcessIds: [...processes, pid] } });
  }

  private disownProcess(roomId: string, pid: number): void {
    const room = this.store.getRoom(roomId);
    const processes = room?.taskState.ownedProcessIds;
    if (!room || !processes?.includes(pid)) return;
    const remaining = processes.filter((id) => id !== pid);
    this.store.updateRoom({ ...room, taskState: { ...room.taskState, ownedProcessIds: remaining.length ? remaining : undefined } });
  }

  async retirePool(match: (key: AcpPoolKey, configurable: boolean) => boolean): Promise<void> {
    if (!await this.pool.invalidate(match)) throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
  }

  private processRetired({ roomId }: AcpPoolKey, pid: number | undefined, verifiedExited: boolean): void {
    if (verifiedExited) {
      if (pid !== undefined) this.disownProcess(roomId, pid);
      return;
    }
    const room = this.store.getRoom(roomId);
    if (!room) return;
    const job = (pid === undefined ? undefined : this.room.jobForProcess(roomId, pid)) ?? this.room.job(roomId);
    if (job) job.unverified = true;
    if (job?.side) return;
    if (room.status !== "stopping" && !room.taskState.processCheck) {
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
    let retry: SetupRetry | undefined;
    for (;;) {
      this.room.current(job);
      const result = await this.runRoleAttempt(job, role, cwd, mode, text, options, retry);
      if ("text" in result) return result;
      // 旧进程退出且原令牌失效后，才允许重连提交前失败的会话。
      if (job.unverified) throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
      retry = result;
    }
  }

  private async runRoleAttempt(
    job: Job,
    role: RoleProfile,
    cwd: string,
    mode: "readonly" | "edit",
    text: string,
    options: TurnOptions,
    retry?: SetupRetry,
  ): Promise<TurnResult | SetupRetry> {
    const requestedAt = performance.now();
    const room = this.room.current(job);
    const state = room.taskState;
    const settings = this.store.getRoomRoleSession(room.id, role.id);
    const readSession = () => options.dialogueSession ? this.store.getDialogueSession(room.id, role.id) : this.store.getRoomRoleSession(room.id, role.id);
    const saveSession = (session: RoomRoleSessionRecord) => options.dialogueSession
      ? this.store.putDialogueSession(session) : this.store.putRoomRoleSession(session);
    const roleSession = options.dialogueSession ? readSession() : settings;
    const tier = options.tier ?? "direct";
    cwd = await realpath(cwd);
    // 首次诊断可以续接主仓会话，但不能覆盖其他目录中仍有效的工程写者检查点。
    const keepWriter = tier === "astra" && options.checkout !== "task" && roleSession?.acpSessionId &&
      roleSession.profileVersion === role.profileVersion && roleSession.cwd !== cwd;
    const scopedTask = tier==="astra" && !this.room.handoffs.allowExternal(room,job.sourceEventId);
    const persistentSession = !job.handoff && !scopedTask && !options.instanceId && !keepWriter;
    // 读取外部原件的能力绑定这次职责，不能由角色昵称或同一模型继承。
    const owner = role.id === state.team?.astraRoleId && (tier === "astra" && !scopedTask ||
      tier === "direct" && !!options.dialogueSession && (!!job.handoff || historyScope(text)==="all"));
    if (job.handoff && (!owner || mode!=="readonly" || tier!=="direct")) throw new Error("Only the current lead can read task history");
    const operator = this.store.operatorInstructions();
    const lead = tier === "neon" || tier === "astra" || tier === "direct" && (state.team
      ? role.id === state.team.neonRoleId || role.id === state.team.astraRoleId
      : role.handle === "neon" || role.handle === "astra");
    const personal = (operator.scope === "all" || lead) ? operator.text : "";
    const { model, effort, speedTier } = acpConfig(role, settings?.override);
    const route = options.dialogueSession ? JSON.stringify([model, effort, speedTier]) :
      options.astraRouting ? "astra-routing-v1" : undefined;
    // First-turn-only adapters keep the original prompt on load, even if the role is no longer a lead.
    const instructionKey = (identity?: string) =>
      operator.revision ? JSON.stringify([identity, operator.revision, personal ? mode : "off"]) : identity;
    const contextKey = (identity?: string) => options.dialogueSession
      ? JSON.stringify([owner ? "astra" : "local-only", instructionKey(identity), mode])
      : instructionKey(identity);
    const routingContext = contextKey(route);
    const dialogue = options.dialogueSession && model ? JSON.stringify(["codex-dialogue-v2", mode, !!effort, !!speedTier]) : undefined;
    const dialogueContext = dialogue && contextKey(dialogue);
    const key = { roomId: room.id, roleId: role.id, instanceId: options.instanceId, tier, cwd, profileVersion: role.profileVersion,
      mode, model, effort, speedTier, routingContext, dialogueContext };
    let acquireSignal = job.controller.signal;
    let waitTimer: NodeJS.Timeout | undefined;
    if (retry) {
      const { startedAt, turnId, stage, status } = retry;
      const limit = Math.min(this.idleTimeoutMs, this.totalTimeoutMs);
      const remaining = Math.ceil(startedAt + limit - performance.now());
      const timeout = new AcpTurnTimeoutError(limit === this.totalTimeoutMs ? "total" : "idle", limit);
      if (remaining <= 0) throw timeout;
      this.room.append(this.room.current(job), system("acp_setup_retry",
        status === -32002 ? `@${role.handle} 的旧进程找不到会话，已退出。正在新进程中加载原会话。` :
          `@${role.handle} 连接宿主暂时失败（${stage}，${status}）。尚未发送提示，原进程已退出，正在重试一次。`,
        { roleId: role.id, nodeId: options.nodeId, requestEventId: job.sourceEventId, turnId, stage, status, audience: "progress" }));
      const wait = new AbortController();
      waitTimer = setTimeout(() => wait.abort(timeout), remaining).unref();
      acquireSignal = AbortSignal.any([acquireSignal, wait.signal]);
    }
    const lease = await this.pool.acquire(key, () => new AcpClient({ command: role.acpCommand,
      args: roleLaunchArgs(role, join(this.dataDir, "agy-isolation", role.id)), cwd, model, setupTimeoutMs: null,
      onProcessStart: (id) => this.ownProcess(job, id),
    }), acquireSignal, state.team?.maxConcurrency, options.dialogueSession).finally(() => clearTimeout(waitTimer));
    const { client } = lease;
    const turnId = randomUUID();
    const attemptStarted = performance.now();
    const permittedMcpTools: string[] = [...options.actions ?? []];
    if (options.astraRouting) permittedMcpTools.push(workerExperienceTool);
    if (owner) permittedMcpTools.push(historySearchTool);
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const active: LiveAgent = {
      client, lease, writesTask: options.checkout === "task",
      controller: new AbortController(), finished,
    };
    job.agents.set(turnId, active);
    const signal = AbortSignal.any([job.controller.signal, active.controller.signal]);
    const turnActive = () => !signal.aborted && this.room.active(job);
    const interruption = () => signal.reason instanceof AcpTurnTimeoutError ? signal.reason : new TurnCancelledError();
    const startedAt = retry?.startedAt ?? attemptStarted;
    const totalDeadline = startedAt + this.totalTimeoutMs;
    let idleDeadline = startedAt + this.idleTimeoutMs;
    let scheduledDeadline = Infinity;
    let deadline: NodeJS.Timeout | undefined;
    const checkDeadline = () => {
      if (signal.aborted || performance.now() < Math.min(totalDeadline, idleDeadline)) return;
      const error = totalDeadline <= idleDeadline
        ? new AcpTurnTimeoutError("total", this.totalTimeoutMs)
        : new AcpTurnTimeoutError("idle", this.idleTimeoutMs);
      active.controller.abort(error);
    };
    const scheduleDeadline = () => {
      const next = Math.min(totalDeadline, idleDeadline);
      // An earlier timer can recheck the new deadline without rearming on every chunk.
      if (signal.aborted || next >= scheduledDeadline) return;
      clearTimeout(deadline);
      scheduledDeadline = next;
      deadline = setTimeout(() => {
        scheduledDeadline = Infinity;
        checkDeadline();
        scheduleDeadline();
      }, Math.ceil(next - performance.now())).unref();
    };
    // 子任务首次取得执行能力前允许在宿主排队，不重复发送。工具开始后恢复常规空闲限制。
    let waitingForWorker = false;
    const recordActivity = (toolInProgress: boolean) => {
      checkDeadline();
      if (signal.aborted) return;
      idleDeadline = toolInProgress || waitingForWorker ? Infinity : performance.now() + this.idleTimeoutMs;
      scheduleDeadline();
    };
    const currentTurn = () => {
      checkDeadline();
      if (signal.aborted) throw interruption();
      return this.room.current(job);
    };
    const deniedTools = new Map<string, DeniedTool>();
    const toolStatuses = new Map<string, AgentToolActivity["status"]>();
    const deniedCallIds = new Set<string>();
    const settledTools = () => toolStatuses.size > 0 &&
      [...toolStatuses.values()].every(status => status === "failed" || status === "completed");
    let binding: ReturnType<McpBridge["bind"]> | undefined;
    let dispatchPending: Promise<DispatchReceipt> | undefined;
    let prompting = false;
    let retainProcess = false;
    let rejectInterrupted!: (error: Error) => void;
    const interrupted = new Promise<never>((_, reject) => { rejectInterrupted = reject; });
    const onAbort = () => {
      binding?.release();
      rejectInterrupted(interruption());
      void this.cancelAgent(active).catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    scheduleDeadline();
    const currentToolTurn = () => {
      if (!prompting) throw new Error("The MCP turn is no longer active");
      return currentTurn();
    };
    const { turn: memoryTurn, tools: memoryTools, checkHandoff } = turnMemory(this.store, this.room.recall, currentToolTurn, owner);
    let workerOutcome: WorkerOutcome = "failed";
    let workerFailure: WorkerFailure | undefined;
    let effectStarted = false;
    let lastToolFailed = false;
    let auditReminder = false;
    let recovery: { reason: "tool_denied" | "tools_failed"; firstStopReason: string } | undefined;
    const elapsed = () => Math.round(performance.now() - requestedAt);
    const acquiredMs = Math.round(attemptStarted - requestedAt);
    const turn: LiveTurn = {
      turnId, roleId: role.id, profileVersion: role.profileVersion, nodeId: options.nodeId, requestEventId: job.sourceEventId,
      startedAt: Date.now(), lastSeq: 0, text: "", thought: "", tool: [], configOptions: [],
    };
    const progress = (phase: LiveTurn["phase"]) => {
      if (!turnActive()) return;
      const frame = { ...turn, phase };
      job.liveTurns.set(turnId, frame);
      this.room.emit(room.id, "turn.progress", frame);
    };
    try {
      // ACP 已开始握手。先给界面可复核的出处，真正投递时再检查撤销、版本和事件上界。
      const selection = job.handoff && await Promise.race([
        this.room.handoffs.select(currentTurn(),job.handoff,job.sourceEventId!),interrupted,
      ]);
      if (selection) turn.handoff = {...selection,preparedEventId:job.sourceEventId!};
      if (selection || !lease.hot) progress("connecting");
      if (options.worker) this.store.startWorkerAttempt(room, role.id, { ...options.worker, turnId, startedAt: Date.now() }, job.sourceEventId);
      const capabilities = await Promise.race([lease.ready, interrupted]);
      const initializedMs = elapsed();
      currentTurn();
      const uniqueMcpName = capabilities.systemPromptStrategy === "antigravity_meta";
      // Codex rebinds MCP and reapplies explicit model controls after loading a thread.
      // Removing an explicit setting must still discard the host's previous value.
      const configurable = capabilities.closeBeforeLoad && dialogueContext;
      const sessionContext = configurable || routingContext;
      const memoryPreview = memoryProfileContext(this.memoryProfiles, room.workspaceId,
        tier === "neon" || lead && !!state.team && (tier === "astra" || !!options.dialogueSession));
      const memoryDigest = options.dialogueSession ? createHash("sha256").update(memoryPreview).digest("hex") : undefined;
      const inheritedHistory = owner && roleSession?.lastSeenEventId
        ? this.store.historyReadAt(room.id, role.id, roleSession.lastSeenEventId) : [];
      const matchesSession = (saved: RoomRoleSessionRecord) => {
        if (inheritedHistory.length && !this.store.visibleHistory(room.id,inheritedHistory,saved.lastSeenEventId!)) return false;
        if (saved.lastSeenEventId && this.store.revokedSince(room.workspaceId, saved.lastSeenEventId)) return false;
        if (saved.memoryDigest && saved.memoryDigest !== memoryDigest) return false;
        if (saved.routingContext === sessionContext) return true;
        // V9 used to key direct checkpoints by exact settings, omitting access without personal rules.
        if (!options.dialogueSession || !owner || !saved.routingContext || saved.sessionStatus !== "idle" || !saved.lastSeenEventId ||
            this.store.dialogueAccessAt(room.id, role.id, saved.lastSeenEventId) !== mode) return false;
        if (saved.routingContext === instructionKey(route)) return true;
        if (!configurable) return false;
        if (saved.routingContext === instructionKey(dialogue)) return true;
        const outer = JSON.parse(saved.routingContext);
        if (outer[0] === "local-only" || outer[0] === "astra") return false;
        const prior = typeof outer[1] === "number" ? JSON.parse(outer[0]) : outer;
        return prior.length === 3 && !!prior[0] && !!prior[1] === !!effort && !!prior[2] === !!speedTier &&
          instructionKey(JSON.stringify(prior)) === saved.routingContext;
      };
      let resumed = persistentSession && (capabilities.supportsLoadSession || retry?.stage === "session/load") &&
        roleSession?.profileVersion === role.profileVersion && roleSession.cwd === cwd && matchesSession(roleSession)
        ? roleSession.acpSessionId : undefined;
      let dispatched: OrganizationAction["type"] | undefined;
      if (!job.handoff) binding = this.mcp.bind({
        actions: options.actions ?? [],
        dispatch: async action => {
          const current = currentToolTurn();
          if (dispatched || dispatchPending) throw new Error("This turn has already dispatched an action");
          if (!options.onAction) throw new Error("No orchestration action is available");
          checkHandoff(action);
          const ids = action.type === "report" ? [
            ...action.evidenceEventIds ?? [], ...action.proposalReview?.evidenceEventIds ?? [], ...action.conditionCheck?.evidenceEventIds ?? [],
            ...(action.proposalReview ? [action.proposalReview.proposalEventId] : []),
          ] : action.type === "propose_work" ? [...action.sourceEventIds ?? [], ...(action.basedOnEventId ? [action.basedOnEventId] : [])]
            : action.type === "assign_astra" ? action.sourceEventIds : undefined;
          if (action.type === "assign_workers" && (current.taskState.organization?.materialEventIds?.at(-1) ?? 0) > memoryTurn.through) {
            throw new Error("派工前收到新的补充材料，请先核对最新要求。");
          }
          const liveEvidence = action.type === "report" ? action.conditionCheck?.evidenceEventIds : undefined;
          if (ids?.some(id => {
            const source = this.store.getEvent(room.workspaceId,id);
            return id > memoryTurn.through && !liveEvidence?.includes(id) || source?.roomId !== room.id || this.store.withdrawnMessage(source) ||
              (source.payload as {externalHistory?:boolean})?.externalHistory;
          })) throw new Error("Result evidence must reference an existing visible event in this room");
          if (auditReminder && action.type !== "submit_audit" && action.type !== "escalate_functional") throw new Error("Only the pending audit may be submitted");
          if (recovery && !recoveryReports.has(action.type)) throw new Error("Tool recovery can only report existing evidence");
          effectStarted = true;
          dispatchPending = Promise.resolve(options.onAction(action, currentToolTurn));
          try {
            const receipt = await dispatchPending;
            dispatched = action.type;
            return receipt;
          } finally {
            dispatchPending = undefined;
          }
        },
        ...memoryTools,
        upsertMemoryEntry: (entry) => {
          const current = currentToolTurn();
          if (options.checkout === "private") throw new Error("An inspection checkout cannot publish project memory");
          if (mode === "readonly") throw new Error("Read-only turns cannot change memory");
          checkHandoff(entry);
          if (entry.provenance && (entry.provenance.sourceEventId > memoryTurn.through ||
              (entry.provenance.kind === "explicit" && entry.provenance.sourceEventId !== job.sourceEventId))) {
            throw new Error("Cite the current operator request or verified evidence available on this turn");
          }
          if (entry.target === "preference") {
            const team = current.taskState.team;
            const allowed = team && lead && options.personalDialogue && !options.instanceId;
            if (!allowed) throw new Error("Only a room lead in conversation with the operator may update global preferences");
          }
          if (recovery) throw new Error("Tool recovery cannot change memory");
          effectStarted = true;
          const { event, ...receipt } = this.memoryProfiles.upsert(current, role.id, entry);
          if (event) this.room.emit(current.id, "event.appended", event);
          return receipt;
        },
        saveWorkerExperience: options.astraRouting && ((input) => {
          currentToolTurn();
          checkHandoff(input);
          if (recovery) throw new Error("Tool recovery cannot change worker experience");
          effectStarted = true;
          return options.astraRouting!.saveExperience(input);
        }),
      }, capabilities.supportsMcpHttp, uniqueMcpName);
      const mcpServer = binding?.server;
      const rolePrompt = composeRolePrompt(role.rolePrompt, role.handle, mode, personal) +
        (owner && !job.handoff ? " When local evidence is insufficient, search_history can find related public messages across projects. " +
          "Use external cases as leads only. Cite the source, share only a short non-sensitive summary and validate in this workspace." : "") +
        (job.handoff ? " Use only the supplied task handoff. No tools, delegation or changes are authorized." : mode === "readonly"
        ? " Use native read/search tools or standalone read-only commands. To check a configured remote branch, use git ls-remote <remote> refs/heads/<branch> without shell or SSH environment overrides. If a tool fails, continue with available evidence and identify what is unverified."
        : "");
      const override = settings?.override;
      const inherited = override?.model && override.model !== role.model
        ? { effort: !override.effort, speed: !override.speedTier } : undefined;
      const create = (sessionId?: string) => client.createOrLoadSession({
        sessionId, cwd, rolePrompt, mode, model, effort, speedTier, inherited, mcpServers: mcpServer?[mcpServer]:[],
      });
      progress(resumed ? "restoring" : "opening");
      const created = await Promise.race([create(resumed).catch((error: unknown) => {
        // A confirmed missing method cannot load any ID. A missing ID on a hot process still deserves a cold load.
        const status = error instanceof AcpProviderError && error.recovery?.status;
        if (status !== -32601 && !(status === -32002 && !lease.hot)) throw error;
        currentTurn();
        resumed = undefined;
        progress("opening");
        return create();
      }), interrupted]);
      active.sessionId = created.sessionId;
      const configuredMs = elapsed();
      currentTurn();
      if (options.worker) {
        const execution = await workerExecutionSnapshot(role, created.configOptions, {
          sessionMode: resumed ? "load" : "new", taskKind: options.worker.taskKind,
        });
        currentTurn();
        this.store.recordWorkerExecution(turnId, execution);
      }
      const cursor = resumed ? roleSession?.lastSeenEventId ?? 0 : 0;
      const dialogueCursor = options.dialogueSession && roleSession?.sessionStatus === "idle" ? cursor : 0;
      const checkpointCursor = this.store.roomEventCursor(room.id);
      const contextRoom = this.room.getRoom(room.id);
      const workContext = prepareWorkContext(this.store, contextRoom, {
        throughEventId: checkpointCursor, requestEventId: job.sourceEventId, sourceEventIds: job.conversationEventIds,
        nodeId: options.worker?.taskKind === "implementation" ? options.worker.nodeId : undefined,
        afterEventId: dialogueCursor, dialogueRoleId: role.id, externalReader: owner && !job.handoff,
      });
      const latestMaterial = contextRoom.taskState.organization?.materialEventIds?.at(-1);
      if (!job.side && latestMaterial && latestMaterial > dialogueCursor && !workContext.delivery.eventIds.includes(latestMaterial)) {
        throw new Error("最新补充材料未能投递，请先核对原件。");
      }
      memoryTurn.through = checkpointCursor;
      if (resumed) for (const id of inheritedHistory) memoryTurn.historyIds.add(id);
      for (const id of workContext.historyIds) memoryTurn.historyIds.add(id);
      const redact = options.astraRouting?.redact;
      const organization = state.organization;
      const planItems = options.dialogueSession ? organization?.nodes.filter(node => node.planItemKey) ?? [] : [];
      const taskHeader = encodeContext({
        mandateEpoch: state.mandateEpoch, tier: options.tier ?? "direct",
        taskBranch: state.taskBranch, baseCommitSha: state.baseCommitSha, openingTree: state.lastShadowTreeSha,
        targetBranch: organization?.target?.defaultBranch, targetHead: organization?.target?.head,
        lastTestCommand: state.lastTestCommand, lastTestExitCode: state.lastTestExitCode, auditedTree: state.lastAuditedTreeSha,
        mainline: lead && !job.handoff ? mainlineSummary(contextRoom.taskState.mainline) : undefined,
        ...(options.dialogueSession && organization && { work: {
          sourceEventId: state.taskSourceEventId, phase: organization.phase, status: room.status,
          proposalEventId: organization.conversationPlanEventId, pauseReason: state.pauseReason?.slice(0, 320),
          currentDecision: organization.decision?.question, verificationExitCode: organization.evidence?.exitCode,
          audit: organization.engineering?.audit?.verdict,
          stage: organization.engineering?.stage, acceptanceRevision: organization.engineering?.acceptanceRevision,
          proposalVersion: organization.proposalVersion, selectedOptionId: organization.selectedOptionId,
          operatorConstraints: organization.operatorConstraints,
          itemCount: planItems.length, mergedCount: planItems.filter(node => node.workerStage === "merged").length,
          items: planItems.filter(node => node.workerStage !== "merged").slice(0, 12).map(node => ({
            key: node.planItemKey, state: node.workerStage, commit: node.resolution?.commit ?? node.commit,
          })), result: organization.engineering?.result && {
            commit: organization.engineering.result.commit, summary: organization.engineering.result.summary.slice(0, 600),
          },
        } }),
      });
      const sourceIds = [...new Set([job.sourceEventId, ...(job.conversationEventIds ?? []), ...(!job.side ? state.organization?.steeringEventIds ?? [] : []),
        ...(contextRoom.taskState.organization?.materialEventIds ?? [])])]
        .filter(id => !dialogueCursor || id === job.sourceEventId || id !== undefined && id > dialogueCursor);
      const media = sourceIds.flatMap((id) => {
        if (id !== undefined && workContext.stoppedRequests.has(id)) return [];
        const event = id === undefined ? undefined : this.store.getEvent(room.workspaceId, id);
        return event?.roomId === room.id && event.kind === "human_message" && event.id <= checkpointCursor
          ? [{ id: event.id, media: event.payload as MessageMedia | undefined }] : [];
      });
      const imageDescriptors = media.flatMap(({ media }) => media?.attachments ?? []);
      const fileReferences = media.flatMap(({ media }) => media?.fileReferences ?? []);
      const context: string[] = [];
      if (fileReferences.length) {
        context.push("User-selected file paths, relative to the project. Read paths from the assigned worktree only. " +
          "If paths from the main repository are missing in this snapshot, tell the user.\n" + JSON.stringify(fileReferences));
      }
      if (imageDescriptors.length && !capabilities.supportsImages) {
        for (const { id, media: message } of media) {
          if (message?.attachments?.length) {
            this.room.append(currentTurn(), system("attachment_notice", `@${role.handle} 的 ACP 适配器不支持图片，本轮只接收文字与文件路径。`,
              { roleId: role.id, turnId, sourceEventId: id, attachmentIds: message.attachments.map(({ id }) => id) }));
          }
        }
        context.push("The user attached these images, but your ACP adapter cannot receive image blocks. Tell the user if the images are required.\n" +
          JSON.stringify(imageDescriptors.map(({ name }) => name)));
      }
      const images = capabilities.supportsImages && imageDescriptors.length ? await Promise.race([
        Promise.all(imageDescriptors.map(async (image) => ({
          mimeType: image.mimeType, data: (await this.attachments.read(room.id, image)).toString("base64"),
        }))), interrupted,
      ]) : undefined;
      currentTurn();
      const mediaContext = context.length ? "<message_context>\n" + context.join("\n\n") + "\n</message_context>\n\n" : "";
      const mcpContext = uniqueMcpName && mcpServer ? `<active_mcp_server name="${mcpServer.name}">\n` +
        `Use only tools starting with mcp_${mcpServer.name}_ for this turn's Straw work. Prior myharness-mcp tools and aliases are expired.\n` +
        "</active_mcp_server>\n\n" : "";
      const memory = dialogueCursor && memoryDigest === roleSession?.memoryDigest ? "" :
        dialogueCursor && !memoryPreview ? "The previous saved memory preview was cleared. Use the current room evidence.\n\n" : memoryPreview;
      const retainedContext = redact ? redact(workContext.prompt) : workContext.prompt;
      const dialogueAccess = !options.personalDialogue ? "" : mode === "readonly"
        ? "This turn is read-only. Do not modify files or execute mutating commands.\n\n"
        : "This conversation has edit access to the registered project. Use its files and tools for the local changes or investigation requested by the operator. If the operator requests analysis or a plan, explain your findings and wait for authorization before changing project files.\n\n";
      const handoff = selection && await Promise.race([
        this.room.handoffs.prepare(currentTurn(),selection,job.sourceEventId!),interrupted,
      ]);
      const prompt = "<pinned_task_state>\n" + taskHeader + "\n</pinned_task_state>\n\n" + mcpContext +
        retainedContext + (redact ? redact(memory) : memory) + mediaContext + dialogueAccess + (handoff?.prompt ?? options.instructions ?? "") + text;
      if (handoff) workContext.delivery.handoffBytes = handoff.bytes;
      workContext.delivery.inputBytes = Buffer.byteLength(retainedContext) + (handoff?.bytes??0);
      workContext.delivery.promptTextBytes = Buffer.byteLength(prompt);
      workContext.delivery.acceptanceRevision = state.organization?.engineering?.acceptanceRevision;
      this.room.append(currentTurn(), system("context_prepared", undefined, {
        turnId, roleId: role.id, nodeId: options.nodeId, requestEventId: job.sourceEventId, mandateEpoch: job.epoch,
        operatorInstructions: { revision: operator.revision, scope: operator.scope, applied: !!personal },
        handoff: handoff?.receipt,
        taskSourceEventId: state.taskSourceEventId, ...workContext.delivery, access: mode, checkout: options.checkout ?? "project", tier,
      }));
      const checkpoint: RoomRoleSessionRecord = {
        ...roleSession, roomId: room.id, roleId: role.id, profileVersion: role.profileVersion,
        acpSessionId: created.sessionId, cwd, routingContext: sessionContext, memoryDigest, sessionStatus: "running", updatedAt: Date.now(),
      };
      if (persistentSession) saveSession(checkpoint);
      if (handoff) turn.handoff = {...handoff.receipt,preparedEventId:job.sourceEventId!};
      turn.configOptions = created.configOptions;
      progress("waiting");
      prompting = true;
      const started = performance.now();
      const submittedMs = Math.round(started - requestedAt);
      let firstActivityMs: number | undefined, firstTextMs: number | undefined, firstToolMs: number | undefined;
      let queueStart: number | undefined, queueMs: number | undefined;
      const closeQueue = () => {
        if (queueStart !== undefined) {
          queueMs = (queueMs ?? 0) + elapsed() - queueStart;
          queueStart = undefined;
        }
      };
      let promptFailure: unknown;
      let promptObserved = false;
      let partial = "";
      let separateContinuation = false;
      const callbacks: Pick<AcpPromptOptions, "onActivity" | "onSilence" | "onEvent" | "onPermissionRequest" | "onNotice"> = {
        onActivity: recordActivity,
        onNotice: (hostNotice, position) => {
          if (!turnActive()) return;
          const current = job.liveTurns.get(turnId)!;
          const queuePosition = position ?? current.queuePosition;
          if (queuePosition) queueStart ??= elapsed();
          else closeQueue();
          recordActivity(!!queuePosition);
          const frame = {...current, hostNotice, queuePosition};
          job.liveTurns.set(turnId,frame);
          this.room.emit(room.id,"turn.progress",frame);
        },
        onSilence: (silentMs) => {
          checkDeadline();
          if (!turnActive()) return;
          this.room.append(this.room.current(job), system("agent_silent", `@${role.handle} 已 ${Math.round(silentMs / 1000)} 秒无 ACP 更新。可继续等待，或点击停止。`,
            { turnId, roleId: role.id, nodeId: options.nodeId, requestEventId: job.sourceEventId, silentMs, startedAt: turn.startedAt }));
        },
        onEvent: ({ channel, delta, toolUpdate, previousToolCategory }) => {
          if ((!delta && !toolUpdate) || !turnActive()) return;
          promptObserved = true;
          firstActivityMs ??= elapsed();
          if (channel === "text" && firstTextMs === undefined && delta.trim()) firstTextMs = elapsed();
          if (channel === "text" && separateContinuation && delta) {
            delta = "\n\n" + delta;
            separateContinuation = false;
          }
          if (toolUpdate) firstToolMs ??= elapsed();
          if (toolUpdate || channel === "thought") closeQueue();
          if (waitingForWorker && (toolUpdate || channel === "thought")) {
            waitingForWorker = false;
            recordActivity(toolUpdate?.status === "in_progress");
          }
          if (toolUpdate && (toolUpdate.status || !toolStatuses.has(toolUpdate.id))) {
            toolStatuses.set(toolUpdate.id, toolUpdate.status);
            lastToolFailed = toolUpdate.status === "failed";
            // A host may run its tools without asking the ACP client for permission.
            if (mode === "edit" && toolUpdate.category !== "read" && toolUpdate.status &&
              toolUpdate.status !== "pending" && (toolUpdate.status === "completed" || !deniedCallIds.has(toolUpdate.id))) {
              effectStarted = true;
            }
            if (mode === "readonly" && toolUpdate.category === "edit" && toolUpdate.status === "completed") effectStarted = true;
          }
          if (toolUpdate) options.onToolActivity?.(toolUpdate);
          const live = job.liveTurns.get(turnId)!;
          const chunk: AgentChunk = {
            roleId: role.id, turnId, channel, delta, toolUpdate, previousToolCategory,
            ...(!live.lastSeq && { nodeId: live.nodeId, requestEventId: live.requestEventId, profileVersion: role.profileVersion,
              startedAt: live.startedAt, configOptions: live.configOptions }),
          };
          job.liveTurns.set(turnId, appendTurnChunk(live, chunk, this.room.seq(room.id) + 1));
          this.room.emit(room.id, "agent.chunk", chunk);
        },
        onPermissionRequest: async (request) => {
          checkDeadline();
          if (!mcpServer || request.sessionId !== created.sessionId || !turnActive()) return "deny";
          const checked = await inspectToolPermission(request.toolCall, cwd, mode, mcpServer.name, permittedMcpTools,
            join(this.dataDir, "memory"));
          checkDeadline();
          if (!turnActive()) return "deny";
          // A continuation can cite room evidence or deliver its original report, but may not repeat host commands.
          const call = request.toolCall;
          const roomTool = call.mcp?.server === mcpServer.name || call.name?.startsWith("mcp__" + mcpServer.name + "__") ||
            call.name?.startsWith("mcp_" + mcpServer.name + "_");
          if (checked.decision === "allow" && (!(recovery || auditReminder) || roomTool)) {
            if (mode === "edit" && !roomTool && toolCategory(call) !== "read") effectStarted = true;
            return "allow";
          }
          deniedCallIds.add(call.toolCallId);
          lastToolFailed = true;
          toolStatuses.set(call.toolCallId, "failed");
          const label = permissionLabel(request);
          deniedTools.set(label, { label });
          this.room.append(this.room.current(job), { kind: "tool_denied", actorType: "agent", actorId: role.id,
            contentText: label, payload: { turnId, nodeId: options.nodeId, requestEventId: job.sourceEventId, kind: request.toolCall.kind } });
          return "deny";
        },
      };
      const ask = (text: string, media?: AcpPromptOptions["images"]) =>
        Promise.race([client.prompt({ ...callbacks, sessionId: created.sessionId, text, images: media }), interrupted]);
      let result: Awaited<ReturnType<typeof ask>> | undefined;
      try {
        if (options.worker) {
          waitingForWorker = true;
          recordActivity(false);
        }
        result = await ask(prompt, images);
        // 仅补当前候选的审查回执。禁止重放原委托，仍由 inspect 前后核对私有检出。
        if (options.worker?.taskKind === "review" && options.checkAuditCandidate &&
            result.stopReason === "end_turn" && !dispatched && !dispatchPending && toolStatuses.size > 0 &&
            [...toolStatuses.values()].every(status => status === "completed")) {
          await options.checkAuditCandidate();
          currentTurn();
          auditReminder = true;
          partial = result.finalText.trimEnd();
          separateContinuation = !!partial;
          const reminder = mcpContext + "No audit receipt was registered. Use the existing evidence and call submit_audit now. " +
            "Include verdict (pass or revise), summary, findings, and coverage for functional, quality and performance " +
            "(each needs status and detail). Mark unverified checks honestly. If a product decision is required, call escalate_functional. " +
            "Do not repeat commands, edit files, or delegate. A prose reply is not a receipt.";
          workContext.delivery.promptTextBytes += Buffer.byteLength(reminder);
          result = undefined;
          recordActivity(false);
          result = await ask(reminder);
        }
        const statuses = [...toolStatuses.values()];
        const emptyAfterTool = result.stopReason === "end_turn" && !result.finalText.trim() &&
          (deniedTools.size > 0 || statuses.includes("failed"));
        if (!job.handoff && (mode === "readonly" || options.personalDialogue) && !effectStarted && settledTools() &&
          (emptyAfterTool || (result.stopReason === "cancelled" && lastToolFailed))) {
          currentTurn();
          if (mode === "edit") {
            // A second, text-only prompt must also constrain hosts that execute commands without a permission request.
            await Promise.race([client.configure(created.sessionId, { mode: "readonly" }), interrupted]);
            currentTurn();
          }
          recovery = { reason: deniedTools.size ? "tool_denied" : "tools_failed", firstStopReason: result.stopReason };
          workContext.delivery.promptTextBytes = Buffer.byteLength(prompt) + Buffer.byteLength(readOnlyContinuation);
          partial = result.finalText.trimEnd();
          separateContinuation = !!partial;
          result = undefined;
          recordActivity(false);
          result = await ask(readOnlyContinuation);
        }
      } catch (error) {
        promptFailure = error;
      } finally {
        checkDeadline();
        clearTimeout(deadline);
        prompting = false;
      }
      closeQueue();
      const durationMs = Math.round(performance.now() - started);
      const current = this.room.getRoom(room.id);
      const interruptedTurn = !turnActive() ? interruption() : undefined;
      const live = job.liveTurns.get(turnId)!;
      const finalText = interruptedTurn || !result ? live.text : partial
        ? [partial, result.finalText.trimStart()].filter(Boolean).join("\n\n") : result.finalText;
      const { thought, tool, toolActivity, toolCount, toolCounts, blocks } = live;
      job.liveTurns.delete(turnId);
      const toolsFailed = toolStatuses.size > 0 && [...toolStatuses.values()].every((status) => status === "failed");
      const empty = !interruptedTurn && result?.stopReason === "end_turn" && !result.finalText.trim() && !dispatched;
      const emptyFailure: EmptyFailure | undefined = empty && (deniedTools.size || toolsFailed || recovery)
        ? { reason: deniedTools.size ? "tool_denied" : "tools_failed", deniedTools: [...deniedTools.values()] } : undefined;
      const acpStopReason = result?.stopReason;
      const stopReason = interruptedTurn instanceof AcpTurnTimeoutError ? "timeout" : interruptedTurn ? "cancelled" :
        empty ? "empty_reply" : acpStopReason === "cancelled" ? "adapter_cancelled" : acpStopReason ?? "provider_error";
      const complete = stopReason === "end_turn";
      if (empty) {
        workerOutcome = "empty_reply";
        workerFailure = emptyFailure?.reason;
      }
      let mayHaveWritten: boolean | undefined;
      if (mode === "edit" && options.personalDialogue && (tier === "direct" || tier === "neon")) {
        if (effectStarted) mayHaveWritten = true;
        else if (!interruptedTurn && !promptFailure && result) {
          const answeredWithoutTools = complete && result.finalText.trim() && toolStatuses.size === 0;
          const onlySettledReadsOrDenials = (result.stopReason === "end_turn" || result.stopReason === "cancelled") && settledTools();
          if (answeredWithoutTools || onlySettledReadsOrDenials) mayHaveWritten = false;
        }
      }
      const event = { kind: "agent_message" as const, actorType: "agent" as const, actorId: role.id,
        mandateEpoch: job.epoch, contentText: finalText,
        payload: { turnId, nodeId: options.nodeId, instanceId: options.instanceId, stopReason, durationMs, profileVersion: role.profileVersion,
          timing: { acquiredMs, initializedMs, configuredMs, submittedMs, firstActivityMs, firstTextMs, firstToolMs, queueMs,
            hot: lease.hot, resumed: !!resumed },
          requestEventId: job.sourceEventId, configOptions: created.configOptions, memorySources: [...memoryTurn.sources.values()],
          ...(memoryTurn.historyIds.size > 0 && { externalHistory: true, historyIds: [...memoryTurn.historyIds] }),
          ...(handoff && { externalHistory:true, handoff:handoff.receipt }),
          ...(job.side && tier==="direct" && lead && !!state.team && mode==="edit" && complete && {leadReply:true}),
          contextDelivery: { ...workContext.delivery,
            expandedEventIds: [...memoryTurn.expanded],
            state: result || promptObserved ? "provided" : "unconfirmed" },
          ...(job.side && (tier === "subagent" || dispatched === "explore" && complete ? { audience: "progress" } : { sideDiscussion: true })),
          ...(mayHaveWritten !== undefined && { mayHaveWritten }),
          ...(interruptedTurn instanceof AcpTurnTimeoutError && { timeoutKind: interruptedTurn.kind }),
          ...(acpStopReason === "cancelled" && !interruptedTurn && { acpStopReason }),
          ...(emptyFailure && { emptyFailure }),
          ...(recovery && { toolRecovery: recovery }),
          ...(dispatched && { action: dispatched }), ...(auditReminder && { auditReminder }),
          ...(blocks?.length || tool.length ? { activity: { thought, tool, toolActivity, toolCount, toolCounts, blocks } } : {}) } };
      if (persistentSession && this.room.active(job)) saveSession({
        ...checkpoint, lastSeenEventId: checkpointCursor || cursor || undefined,
        ...(empty && { acpSessionId: undefined }),
        sessionStatus: complete ? "idle" : "interrupted", updatedAt: Date.now(),
      });
      this.room.append(current, event, options.conclusion && complete && mode !== "readonly");
      if (interruptedTurn) throw interruptedTurn;
      if (!result) throw promptFailure;
      if (recovery && (empty || acpStopReason === "cancelled")) {
        throw new Error(`@${role.handle} 的工具未能完成，已在原会话尝试基于现有证据继续，仍未取得完整答复。`);
      }
      if (emptyFailure) {
        throw new Error(`@${role.handle} 的工具未能完成且没有答复。已保留现场，没有重新执行原操作。`);
      }
      if (empty) throw new Error(client.diagnostic("ACP ended the turn without a reply or an accepted organization action. Check any partial edits before continuing."));
      if (acpStopReason !== "end_turn") {
        const message = acpStopReason === "cancelled"
          ? "ACP adapter cancelled the turn without an operator Stop."
          : "Unexpected ACP stop reason " + acpStopReason + ".";
        throw new Error(client.diagnostic(message + " Check any partial edits before continuing."));
      }
      if (options.worker?.taskKind === "review" && !dispatched) {
        throw new Error("@" + role.handle + " 未提交独立审查回执。已保留实现与回归结果，恢复时只重试审查。");
      }
      retainProcess = persistentSession && capabilities.supportsLoadSession;
      workerOutcome = "completed";
      return { text: finalText, turnId, throughEventId: memoryTurn.through };
    } catch (error) {
      if (options.dialogueSession && signal.reason instanceof TurnCancelledError && job.liveTurns.has(turnId)) {
        this.room.append(this.room.getRoom(room.id), system("stopped", `本轮已停止，尚未向 @${role.handle} 提交提示词。`, {
          turnId, roleId: role.id, requestEventId: job.sourceEventId, sideDiscussion: true, beforePrompt: true,
        }));
      }
      if (error instanceof AcpProviderError) workerFailure = error.kind;
      else if (error instanceof AcpConfigurationError) workerFailure = "configuration";
      if (!retry && !active.sessionId && !effectStarted &&
          error instanceof AcpProviderError && error.recovery) {
        currentTurn();
        return { turnId, startedAt, ...error.recovery };
      }
      if (error instanceof AcpTurnTimeoutError) {
        workerOutcome = "timeout";
        error.message = client.diagnostic(error.message);
      } else if (error instanceof TurnCancelledError) workerOutcome = "cancelled";
      throw error;
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener("abort", onAbort);
      const durationMs = Math.round(performance.now() - attemptStarted);
      try {
        // A setup failure has no agent_message to retire its provisional UI, e.g. before a retry.
        if (job.liveTurns.delete(turnId)) this.room.emit(room.id, "turn.progress", { turnId, phase: "ended" });
        binding?.release();
        await dispatchPending?.catch(() => undefined);
        const exited = await (active.cancellation ?? lease.release(retainProcess && turnActive() && !active.unverified));
        if (exited && !exited.verifiedExited) {
          if (workerOutcome === "completed") workerOutcome = "failed";
          active.unverified = job.unverified = true;
          throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
        }
        const last = persistentSession && readSession();
        if (this.room.active(job) && last && last.sessionStatus === "running" && last.acpSessionId === active.sessionId) {
          saveSession({ ...last, sessionStatus: "interrupted", updatedAt: Date.now() });
        }
      } finally {
        try {
          if (options.worker) this.store.finishWorkerAttempt(turnId, workerOutcome, durationMs, workerFailure);
        } finally {
          job.agents.delete(turnId);
          finish();
        }
      }
    }
  }
}
