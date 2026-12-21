import { join } from "node:path";
import { appendTurnChunk, toolCategory, type AgentChunk, type EmptyFailure, type LiveTurn, type RoleProfile,
  type WorkerFailure, type WorkerOutcome } from "@myharness/shared";
import { AcpClient, AcpConfigurationError, AcpProviderError, type AcpCapabilitiesNormalized, type AcpPermissionRequest,
  type AcpPromptOptions } from "../acp/acp-client.js";
import type { AcpSessionPool } from "../acp/acp-session-pool.js";
import { ProcessExitUnconfirmedError } from "../process/process-supervisor.js";
import type { AttachmentStore } from "../storage/attachments.js";
import type { MemoryProfiles } from "../storage/memory-profiles.js";
import type { RoomRecord, Store } from "../storage/store.js";
import type { McpBridgeContract } from "./mcp-actions.js";
import { inspectToolPermission } from "./permission-policy.js";
import { system } from "./room-state.js";
import { bindTurnMcp, TurnToolState } from "./turn-mcp.js";
import { acquireTurnLease, openTurnSession, prepareTurnPrompt, readOnlyContinuation, readRoleSession, saveRoleSession,
  AcpTurnTimeoutError, TurnCancelledError, type AcquiredTurn, type OpenedSession, type PreparedTurnPrompt, type SetupRetry,
  type TurnContext, type TurnOptions, type TurnResult } from "./turn-session.js";
import { turnMemory } from "./turn-memory.js";
import type { Job, LiveAgent } from "./turn-types.js";
import { TurnWatchdog } from "./turn-watchdog.js";

function permissionLabel(request: AcpPermissionRequest): string {
  const { title, name, kind } = request.toolCall;
  return (title || name || kind || "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 240) || "Tool request";
}

interface TurnOutcomeState {
  workerOutcome: WorkerOutcome;
  workerFailure?: WorkerFailure;
  retainProcess: boolean;
}

interface PromptProgress {
  promptObserved: boolean;
  partial: string;
  separateContinuation: boolean;
  firstActivityMs?: number;
  firstTextMs?: number;
  firstToolMs?: number;
  queueStart?: number;
  queueMs?: number;
}

interface PromptExecution {
  result?: Awaited<ReturnType<AcpClient["prompt"]>>;
  promptFailure?: unknown;
  progress: PromptProgress;
  submittedMs: number;
  durationMs: number;
}

export interface TurnAttemptDeps {
  store: Store;
  dataDir: string;
  mcp: McpBridgeContract;
  attachments: AttachmentStore;
  memoryProfiles: MemoryProfiles;
  room: TurnContext;
  pool: AcpSessionPool;
  totalTimeoutMs: number;
  idleTimeoutMs: number;
  ownProcess(job: Job, pid: number): void;
  cancelAgent(agent: LiveAgent): ReturnType<AcpClient["forceKillTree"]>;
}

function closePromptQueue(progress: PromptProgress, elapsed: () => number): void {
  if (progress.queueStart !== undefined) {
    progress.queueMs = (progress.queueMs ?? 0) + elapsed() - progress.queueStart;
    progress.queueStart = undefined;
  }
}

class TurnAttempt {
  private readonly watchdog: TurnWatchdog;
  private readonly turnActive: () => boolean;
  private readonly currentTurn: () => RoomRecord;
  private readonly currentToolTurn: () => RoomRecord;
  private readonly memory: ReturnType<typeof turnMemory>;
  private readonly toolState = new TurnToolState();
  private readonly interrupted: Promise<never>;
  private readonly rejectInterrupted: (error: Error) => void;
  private readonly turn: LiveTurn;
  private readonly elapsed: () => number;
  private readonly outcome: TurnOutcomeState = { workerOutcome: "failed", retainProcess: false };
  private readonly onAbort: () => void;
  private binding?: ReturnType<McpBridgeContract["bind"]>;
  private initializedMs = 0;

  constructor(private readonly deps: TurnAttemptDeps, private readonly acquired: AcquiredTurn) {
    const { job, active, signal, requestedAt } = acquired;
    this.turnActive = () => !signal.aborted && deps.room.active(job);
    this.watchdog = new TurnWatchdog(signal, active, acquired.retry?.startedAt ?? acquired.attemptStarted,
      deps.totalTimeoutMs, deps.idleTimeoutMs);
    this.currentTurn = () => {
      this.watchdog.assertActive();
      return deps.room.current(job);
    };
    this.currentToolTurn = () => {
      if (!this.toolState.prompting) throw new Error("The MCP turn is no longer active");
      return this.currentTurn();
    };
    this.elapsed = () => Math.round(performance.now() - requestedAt);
    this.memory = turnMemory(deps.store, deps.room.recall, this.currentToolTurn, acquired.identity.owner);
    let reject!: (error: Error) => void;
    this.interrupted = new Promise<never>((_, fail) => { reject = fail; });
    this.rejectInterrupted = reject;
    this.turn = {
      turnId: acquired.turnId, roleId: acquired.role.id, profileVersion: acquired.role.profileVersion,
      nodeId: acquired.options.nodeId, requestEventId: acquired.job.sourceEventId,
      startedAt: Date.now(), lastSeq: 0, text: "", thought: "", tool: [], configOptions: [],
    };
    this.onAbort = () => {
      this.binding?.release();
      this.rejectInterrupted(this.watchdog.interruption());
      void deps.cancelAgent(active).catch(() => {});
    };
    signal.addEventListener("abort", this.onAbort, { once: true });
    if (signal.aborted) this.onAbort();
    this.watchdog.start();
  }

  async run(): Promise<TurnResult | SetupRetry> {
    const { job, role, options, lease, active, client, turnId, attemptStarted, room } = this.acquired;
    const startedAt = this.acquired.retry?.startedAt ?? attemptStarted;
    try {
      // ACP 已开始握手。先给界面可复核的出处，真正投递时再检查撤销、版本和事件上界。
      const selection = job.handoff && await Promise.race([
        this.deps.room.handoffs.select(this.currentTurn(),job.handoff,job.sourceEventId!),this.interrupted,
      ]);
      if (selection) this.turn.handoff = {...selection,preparedEventId:job.sourceEventId!};
      if (selection || !lease.hot) this.progress("connecting");
      if (options.worker) this.deps.store.workers.startWorkerAttempt(room, role.id, { ...options.worker, turnId, startedAt: Date.now() }, job.sourceEventId);
      const capabilities = await Promise.race([lease.ready, this.interrupted]);
      this.initializedMs = this.elapsed();
      this.currentTurn();
      const opened = await this.openSession(capabilities);
      const prepared = await prepareTurnPrompt(
        { store: this.deps.store, attachments: this.deps.attachments, room: this.deps.room },
        { acquired: this.acquired, opened, memoryTurn: this.memory.turn, selection, turn: this.turn,
          currentTurn: this.currentTurn, interrupted: this.interrupted },
      );
      this.progress("waiting");
      this.toolState.prompting = true;
      const execution = await this.runPrompt(opened, prepared);
      return this.persistResult(opened, prepared, execution);
    } catch (error) {
      if (options.dialogueSession && this.acquired.signal.reason instanceof TurnCancelledError && job.liveTurns.has(turnId)) {
        this.deps.room.append(this.deps.room.getRoom(room.id), system("stopped", `本轮已停止，尚未向 @${role.handle} 提交提示词。`, {
          turnId, roleId: role.id, requestEventId: job.sourceEventId, sideDiscussion: true, beforePrompt: true,
        }));
      }
      if (error instanceof AcpProviderError) this.outcome.workerFailure = error.kind;
      else if (error instanceof AcpConfigurationError) this.outcome.workerFailure = "configuration";
      if (!this.acquired.retry && !active.sessionId && !this.toolState.effectStarted &&
          error instanceof AcpProviderError && error.recovery) {
        this.currentTurn();
        return { turnId, startedAt, ...error.recovery };
      }
      if (error instanceof AcpTurnTimeoutError) {
        this.outcome.workerOutcome = "timeout";
        error.message = client.diagnostic(error.message);
      } else if (error instanceof TurnCancelledError) this.outcome.workerOutcome = "cancelled";
      throw error;
    } finally {
      await this.finalize();
    }
  }

  private progress(phase: LiveTurn["phase"]): void {
    if (!this.turnActive()) return;
    const frame = { ...this.turn, phase };
    this.acquired.job.liveTurns.set(this.acquired.turnId, frame);
    this.deps.room.emit(this.acquired.room.id, "turn.progress", frame);
  }

  private openSession(capabilities: AcpCapabilitiesNormalized): Promise<OpenedSession> {
    return openTurnSession(
      { store: this.deps.store, memoryProfiles: this.deps.memoryProfiles, room: this.deps.room },
      {
        acquired: this.acquired,
        capabilities,
        interrupted: this.interrupted,
        currentTurn: this.currentTurn,
        progress: phase => this.progress(phase),
        bindMcp: (http, uniqueName) => {
          this.binding = bindTurnMcp({
            store: this.deps.store,
            roomState: this.deps.room,
            turnRoom: this.acquired.room,
            memoryProfiles: this.deps.memoryProfiles,
            job: this.acquired.job,
            roleId: this.acquired.role.id,
            mode: this.acquired.mode,
            options: this.acquired.options,
            lead: this.acquired.identity.lead,
            memoryTurn: this.memory.turn,
            memoryTools: this.memory.tools,
            checkHandoff: this.memory.checkHandoff,
            toolState: this.toolState,
            currentToolTurn: this.currentToolTurn,
          }, this.deps.mcp, http, uniqueName);
          return this.binding;
        },
      },
    );
  }

  private async runPrompt(opened: OpenedSession, prepared: PreparedTurnPrompt): Promise<PromptExecution> {
    const { job, options, mode, client } = this.acquired;
    const started = performance.now();
    const submittedMs = Math.round(started - this.acquired.requestedAt);
    const progress: PromptProgress = { promptObserved: false, partial: "", separateContinuation: false };
    const callbacks = this.promptCallbacks(opened, progress);
    const ask = (text: string, media?: AcpPromptOptions["images"]) =>
      Promise.race([client.prompt({ ...callbacks, sessionId: opened.created.sessionId, text, images: media }), this.interrupted]);
    let result: Awaited<ReturnType<AcpClient["prompt"]>> | undefined;
    let promptFailure: unknown;
    try {
      if (options.worker) {
        this.watchdog.setWaitingForWorker(true);
        this.watchdog.recordActivity(false);
      }
      result = await ask(prepared.prompt, prepared.images);
      // 仅补当前候选的审查回执。禁止重放原委托，仍由 inspect 前后核对私有检出。
      if (options.worker?.taskKind === "review" && options.checkAuditCandidate &&
          result.stopReason === "end_turn" && !this.toolState.hasPendingDispatch() && this.toolState.allCompleted()) {
        await options.checkAuditCandidate();
        this.currentTurn();
        this.toolState.auditReminder = true;
        progress.partial = result.finalText.trimEnd();
        progress.separateContinuation = !!progress.partial;
        const evidenceHint = options.auditEvidenceEventIds?.length
          ? " Available independent test_result event IDs for this candidate: " + options.auditEvidenceEventIds.join(", ") +
            ". For every passed local item, explicitly cite at least one of these real test_result IDs in evidenceEventIds; " +
            "do not rely on this audit itself or omit evidence for a passed item. "
          : "";
        const reminder = prepared.mcpContext + "No audit receipt was registered. Use the existing evidence and call submit_audit now. " +
          "Include verdict (pass or revise), summary, findings, coverage for functional, quality and performance " +
          "(each needs status and detail), and items (index, status, observation, evidenceEventIds for passed local items) " +
          "for every frozen checklist item. " + evidenceHint +
          "Mark unverified checks honestly. If a product decision is required, call escalate_functional. " +
          "Do not repeat commands, edit files, or delegate. A prose reply is not a receipt.";
        prepared.workContext.delivery.promptTextBytes += Buffer.byteLength(reminder);
        result = undefined;
        this.watchdog.recordActivity(false);
        result = await ask(reminder);
      }
      const statuses = this.toolState.statuses();
      const emptyAfterTool = result.stopReason === "end_turn" && !result.finalText.trim() &&
        (this.toolState.deniedTools.size > 0 || statuses.includes("failed"));
      if (!job.handoff && (mode === "readonly" || options.personalDialogue) && !this.toolState.effectStarted && this.toolState.settledTools() &&
          (emptyAfterTool || (result.stopReason === "cancelled" && this.toolState.lastToolFailed))) {
        this.currentTurn();
        if (mode === "edit") {
          // A second, text-only prompt must also constrain hosts that execute commands without a permission request.
          await Promise.race([client.configure(opened.created.sessionId, { mode: "readonly" }), this.interrupted]);
          this.currentTurn();
        }
        this.toolState.recovery = { reason: this.toolState.deniedTools.size ? "tool_denied" : "tools_failed", firstStopReason: result.stopReason };
        prepared.workContext.delivery.promptTextBytes = Buffer.byteLength(prepared.prompt) + Buffer.byteLength(readOnlyContinuation);
        progress.partial = result.finalText.trimEnd();
        progress.separateContinuation = !!progress.partial;
        result = undefined;
        this.watchdog.recordActivity(false);
        result = await ask(readOnlyContinuation);
      }
    } catch (error) {
      promptFailure = error;
    } finally {
      this.watchdog.check();
      this.watchdog.dispose();
      this.toolState.prompting = false;
    }
    closePromptQueue(progress, this.elapsed);
    return { result, promptFailure, progress, submittedMs, durationMs: Math.round(performance.now() - started) };
  }

  private promptCallbacks(opened: OpenedSession, progress: PromptProgress) {
    const { job, role, options, mode, cwd, turnId } = this.acquired;
    const created = opened.created;
    const mcpServer = opened.binding?.server;
    const permittedMcpTools = this.acquired.identity.permittedMcpTools;
    const current = () => this.deps.room.current(job);
    return {
      onActivity: (toolInProgress: boolean) => this.watchdog.recordActivity(toolInProgress),
      onNotice: (hostNotice: string, position?: number) => {
        if (!this.turnActive()) return;
        const live = job.liveTurns.get(turnId)!;
        const queuePosition = position ?? live.queuePosition;
        if (queuePosition) progress.queueStart ??= this.elapsed();
        else closePromptQueue(progress, this.elapsed);
        this.watchdog.recordActivity(!!queuePosition);
        const frame = {...live, hostNotice, queuePosition};
        job.liveTurns.set(turnId,frame);
        this.deps.room.emit(this.acquired.room.id,"turn.progress",frame);
      },
      onSilence: (silentMs: number) => {
        this.watchdog.check();
        if (!this.turnActive()) return;
        this.deps.room.append(current(), system("agent_silent", `@${role.handle} 已 ${Math.round(silentMs / 1000)} 秒无 ACP 更新。可继续等待，或点击停止。`,
          { turnId, roleId: role.id, nodeId: options.nodeId, requestEventId: job.sourceEventId, silentMs, startedAt: this.turn.startedAt }));
      },
      onEvent: ({ channel, delta, toolUpdate, previousToolCategory }) => {
        if ((!delta && !toolUpdate) || !this.turnActive()) return;
        progress.promptObserved = true;
        progress.firstActivityMs ??= this.elapsed();
        if (channel === "text" && progress.firstTextMs === undefined && delta.trim()) progress.firstTextMs = this.elapsed();
        if (channel === "text" && progress.separateContinuation && delta) {
          delta = "\n\n" + delta;
          progress.separateContinuation = false;
        }
        if (toolUpdate) progress.firstToolMs ??= this.elapsed();
        if (toolUpdate || channel === "thought") closePromptQueue(progress, this.elapsed);
        if (this.watchdog.isWaitingForWorker() && (toolUpdate || channel === "thought")) {
          this.watchdog.setWaitingForWorker(false);
          this.watchdog.recordActivity(toolUpdate?.status === "in_progress");
        }
        if (toolUpdate) this.toolState.observeTool(toolUpdate, mode);
        if (toolUpdate) options.onToolActivity?.(toolUpdate);
        const live = job.liveTurns.get(turnId)!;
        const chunk: AgentChunk = {
          roleId: role.id, turnId, channel, delta, toolUpdate, previousToolCategory,
          ...(!live.lastSeq && { nodeId: live.nodeId, requestEventId: live.requestEventId, profileVersion: role.profileVersion,
            startedAt: live.startedAt, configOptions: live.configOptions }),
        };
        job.liveTurns.set(turnId, appendTurnChunk(live, chunk, this.deps.room.seq(this.acquired.room.id) + 1));
        this.deps.room.emit(this.acquired.room.id, "agent.chunk", chunk);
      },
      onPermissionRequest: async (request: AcpPermissionRequest) => {
        this.watchdog.check();
        if (!mcpServer || request.sessionId !== created.sessionId || !this.turnActive()) return "deny";
        const checked = await inspectToolPermission(request.toolCall, cwd, mode, mcpServer.name, permittedMcpTools,
          join(this.deps.dataDir, "memory"));
        this.watchdog.check();
        if (!this.turnActive()) return "deny";
        // A continuation can cite room evidence or deliver its original report, but may not repeat host commands.
        const call = request.toolCall;
        const roomTool = call.mcp?.server === mcpServer.name || call.name?.startsWith("mcp__" + mcpServer.name + "__") ||
          call.name?.startsWith("mcp_" + mcpServer.name + "_");
        if (checked.decision === "allow" && (!(this.toolState.recovery || this.toolState.auditReminder) || roomTool)) {
          if (mode === "edit" && !roomTool && toolCategory(call) !== "read") this.toolState.effectStarted = true;
          return "allow";
        }
        const label = permissionLabel(request);
        this.toolState.deny(call.toolCallId, label);
        this.deps.room.append(current(), { kind: "tool_denied", actorType: "agent", actorId: role.id,
          contentText: label, payload: { turnId, nodeId: options.nodeId, requestEventId: job.sourceEventId, kind: request.toolCall.kind } });
        return "deny";
      },
    } satisfies Pick<AcpPromptOptions, "onActivity" | "onSilence" | "onEvent" | "onPermissionRequest" | "onNotice">;
  }

  private persistResult(opened: OpenedSession, prepared: PreparedTurnPrompt, execution: PromptExecution): TurnResult {
    const { job, role, options, mode, identity, room, state, client, turnId, lease } = this.acquired;
    const tier = identity.tier;
    const { created, resumed, capabilities } = opened;
    const { handoff, workContext, checkpoint, checkpointCursor, cursor } = prepared;
    const { result, promptFailure, progress, submittedMs, durationMs } = execution;
    const current = this.deps.room.getRoom(room.id);
    const interruptedTurn = !this.turnActive() ? this.watchdog.interruption() : undefined;
    const live = job.liveTurns.get(turnId)!;
    const finalText = interruptedTurn || !result ? live.text : progress.partial
      ? [progress.partial, result.finalText.trimStart()].filter(Boolean).join("\n\n") : result.finalText;
    const { thought, tool, toolActivity, toolCount, toolCounts, blocks } = live;
    job.liveTurns.delete(turnId);
    const toolsFailed = this.toolState.toolsFailed();
    const empty = !interruptedTurn && result?.stopReason === "end_turn" && !result.finalText.trim() && !this.toolState.dispatched;
    const emptyFailure: EmptyFailure | undefined = empty && (this.toolState.deniedTools.size || toolsFailed || this.toolState.recovery)
      ? { reason: this.toolState.deniedTools.size ? "tool_denied" : "tools_failed", deniedTools: [...this.toolState.deniedTools.values()] } : undefined;
    const acpStopReason = result?.stopReason;
    const stopReason = interruptedTurn instanceof AcpTurnTimeoutError ? "timeout" : interruptedTurn ? "cancelled" :
      empty ? "empty_reply" : acpStopReason === "cancelled" ? "adapter_cancelled" : acpStopReason ?? "provider_error";
    const complete = stopReason === "end_turn";
    if (empty) {
      this.outcome.workerOutcome = "empty_reply";
      this.outcome.workerFailure = emptyFailure?.reason;
    }
    let mayHaveWritten: boolean | undefined;
    if (mode === "edit" && options.personalDialogue && tier === "direct") {
      if (this.toolState.effectStarted) mayHaveWritten = true;
      else if (!interruptedTurn && !promptFailure && result) {
        const answeredWithoutTools = complete && result.finalText.trim() && this.toolState.toolStatuses.size === 0;
        const onlySettledReadsOrDenials = (result.stopReason === "end_turn" || result.stopReason === "cancelled") && this.toolState.settledTools();
        if (answeredWithoutTools || onlySettledReadsOrDenials) mayHaveWritten = false;
      }
    }
    const event = { kind: "agent_message" as const, actorType: "agent" as const, actorId: role.id,
      mandateEpoch: job.epoch, contentText: finalText,
      payload: { turnId, nodeId: options.nodeId, instanceId: options.instanceId, stopReason, durationMs, profileVersion: role.profileVersion,
        timing: { acquiredMs: this.acquired.acquiredMs, initializedMs: this.initializedMs, configuredMs: opened.configuredMs, submittedMs,
          firstActivityMs: progress.firstActivityMs, firstTextMs: progress.firstTextMs, firstToolMs: progress.firstToolMs, queueMs: progress.queueMs,
          hot: lease.hot, resumed: !!resumed },
        requestEventId: job.sourceEventId, configOptions: created.configOptions, memorySources: [...this.memory.turn.sources.values()],
        ...(this.memory.turn.historyIds.size > 0 && { externalHistory: true, historyIds: [...this.memory.turn.historyIds] }),
        // A reply on this thread can refer to retained handoff data, even on an ordinary follow-up.
        ...((handoff || checkpoint.handoffSourceEventIds?.length) && { externalHistory: true }),
        ...(handoff && { handoff: handoff.receipt }),
        ...(job.side && tier==="direct" && identity.lead && !!state.team && mode==="edit" && complete && {leadReply:true}),
        contextDelivery: { ...workContext.delivery,
          expandedEventIds: [...this.memory.turn.expanded],
          state: result || progress.promptObserved ? "provided" : "unconfirmed" },
        ...(job.side && (tier === "subagent" || this.toolState.dispatched === "explore" && complete ? { audience: "progress" } : { sideDiscussion: true })),
        ...(mayHaveWritten !== undefined && { mayHaveWritten }),
        ...(interruptedTurn instanceof AcpTurnTimeoutError && { timeoutKind: interruptedTurn.kind }),
        ...(acpStopReason === "cancelled" && !interruptedTurn && { acpStopReason }),
        ...(emptyFailure && { emptyFailure }),
        ...(this.toolState.recovery && { toolRecovery: this.toolState.recovery }),
        ...(this.toolState.dispatched && { action: this.toolState.dispatched }), ...(this.toolState.auditReminder && { auditReminder: true }),
        ...(blocks?.length || tool.length ? { activity: { thought, tool, toolActivity, toolCount, toolCounts, blocks } } : {}) } };
    if (identity.persistentSession && this.deps.room.active(job)) saveRoleSession(this.deps.store, {
      ...checkpoint, lastSeenEventId: checkpointCursor || cursor || undefined,
      ...(empty && !identity.singleDialogue && { acpSessionId: undefined }),
      sessionStatus: complete ? "idle" : "interrupted", updatedAt: Date.now(),
    }, !!options.dialogueSession);
    this.deps.room.append(current, event, options.conclusion && complete && mode !== "readonly");
    if (interruptedTurn) throw interruptedTurn;
    if (!result) throw promptFailure;
    if (this.toolState.recovery && (empty || acpStopReason === "cancelled")) {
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
    if (options.worker?.taskKind === "review" && !this.toolState.dispatched) {
      throw new Error("@" + role.handle + " 未提交独立审查回执。已保留实现与回归结果，恢复时只重试审查。");
    }
    this.outcome.retainProcess = identity.persistentSession && capabilities.supportsLoadSession;
    this.outcome.workerOutcome = "completed";
    return { text: finalText, turnId, throughEventId: this.memory.turn.through };
  }

  private async finalize(): Promise<void> {
    const { job, role, options, active, lease, turnId, attemptStarted, identity, room } = this.acquired;
    this.watchdog.dispose();
    this.acquired.signal.removeEventListener("abort", this.onAbort);
    const durationMs = Math.round(performance.now() - attemptStarted);
    try {
      // A setup failure has no agent_message to retire its provisional UI, e.g. before a retry.
      if (job.liveTurns.delete(turnId)) this.deps.room.emit(room.id, "turn.progress", { turnId, phase: "ended" });
      this.binding?.release();
      await this.toolState.dispatchPending?.catch(() => undefined);
      const exited = await (active.cancellation ?? lease.release(this.outcome.retainProcess && this.turnActive() && !active.unverified));
      if (exited && !exited.verifiedExited) {
        if (this.outcome.workerOutcome === "completed") this.outcome.workerOutcome = "failed";
        active.unverified = job.unverified = true;
        throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
      }
      const last = identity.persistentSession && readRoleSession(this.deps.store, room.id, role.id, !!options.dialogueSession);
      if (this.deps.room.active(job) && last && last.sessionStatus === "running" && last.acpSessionId === active.sessionId) {
        saveRoleSession(this.deps.store, { ...last, sessionStatus: "interrupted", updatedAt: Date.now() }, !!options.dialogueSession);
      }
    } finally {
      try {
        if (options.worker) this.deps.store.workers.finishWorkerAttempt(turnId, this.outcome.workerOutcome, durationMs, this.outcome.workerFailure);
      } finally {
        job.agents.delete(turnId);
        this.acquired.finishActive();
      }
    }
  }
}

export async function runRoleAttempt(
  deps: TurnAttemptDeps,
  job: Job,
  role: RoleProfile,
  cwd: string,
  mode: "readonly" | "edit",
  text: string,
  options: TurnOptions,
  retry?: SetupRetry,
): Promise<TurnResult | SetupRetry> {
  const acquired = await acquireTurnLease(
    { store: deps.store, dataDir: deps.dataDir, room: deps.room, pool: deps.pool,
      totalTimeoutMs: deps.totalTimeoutMs, idleTimeoutMs: deps.idleTimeoutMs, ownProcess: deps.ownProcess },
    { job, role, cwd, mode, text, options, retry },
  );
  return new TurnAttempt(deps, acquired).run();
}
