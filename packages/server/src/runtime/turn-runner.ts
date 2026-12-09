import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { appendTurnChunk, type AgentChunk, type AgentToolActivity, type CommandSpec, type DeniedTool,
  type EmptyFailure, type LiveTurn, type MessageMedia, type RoleProfile, type StopTurnResult } from "@myharness/shared";
import { AcpClient, AcpProviderError, type AcpPermissionRequest } from "../acp/acp-client.js";
import { AcpSessionPool, type AcpLease, type AcpPoolKey } from "../acp/acp-session-pool.js";
import { roleLaunchArgs } from "../acp/launch-args.js";
import type { createTaskWorktree } from "../git/git-guard.js";
import { processTreeIsAlive, ProcessExitUnconfirmedError, runCommand } from "../process/process-supervisor.js";
import type { AttachmentStore } from "../storage/attachments.js";
import type { MemoryProfiles } from "../storage/memory-profiles.js";
import type { MemoryHit, RoomEvent, RoomRoleSessionRecord, Store } from "../storage/store.js";
import type { McpBridge, OrganizationAction } from "../transport/mcp-bridge.js";
import { workspaceSetupCommand } from "./workspace-setup.js";
import { HttpError, type OverrideInput } from "./inputs.js";
import { inspectToolPermission, prohibitedCommand, type RemoteAuthorization } from "./permission-policy.js";
import { memoryProfileContext, memoryWritingInstructions } from "./memory-context.js";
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
  roomId: string;
  sourceEventId?: number;
  side?: boolean;
  epoch: number;
  controller: AbortController;
  roleIds: Set<string>;
  agents: Map<string, LiveAgent>;
  liveTurns: Map<string, LiveTurn>;
  retries: Map<string, TurnRetry>;
  unverified: boolean;
  created?: Awaited<ReturnType<typeof createTaskWorktree>>;
  setupRequested?: boolean;
  protectionFailed?: boolean;
  finished: Promise<void>;
}

interface TurnRetry {
  resume: () => void;
}

interface TurnResult { text: string }

export interface TurnOptions {
  tier?: "neon" | "astra" | "subagent" | "direct";
  instanceId?: string;
  actions?: OrganizationAction["type"][];
  onAction?: (action: OrganizationAction) => void;
  conclusion?: boolean;
  authorization?: RemoteAuthorization;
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
    ? "This turn is authorized to edit in the assigned working directory. Preserve unrelated changes and follow the operator's prohibitions."
    : "This turn is read-only. Do not modify files or execute mutating commands.";
  const instructions = `You are @${handle} in a myHarness room. ${access} ` +
    "Use only this turn's advertised myHarness tools for delegation and memory. " +
    "Use list_knowledge_index, search_memory and read_memory_section to explore project knowledge. " +
    memoryWritingInstructions + " Only push or publish when explicitly authorized by the operator for this turn. Do not directly modify Git metadata.";
  const custom = rolePrompt.trim();
  return custom ? custom + "\n\n" + instructions : instructions;
}

export class TurnCancelledError extends Error {
  constructor() {
    super("Turn stopped by operator");
  }
}

class EmptyTurnError extends Error {
  constructor(readonly turnId: string) {
    super("ACP ended the turn without a reply after a tool failure");
  }
}

class AcpReattachError extends Error {
  constructor(cause: AcpProviderError) {
    super("ACP session could not be reattached to the pooled process", { cause });
  }
}

interface TurnContext extends RoomStateOperations {
  seq(id: string): number;
  getMemorySource(workspaceId: string, eventId: number): RoomEvent;
  backgroundFailure(roomId: string, error: unknown): void;
  jobForProcess(roomId: string, pid: number): Job | undefined;
  jobForRetry(roomId: string, turnId: string): Job | undefined;
}

export class TurnRunner {
  private readonly pool = new AcpSessionPool((key, pid, outcome) => this.processRetired(key, pid, outcome.verifiedExited));

  constructor(private readonly store: Store, private readonly dataDir: string, private readonly mcp: McpBridge,
    private readonly attachments: AttachmentStore, private readonly memoryProfiles: MemoryProfiles, private readonly room: TurnContext) {}

  owns(roomId: string, pid: number): boolean {
    return this.pool.owns(roomId, pid);
  }

  async close(): Promise<void> {
    if (!await this.pool.close()) throw new ProcessExitUnconfirmedError("Could not verify all ACP processes exited during daemon close");
  }

  signalRevocation(job: Job): void {
    job.controller.abort();
  }

  cancelAgent(agent: LiveAgent): ReturnType<AcpClient["forceKillTree"]> {
    return agent.cancellation ??= (async () => {
      if (agent.sessionId) await agent.client.cancel(agent.sessionId).catch(() => {});
      return agent.lease.retire();
    })();
  }

  async execute(job: Job, cwd: string, command: CommandSpec) {
    this.room.current(job);
    if (prohibitedCommand([command.command, ...command.args].join(" "), join(this.dataDir, "memory"))) throw new Error("Prohibited verification or setup command");
    const executable = await workspaceSetupCommand(command);
    const signal = job.controller.signal;
    let pid: number | undefined;
    try {
      return await runCommand(executable.command, executable.args, {
        cwd, signal, timeoutMs: command.timeoutMs ?? 120_000,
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
        if (!(error instanceof EmptyTurnError)) throw error;
        this.room.current(job);
        await this.waitForTurnRetry(job, error);
      }
    }
  }

  private waitForTurnRetry(job: Job, { turnId }: EmptyTurnError): Promise<void> {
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
      job.retries.set(turnId, { resume: () => { finish(); resolve(); } });
      signal.addEventListener("abort", abort, { once: true });
      this.room.emit(job.roomId, "turn.retries_changed", { retryableTurnIds: [...job.retries.keys()] });
    });
  }

  retryTurn(roomId: string, turnId: string): { turnId: string } {
    const room = this.room.getRoom(roomId);
    this.room.available(room);
    const job = this.room.jobForRetry(roomId, turnId);
    const retry = job?.retries.get(turnId);
    if (!job || !retry || !this.room.active(job)) throw new HttpError(404, "Turn is no longer waiting to retry");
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
    const key = { roomId: room.id, roleId: role.id, instanceId: options.instanceId, tier: options.tier ?? "direct", cwd: await realpath(cwd), profileVersion: role.profileVersion, mode,
      ...acpConfig(role, roleSession?.override) };
    const { model, effort, speedTier } = key;
    const lease = await this.pool.acquire(key, () => new AcpClient({ command: role.acpCommand,
      args: roleLaunchArgs(role, join(this.dataDir, "agy-isolation", role.id)), cwd,
      onProcessStart: (id) => this.ownProcess(job, id, true),
    }), job.controller.signal, state.team?.maxConcurrency);
    const { client } = lease;
    const turnId = randomUUID();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const active: LiveAgent = {
      client, lease, writesTask: mode === "edit" && (options.tier === "astra" || options.tier === "subagent"),
      controller: new AbortController(), finished,
    };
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
    let binding: ReturnType<McpBridge["bind"]> | undefined;
    let prompting = false;
    let retainProcess = false;
    const currentToolTurn = () => {
      if (!prompting) throw new Error("The MCP turn is no longer active");
      return currentTurn();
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
      let resumed = !options.instanceId && capabilities.supportsLoadSession &&
        roleSession?.profileVersion === role.profileVersion && roleSession.cwd === cwd ? roleSession.acpSessionId : undefined;
      let dispatched = false;
      binding = this.mcp.bind({
        actions: options.actions ?? [],
        dispatch: action => {
          currentToolTurn();
          if (dispatched) throw new Error("This turn has already dispatched an action");
          if (!options.onAction) throw new Error("No orchestration action is available");
          options.onAction(action);
          dispatched = true;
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
          if (mode === "readonly") throw new Error("Read-only turns cannot change memory");
          if (entry.target === "preference" && (options.tier !== "neon" || current.taskState.team?.neonRoleId !== role.id)) {
            throw new Error("Only the neon turn may update global preferences");
          }
          const { changed, event } = this.memoryProfiles.upsert(current, role.id, entry);
          if (event) this.room.emit(current.id, "event.appended", event);
          return { changed };
        },
      }, capabilities.supportsMcpHttp, uniqueMcpName);
      const mcpServer = binding.server;
      const rolePrompt = composeRolePrompt(role.rolePrompt, role.handle, mode);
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
        mandateEpoch: state.mandateEpoch, tier: options.tier ?? "direct",
        remoteAuthorization: options.authorization ?? null,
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
        history + "\n</room_delta>\n\n" + mcpContext + memoryProfileContext(this.memoryProfiles, room.workspaceId, options.tier === "neon") + mediaContext + text;
      const checkpoint: RoomRoleSessionRecord = {
        ...roleSession, roomId: room.id, roleId: role.id, profileVersion: role.profileVersion,
        acpSessionId: created.sessionId, cwd, sessionStatus: "running", updatedAt: Date.now(),
      };
      if (!options.instanceId) this.store.putRoomRoleSession(checkpoint);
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
          if (request.sessionId !== created.sessionId || !turnActive()) return "deny";
          const checked = await inspectToolPermission(request.toolCall, cwd, mode, mcpServer.name, options.actions,
            join(this.dataDir, "memory"), options.authorization);
          if (!turnActive()) return "deny";
          if (checked.decision === "allow") return "allow";
          const label = permissionLabel(request);
          deniedTools.set(label, { label });
          this.room.append(this.room.current(job), { kind: "tool_denied", actorType: "agent", actorId: role.id,
            contentText: label, payload: { turnId, kind: request.toolCall.kind } });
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
        payload: { turnId, instanceId: options.instanceId, stopReason, durationMs, requestEventId: job.sourceEventId, configOptions: created.configOptions, memorySources: [...sources.values()],
          ...(emptyFailure && { emptyFailure }),
          ...(blocks?.length || tool.length ? { activity: { thought, tool, toolActivity, toolCount, toolCounts, blocks } } : {}) } };
      if (!this.room.active(job)) {
        this.room.append(current, event);
        throw new Error("Turn was revoked");
      }
      if (!options.instanceId) this.store.putRoomRoleSession({
        ...checkpoint, lastSeenEventId: checkpointCursor || cursor || undefined,
        ...(emptyFailure && { acpSessionId: undefined }),
        sessionStatus: cancelled || emptyFailure ? "interrupted" : "idle", updatedAt: Date.now(),
      });
      this.room.append(current, event, options.conclusion && !emptyFailure && stopReason === "end_turn");
      if (cancelled) throw new TurnCancelledError();
      if (emptyFailure) {
        active.controller.abort();
        throw new EmptyTurnError(turnId);
      }
      if (stopReason !== "end_turn") throw new Error("Unexpected ACP stop reason " + stopReason);
      retainProcess = !options.instanceId && capabilities.supportsLoadSession;
      return { text: finalText };
    } finally {
      try {
        job.liveTurns.delete(turnId);
        binding?.release();
        const exited = await lease.release(retainProcess && turnActive() && !active.unverified);
        if (exited && !exited.verifiedExited) {
          active.unverified = job.unverified = true;
          throw new ProcessExitUnconfirmedError("Could not verify ACP process tree exited");
        }
        const last = !options.instanceId && this.store.getRoomRoleSession(room.id, role.id);
        if (this.room.active(job) && last && last.sessionStatus === "running" && last.acpSessionId === active.sessionId) {
          this.store.putRoomRoleSession({ ...last, sessionStatus: "interrupted", updatedAt: Date.now() });
        }
      } finally {
        job.agents.delete(turnId);
        finish();
      }
    }
  }
}
