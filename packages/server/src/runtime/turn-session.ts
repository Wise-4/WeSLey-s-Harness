import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { mainlineSummary, type AcpConfigOptionView, type AgentToolActivity, type HandoffReceipt, type LiveTurn, type MessageMedia,
  type ReviewRequestBinding, type RoleProfile, type TaskState, type WorkerExperience } from "@myharness/shared";
import { AcpClient, AcpProviderError, type AcpCapabilitiesNormalized, type AcpPromptOptions } from "../acp/acp-client.js";
import type { AcpLease, AcpPoolKey, AcpSessionPool } from "../acp/acp-session-pool.js";
import { roleLaunchArgs } from "../acp/launch-args.js";
import type { AttachmentStore } from "../storage/attachments.js";
import type { MemoryProfiles } from "../storage/memory-profiles.js";
import { workerExecutionSnapshot } from "../storage/worker-attribution.js";
import type { RoomRecord, RoomRoleSessionRecord, Store } from "../storage/store.js";
import { historyScope, type Handoffs } from "./handoff.js";
import type { OverrideInput } from "./inputs.js";
import { historySearchTool, workerExperienceTool, type DispatchReceipt, type McpBridgeContract, type OrganizationAction,
  type WorkerExperienceInput } from "./mcp-actions.js";
import { memoryProfileContext, memoryWritingInstructions } from "./memory-context.js";
import type { Recall } from "./recall.js";
import { system, type RoomStateOperations } from "./room-state.js";
import type { turnMemory } from "./turn-memory.js";
import type { Job, LiveAgent } from "./turn-types.js";
import { encodeContext, prepareWorkContext, type PreparedWorkContext } from "./work-context.js";
import type { WorkspaceStore } from "../storage/workspace-store.js";

export interface TurnResult { text: string; turnId: string; throughEventId?: number }

export interface TurnOptions {
  tier?: "astra" | "subagent" | "direct";
  nodeId?: string;
  instanceId?: string;
  actions?: OrganizationAction["type"][];
  reviewBinding?: ReviewRequestBinding;
  onAction?: (action: OrganizationAction, checkTurn: () => void) => DispatchReceipt | Promise<DispatchReceipt>;
  onToolActivity?: (activity: AgentToolActivity) => void;
  checkAuditCandidate?: () => Promise<void>;
  auditEvidenceEventIds?: number[];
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

const codexThreadKey = "codex-astra-v3";
const isBound = (session?: RoomRoleSessionRecord) => session?.routingContext?.startsWith(`["${codexThreadKey}",`);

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

export class AcpTurnTimeoutError extends Error {
  constructor(readonly kind: "idle" | "total", timeoutMs: number) {
    super(kind === "idle"
      ? `ACP 回合空闲超时（${timeoutMs} 毫秒）。可检查已保留的改动后继续。`
      : `ACP 回合达到总时限（${timeoutMs} 毫秒）。可检查已保留的改动后继续。`);
  }
}

export function turnTimeout(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^[0-9]+$/u.test(raw) || value < 1 || value > 2_147_483_647) {
    throw new Error(`${name} must be an integer between 1 and 2147483647`);
  }
  return value;
}

export const recoveryReports = new Set<OrganizationAction["type"]>(["report", "propose_work", "submit_audit", "escalate_functional"]);
export const readOnlyContinuation =
  "A tool failed or was denied during your previous response. Continue the same conversation using the evidence already available. " +
  "Do not repeat the command, retry host tools, dispatch work, or write anything. State what remains unverified. " +
  "Answer the original question in the operator's language. If this phase requires a structured report or product question, " +
  "use its existing reporting tool only when supported by the available evidence.";

export type SetupRetry = NonNullable<AcpProviderError["recovery"]> & { turnId: string; startedAt: number };

export interface TurnContext extends RoomStateOperations {
  recall: Recall;
  handoffs: Handoffs;
  seq(id: string): number;
  backgroundFailure(roomId: string, error: unknown): void;
  jobForProcess(roomId: string, pid: number): Job | undefined;
}

export interface SessionIdentity {
  operator: ReturnType<WorkspaceStore["operatorInstructions"]>;
  tier: "astra" | "subagent" | "direct";
  settings?: RoomRoleSessionRecord;
  roleSession?: RoomRoleSessionRecord;
  persistentSession: boolean;
  singleDialogue?: boolean;
  owner: boolean;
  lead: boolean;
  personal: string;
  model?: OverrideInput["model"];
  effort?: OverrideInput["effort"];
  speedTier?: OverrideInput["speedTier"];
  route?: string;
  dialogue?: string;
  instructionKey: (identity?: string) => string | undefined;
  priorDialogueContext?: string;
  routingContext?: string;
  dialogueContext?: string;
  permittedMcpTools: string[];
}

// 无团队时只认 Astra 句柄；已配置团队沿用双角色，子代理不继承私人指令。
export function receivesLeadInstructions(role: Pick<RoleProfile, "id" | "handle">, team: TaskState["team"],
  tier: SessionIdentity["tier"]): boolean {
  if (tier === "astra") return true;
  if (tier !== "direct") return false;
  return team ? role.id === team.astraRoleId || role.id === team.neonRoleId : role.handle === "astra";
}

export interface AcquiredTurn {
  job: Job;
  role: RoleProfile;
  cwd: string;
  mode: "readonly" | "edit";
  text: string;
  options: TurnOptions;
  retry?: SetupRetry;
  requestedAt: number;
  room: RoomRecord;
  state: TaskState;
  identity: SessionIdentity;
  lease: AcpLease;
  client: AcpClient;
  turnId: string;
  attemptStarted: number;
  active: LiveAgent;
  signal: AbortSignal;
  finishActive: () => void;
  acquiredMs: number;
}

export interface AcquireTurnDeps {
  store: Store;
  dataDir: string;
  room: TurnContext;
  pool: AcpSessionPool;
  totalTimeoutMs: number;
  idleTimeoutMs: number;
  ownProcess(job: Job, pid: number): void;
}

export interface AcquireTurnRequest {
  job: Job;
  role: RoleProfile;
  cwd: string;
  mode: "readonly" | "edit";
  text: string;
  options: TurnOptions;
  retry?: SetupRetry;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

export function readRoleSession(store: Store, roomId: string, roleId: string, dialogueSession: boolean): RoomRoleSessionRecord | undefined {
  return dialogueSession ? store.sessions.getDialogueSession(roomId, roleId) : store.sessions.getRoomRoleSession(roomId, roleId);
}

export function saveRoleSession(store: Store, session: RoomRoleSessionRecord, dialogueSession: boolean): void {
  if (dialogueSession) store.sessions.putDialogueSession(session);
  else store.sessions.putRoomRoleSession(session);
}

export async function acquireTurnLease(deps: AcquireTurnDeps, request: AcquireTurnRequest): Promise<AcquiredTurn> {
  const { job, role, mode, text, options, retry } = request;
  const requestedAt = performance.now();
  const room = deps.room.current(job);
  const state = room.taskState;
  const settings = deps.store.sessions.getRoomRoleSession(room.id, role.id);
  const roleSession = options.reviewBinding ? undefined : options.dialogueSession ? readRoleSession(deps.store, room.id, role.id, true) : settings;
  const tier = options.tier ?? "direct";
  const cwd = await realpath(request.cwd);
  // 首次诊断可以续接主仓会话，但不能覆盖其他目录中仍有效的工程写者检查点。
  const keepWriter = tier === "astra" && options.checkout !== "task" && roleSession?.acpSessionId &&
    roleSession.profileVersion === role.profileVersion && roleSession.cwd !== cwd;
  const scopedTask = tier==="astra" && !deps.room.handoffs.allowExternal(room,job.sourceEventId);
  const persistentSession = !options.reviewBinding && !job.handoff && !scopedTask && !options.instanceId && !keepWriter;
  // 读取外部原件的能力绑定这次职责，不能由角色昵称或同一模型继承。
  const owner = !options.reviewBinding && role.id === state.team?.astraRoleId && (tier === "astra" && !scopedTask ||
    tier === "direct" && !!options.dialogueSession && (!!job.handoff || historyScope(text)==="all"));
  if (job.handoff && (!owner || mode!=="readonly" || tier!=="direct")) throw new Error("Only the current lead can read task history");
  const operator = deps.store.workspaces.operatorInstructions();
  const lead = receivesLeadInstructions(role, state.team, tier);
  const personal = (operator.scope === "all" || lead) ? operator.text : "";
  const { model, effort, speedTier } = acpConfig(role, settings?.override);
  const route = options.dialogueSession ? JSON.stringify([model, effort, speedTier]) :
    options.astraRouting ? "astra-routing-v1" : undefined;
  // First-turn-only adapters keep the original prompt on load, even if the role is no longer a lead.
  const instructionKey = (identity?: string, access = mode) =>
    operator.revision ? JSON.stringify([identity, operator.revision, personal ? access : "off"]) : identity;
  const contextKey = (identity?: string, access = mode) => options.dialogueSession
    ? JSON.stringify([owner ? "astra" : "local-only", instructionKey(identity, access), access])
    : instructionKey(identity);
  const routingContext = contextKey(route);
  const dialogueKey = (access: typeof mode) => options.dialogueSession && model
    ? JSON.stringify(["codex-dialogue-v2", access, !!effort, !!speedTier]) : undefined;
  const dialogue = dialogueKey(mode);
  const priorMode = mode === "edit" ? "readonly" : "edit";
  const priorDialogueContext = options.dialogueSession && owner ? contextKey(dialogueKey(priorMode) ?? route, priorMode) : undefined;
  const dialogueContext = dialogue && contextKey(dialogue);
  const key: AcpPoolKey = { roomId: room.id, roleId: role.id, instanceId: options.instanceId, tier, cwd, profileVersion: role.profileVersion,
    mode, model, effort, speedTier, routingContext, dialogueContext };
  // A mode switch changes the pool key. Release the old subscription before the same thread moves to another process.
  if (options.dialogueSession && isBound(roleSession)) {
    const retired = await deps.pool.invalidate(other => other.roomId === room.id && other.roleId === role.id &&
      other.tier === "direct" && other.mode !== mode);
    if (!retired) throw new Error("旧的 Astra 进程尚未退出，已保留原线程。");
  }
  let acquireSignal = job.controller.signal;
  let waitTimer: NodeJS.Timeout | undefined;
  if (retry) {
    const { startedAt, turnId, stage, status } = retry;
    const limit = Math.min(deps.idleTimeoutMs, deps.totalTimeoutMs);
    const remaining = Math.ceil(startedAt + limit - performance.now());
    const timeout = new AcpTurnTimeoutError(limit === deps.totalTimeoutMs ? "total" : "idle", limit);
    if (remaining <= 0) throw timeout;
    deps.room.append(deps.room.current(job), system("acp_setup_retry",
      status === -32002 ? `@${role.handle} 的旧进程找不到会话，已退出。正在新进程中加载原会话。` :
        `@${role.handle} 连接宿主暂时失败（${stage}，${status}）。尚未发送提示，原进程已退出，正在重试一次。`,
      { roleId: role.id, nodeId: options.nodeId, requestEventId: job.sourceEventId, turnId, stage, status, audience: "progress" }));
    const wait = new AbortController();
    waitTimer = setTimeout(() => wait.abort(timeout), remaining).unref();
    acquireSignal = AbortSignal.any([acquireSignal, wait.signal]);
  }
  const lease = await deps.pool.acquire(key, () => new AcpClient({ command: role.acpCommand,
    args: roleLaunchArgs(role, join(deps.dataDir, "agy-isolation", role.id)), cwd, model, setupTimeoutMs: null,
    onProcessStart: (id) => deps.ownProcess(job, id),
  }), acquireSignal, state.team?.maxConcurrency, options.dialogueSession).finally(() => clearTimeout(waitTimer));
  const { client } = lease;
  const turnId = randomUUID();
  const attemptStarted = performance.now();
  const permittedMcpTools: string[] = [...options.actions ?? []];
  if (options.astraRouting) permittedMcpTools.push(workerExperienceTool);
  if (owner) permittedMcpTools.push(historySearchTool);
  const { promise: finished, resolve: finishActive } = deferred();
  const active: LiveAgent = {
    client, lease, writesTask: options.checkout === "task",
    controller: new AbortController(), finished,
  };
  job.agents.set(turnId, active);
  const signal = AbortSignal.any([job.controller.signal, active.controller.signal]);
  const acquiredMs = Math.round(attemptStarted - requestedAt);
  return {
    job, role, cwd, mode, text, options, retry, requestedAt, room, state,
    identity: { operator, tier, settings, roleSession, persistentSession, owner, lead, personal,
      model, effort, speedTier, route, dialogue, instructionKey, routingContext, dialogueContext, priorDialogueContext, permittedMcpTools },
    lease, client, turnId, attemptStarted, active, signal, finishActive, acquiredMs,
  };
}

export interface OpenSessionDeps {
  store: Store;
  memoryProfiles: MemoryProfiles;
  room: TurnContext;
}

export interface OpenSessionInput {
  acquired: AcquiredTurn;
  capabilities: AcpCapabilitiesNormalized;
  interrupted: Promise<never>;
  currentTurn: () => RoomRecord;
  progress: (phase: LiveTurn["phase"]) => void;
  bindMcp: (http: boolean, uniqueName: boolean) => ReturnType<McpBridgeContract["bind"]>;
}

export interface OpenedSession {
  capabilities: AcpCapabilitiesNormalized;
  uniqueMcpName: boolean;
  sessionContext?: string;
  memoryPreview: string;
  memoryDigest?: string;
  inheritedHistory: number[];
  resumed?: string;
  created: { sessionId: string; configOptions: AcpConfigOptionView[] };
  binding?: ReturnType<McpBridgeContract["bind"]>;
  configuredMs: number;
}

export async function openTurnSession(deps: OpenSessionDeps, input: OpenSessionInput): Promise<OpenedSession> {
  const { acquired, capabilities, interrupted, currentTurn, progress } = input;
  const { job, role, cwd, mode, options, room, state, identity, lease, client, active, turnId } = acquired;
  const { tier, settings, roleSession, owner, lead, personal, model, effort, speedTier,
    route, dialogue, dialogueContext, routingContext, instructionKey } = identity;
  const uniqueMcpName = capabilities.systemPromptStrategy === "antigravity_meta";
  // Codex rebinds MCP and reapplies explicit model controls after loading a thread.
  // Removing an explicit setting must still discard the host's previous value.
  const configurable = capabilities.closeBeforeLoad && dialogueContext;
  // Mode and MCP are per-turn controls. Only the reloadable Codex lead can move between them in one native dialogue.
  const primary = options.dialogueSession && !options.reviewBinding && (state.team ? role.id === state.team.astraRoleId : role.handle === "astra");
  const pinned = !!options.dialogueSession && isBound(roleSession);
  const singleDialogue = !!primary && !!capabilities.closeBeforeLoad;
  if (singleDialogue) {
    if (!capabilities.supportsLoadSession) throw new Error("Codex 当前不支持恢复会话，本轮未发送。");
    identity.persistentSession = true;
    identity.singleDialogue = true;
  }
  const sessionContext = singleDialogue
    ? JSON.stringify([codexThreadKey, identity.operator.revision, !!model, !!effort, !!speedTier])
    : configurable || routingContext;
  const memoryPreview = memoryProfileContext(deps.memoryProfiles, room.workspaceId,
    lead && !!state.team && (tier === "astra" || !!options.dialogueSession));
  const memoryDigest = options.dialogueSession ? createHash("sha256").update(memoryPreview).digest("hex") : undefined;
  const inheritedHistory = (owner || pinned || singleDialogue) && roleSession?.lastSeenEventId
    ? deps.store.roomEvents.historyReadAt(room.id, role.id, roleSession.lastSeenEventId) : [];
  const matchesSession = (saved: RoomRoleSessionRecord) => {
    if (inheritedHistory.length) {
      const sources = deps.store.memory.historyByIds(room.id, inheritedHistory, saved.lastSeenEventId!);
      if (!owner || sources.length !== inheritedHistory.length ||
          job.handoff?.workspaceOnly && sources.some(item => item.workspaceId !== room.workspaceId)) return false;
    }
    if (saved.handoffSourceEventIds?.length) retainedSources(deps.room, acquired, saved.handoffSourceEventIds);
    if (saved.lastSeenEventId && deps.store.memory.revokedSince(room.workspaceId, saved.lastSeenEventId)) return false;
    // A new preference is delivered below. Deletions and corrections are rejected by revokedSince.
    if (!singleDialogue && saved.memoryDigest && saved.memoryDigest !== memoryDigest) return false;
    if (saved.routingContext === sessionContext) return true;
    if (pinned) return false;
    // Import a scoped v2 checkpoint only when every component except the reconfigurable mode still matches.
    if (singleDialogue && saved.routingContext &&
        (saved.routingContext === (configurable || routingContext) || saved.routingContext === identity.priorDialogueContext)) return true;
    // V9 used to key direct checkpoints by exact settings, omitting access without personal rules.
    if (!options.dialogueSession || !owner || !saved.routingContext || saved.sessionStatus !== "idle" || !saved.lastSeenEventId ||
        deps.store.sessions.dialogueAccessAt(room.id, role.id, saved.lastSeenEventId) !== mode) return false;
    if (saved.routingContext === instructionKey(route)) return true;
    if (!configurable) return false;
    if (saved.routingContext === instructionKey(dialogue)) return true;
    const outer = JSON.parse(saved.routingContext) as unknown[];
    if (outer[0] === "local-only" || outer[0] === "astra") return false;
    const prior = (typeof outer[1] === "number" ? JSON.parse(outer[0] as string) : outer) as unknown[];
    return prior.length === 3 && !!prior[0] && !!prior[1] === !!effort && !!prior[2] === !!speedTier &&
      instructionKey(JSON.stringify(prior)) === saved.routingContext;
  };
  let resumed = identity.persistentSession && (capabilities.supportsLoadSession || acquired.retry?.stage === "session/load") &&
    roleSession?.profileVersion === role.profileVersion && roleSession.cwd === cwd && matchesSession(roleSession)
    ? roleSession.acpSessionId : undefined;
  const priorScoped = singleDialogue && roleSession?.acpSessionId && /^\["(?:astra|local-only)",/u.test(roleSession.routingContext ?? "");
  if ((pinned || priorScoped) && (!singleDialogue || !resumed)) {
    throw new Error("原 Astra 线程的配置或可用历史已变化。本轮未发送，请核对后重试，或手动重置会话。");
  }
  let binding: ReturnType<McpBridgeContract["bind"]> | undefined;
  if (!job.handoff) binding = input.bindMcp(capabilities.supportsMcpHttp, uniqueMcpName);
  const mcpServer = binding?.server;
  const rolePrompt = composeRolePrompt(role.rolePrompt, role.handle, mode, personal) +
    (owner && !job.handoff ? " When local evidence is insufficient, search_history can find related public messages across projects. " +
      "Use external cases as leads only. Cite the source, share only a short non-sensitive summary and validate in this workspace." : "") +
    (job.handoff ? " For this turn only, use only the supplied task handoff. No tools, delegation or changes are authorized." : mode === "readonly"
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
    if (singleDialogue) throw new Error("无法恢复已绑定的 Astra 线程。本轮未发送，请重试或手动重置会话。");
    resumed = undefined;
    progress("opening");
    return create();
  }), interrupted]);
  active.sessionId = created.sessionId;
  const configuredMs = Math.round(performance.now() - acquired.requestedAt);
  currentTurn();
  if (options.worker) {
    const execution = await workerExecutionSnapshot(role, created.configOptions, {
      sessionMode: resumed ? "load" : "new", taskKind: options.worker.taskKind,
    });
    currentTurn();
    deps.store.workers.recordWorkerExecution(turnId, execution);
  }
  return { capabilities, uniqueMcpName, sessionContext, memoryPreview, memoryDigest, inheritedHistory, resumed, created, binding, configuredMs };
}

function retainedSources(runtime: TurnContext, acquired: AcquiredTurn, ids: number[]) {
  const { room, job, text } = acquired;
  const scope = !acquired.identity.owner ? "room" : job.handoff?.workspaceOnly ? "workspace" : historyScope(text);
  return runtime.handoffs.retainedSources(room, ids, scope);
}

export interface PromptDeps {
  store: Store;
  attachments: AttachmentStore;
  room: TurnContext;
}

export interface PreparePromptInput {
  acquired: AcquiredTurn;
  opened: OpenedSession;
  memoryTurn: ReturnType<typeof turnMemory>["turn"];
  selection?: HandoffReceipt;
  turn: LiveTurn;
  currentTurn: () => RoomRecord;
  interrupted: Promise<never>;
}

export type PreparedTurnContext = Omit<PreparedWorkContext, "delivery"> & {
  delivery: PreparedWorkContext["delivery"] & { promptTextBytes: number };
};

export interface PreparedTurnPrompt {
  prompt: string;
  images?: AcpPromptOptions["images"];
  handoff?: Awaited<ReturnType<Handoffs["prepare"]>>;
  workContext: PreparedTurnContext;
  checkpoint: RoomRoleSessionRecord;
  checkpointCursor: number;
  cursor: number;
  mcpContext: string;
}

export async function prepareTurnPrompt(deps: PromptDeps, input: PreparePromptInput): Promise<PreparedTurnPrompt> {
  const { acquired, opened, memoryTurn, selection, turn, currentTurn, interrupted } = input;
  const { job, role, cwd, mode, text, options, room, state, identity, turnId } = acquired;
  const { tier, operator, roleSession, persistentSession, owner, lead, personal } = identity;
  const { capabilities, uniqueMcpName, sessionContext, memoryDigest, inheritedHistory, resumed, created, binding } = opened;
  const cursor = resumed ? roleSession?.lastSeenEventId ?? 0 : 0;
  const dialogueCursor = options.dialogueSession && roleSession?.sessionStatus === "idle" ? cursor : 0;
  const checkpointCursor = deps.store.roomEvents.roomEventCursor(room.id);
  const contextRoom = deps.room.getRoom(room.id);
  const workContext = prepareWorkContext(deps.store, contextRoom, {
    throughEventId: checkpointCursor, requestEventId: job.sourceEventId, sourceEventIds: job.conversationEventIds,
    nodeId: options.worker?.taskKind === "implementation" ? options.worker.nodeId : undefined,
    afterEventId: dialogueCursor, dialogueRoleId: role.id, externalReader: owner && !job.handoff,
    ...(options.reviewBinding && { priorityEventIds: options.reviewBinding.contextEventIds }),
  });
  if (options.reviewBinding) job.deliveredEventIds = new Set(workContext.delivery.eventIds);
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
    const event = id === undefined ? undefined : deps.store.roomEvents.getEvent(room.workspaceId, id);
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
        deps.room.append(currentTurn(), system("attachment_notice", `@${role.handle} 的 ACP 适配器不支持图片，本轮只接收文字与文件路径。`,
          { roleId: role.id, turnId, sourceEventId: id, attachmentIds: message.attachments.map(({ id }) => id) }));
      }
    }
    context.push("The user attached these images, but your ACP adapter cannot receive image blocks. Tell the user if the images are required.\n" +
      JSON.stringify(imageDescriptors.map(({ name }) => name)));
  }
  const images = capabilities.supportsImages && imageDescriptors.length ? await Promise.race([
    Promise.all(imageDescriptors.map(async (image) => ({
      mimeType: image.mimeType, data: (await deps.attachments.read(room.id, image)).toString("base64"),
    }))), interrupted,
  ]) : undefined;
  currentTurn();
  const mediaContext = context.length ? "<message_context>\n" + context.join("\n\n") + "\n</message_context>\n\n" : "";
  const mcpServer = binding?.server;
  const mcpContext = uniqueMcpName && mcpServer ? `<active_mcp_server name="${mcpServer.name}">\n` +
    `Use only tools starting with mcp_${mcpServer.name}_ for this turn's Straw work. Prior myharness-mcp tools and aliases are expired.\n` +
    "</active_mcp_server>\n\n" : "";
  const memory = dialogueCursor && memoryDigest === roleSession?.memoryDigest ? "" :
    dialogueCursor && !opened.memoryPreview ? "The previous saved memory preview was cleared. Use the current room evidence.\n\n" : opened.memoryPreview;
  const retainedContext = redact ? redact(workContext.prompt) : workContext.prompt;
  const dialogueAccess = !options.personalDialogue ? "" : mode === "readonly"
    ? "This turn is read-only. Do not modify files or execute mutating commands.\n\n"
    : "Use the current request and its clarifications, not earlier handoff choices or permissions. This conversation has edit access to the registered project. Use its files and tools for the local changes or investigation requested by the operator. If the operator requests analysis or a plan, explain your findings and wait for authorization before changing project files.\n\n";
  const handoff = selection && await Promise.race([
    deps.room.handoffs.prepare(currentTurn(),selection,job.sourceEventId!),interrupted,
  ]);
  const prompt = "<pinned_task_state>\n" + taskHeader + "\n</pinned_task_state>\n\n" + mcpContext +
    retainedContext + (redact ? redact(memory) : memory) + mediaContext + dialogueAccess + (handoff?.prompt ?? options.instructions ?? "") + text;
  const delivery = {
    ...workContext.delivery,
    ...(handoff && { handoffBytes: handoff.bytes }),
    inputBytes: Buffer.byteLength(retainedContext) + (handoff?.bytes??0),
    promptTextBytes: Buffer.byteLength(prompt),
    acceptanceRevision: state.organization?.engineering?.acceptanceRevision,
  };
  workContext.delivery = delivery;
  deps.room.append(currentTurn(), system("context_prepared", undefined, {
    turnId, roleId: role.id, nodeId: options.nodeId, requestEventId: job.sourceEventId, mandateEpoch: job.epoch,
    operatorInstructions: { revision: operator.revision, scope: operator.scope, applied: !!personal },
    handoff: handoff?.receipt,
    taskSourceEventId: state.taskSourceEventId, ...delivery, access: mode, checkout: options.checkout ?? "project", tier,
  }));
  // Persist exposure before session/prompt, including a turn that later fails or is stopped.
  const handoffIds = identity.singleDialogue ? [...new Set([
    ...(resumed ? roleSession?.handoffSourceEventIds ?? [] : []), ...(handoff?.receipt.sourceEventIds ?? []),
  ])] : [];
  if (handoffIds.length) {
    retainedSources(deps.room, acquired, handoffIds);
    memoryTurn.handoffSources = () => retainedSources(deps.room, acquired, handoffIds);
  }
  const checkpoint: RoomRoleSessionRecord = {
    ...roleSession, roomId: room.id, roleId: role.id, profileVersion: role.profileVersion,
    handoffSourceEventIds: handoffIds.length ? handoffIds : undefined,
    acpSessionId: created.sessionId, cwd, routingContext: sessionContext, memoryDigest, sessionStatus: "running", updatedAt: Date.now(),
  };
  if (persistentSession) saveRoleSession(deps.store, checkpoint, !!options.dialogueSession);
  if (handoff) turn.handoff = {...handoff.receipt,preparedEventId:job.sourceEventId!};
  turn.configOptions = created.configOptions;
  return { prompt, images, handoff, workContext: { ...workContext, delivery }, checkpoint, checkpointCursor, cursor, mcpContext };
}
