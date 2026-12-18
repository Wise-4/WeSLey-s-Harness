import { extname } from "node:path";
import { acpEnvironment } from "./launch-args.js";
import { Readable, Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import {
  PROTOCOL_VERSION,
  RequestError,
  client,
  methods,
  ndJsonStream,
  type ClientConnection,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type McpServer,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionModeState,
  type SessionNotification,
  type SessionOptionsRequest,
  type SessionOptionsResponse,
  type SystemPrompt,
  type ToolCallContent,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { toolCategory, type AgentToolActivity, type ImageMimeType, type ToolCategory } from "@myharness/shared";
import { ProcessSupervisor } from "../process/process-supervisor.js";
import {
  AcpConfigurationError,
  configKey,
  configValue,
  configViews,
  type AcpConfigKey,
  type AcpConfigOptionView,
  type AcpSessionSettings,
} from "./options.js";

export { AcpConfigurationError } from "./options.js";
export type { AcpConfigOptionView, AcpSessionSettings } from "./options.js";

const methodsSession = methods.agent.session;
const setupTimeout = 45_000;
const cancelGraceMs = 300;

export interface AcpCapabilitiesNormalized {
  supportsLoadSession: boolean;
  supportsSessionOptions?: boolean;
  closeBeforeLoad?: boolean;
  refreshModelCatalog?: boolean;
  systemPromptStrategy: "standard_session" | "antigravity_meta" | "first_turn_block";
  supportsModes: boolean;
  supportedConfigKeys: string[];
  supportsMcpHttp: boolean;
  supportsImages: boolean;
}

export interface AcpStreamEvent {
  channel: "text" | "thought" | "tool";
  delta: string;
  toolUpdate?: AgentToolActivity;
  previousToolCategory?: ToolCategory;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: {
    toolCallId: string;
    name?: string | null;
    title?: string | null;
    kind?: string | null;
    rawInput?: unknown;
    locations?: Array<{ path: string; line?: number | null }> | null;
    mcp?: { server: string; tool: string };
    fileChanges?: Array<{ path: string; kind: unknown }>;
  };
  options: Array<{ optionId: string; kind: string; name: string }>;
}

export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env?: Record<string, string> }
  | { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> };

export interface AcpSessionOptions extends AcpSessionSettings {
  sessionId?: string;
  discoverModels?: boolean;
  cwd: string;
  rolePrompt: string;
  mcpServers?: AcpMcpServer[];
}

export interface AcpPromptOptions {
  sessionId: string;
  text: string;
  images?: Array<{ mimeType: ImageMimeType; data: string }>;
  onEvent: (event: AcpStreamEvent) => void;
  onActivity?: (toolInProgress: boolean) => void;
  onSilence?: (ms: number) => void;
  onNotice?: (title:string, queuePosition?:number) => void;
  onPermissionRequest: (request: AcpPermissionRequest) => Promise<"allow" | "deny">;
}

export interface AcpAdapter {
  readonly pid: number | undefined;
  start(): Promise<AcpCapabilitiesNormalized>;
  createOrLoadSession(input: AcpSessionOptions): Promise<{ sessionId: string; configOptions: AcpConfigOptionView[] }>;
  configure(sessionId: string, settings: AcpSessionSettings): Promise<AcpConfigOptionView[]>;
  prompt(options: AcpPromptOptions): Promise<{ stopReason: string; finalText: string }>;
  cancel(sessionId: string): Promise<void>;
  forceKillTree(): Promise<{ verifiedExited: boolean }>;
}

export type AcpFailureKind = "quota_exhausted" | "auth_required" | "provider_error";
type SetupStage = "initialize" | "session/new" | "session/load" | "session/set_config_option";
type SetupRecovery = { stage: SetupStage; status: 502 | 503 | 504 } | { stage: "session/load"; status: -32002 | -32601 };

export class AcpProviderError extends Error {
  constructor(readonly kind: AcpFailureKind, message: string, readonly code?: number, readonly recovery?: SetupRecovery) {
    super(message);
    this.name = "AcpProviderError";
  }
}

interface Turn {
  options: AcpPromptOptions;
  activity: () => void;
  permissions: AbortController;
  settled: Promise<void>;
  chunks: string[];
  toolCalls: Map<string, AcpPermissionRequest["toolCall"]>;
  toolCategories: Map<string, ToolCategory>;
  toolProgress: Map<string, ToolProgress>;
  runningTools: Set<string>;
  lastChannel?: AcpStreamEvent["channel"];
}

interface ToolProgress {
  status: NonNullable<AgentToolActivity["status"]>;
  content?: ToolCallContent[];
  rawOutput?: unknown;
}

interface SessionState {
  options: SessionConfigOption[];
  modes?: SessionModeState | null;
  firstTurnRole?: string;
  configuring?: boolean;
  turn?: Turn;
}

const textBlock = (text: string) => ({ type: "text" as const, text });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function waitWithin<T>(request: Promise<T>, timeout: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function providerFailure(error: unknown, stage?: SetupStage, sessionId?: string): AcpProviderError {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof RequestError)) return new AcpProviderError("provider_error", message);
  const code = error.code;
  const data = record(error.data);
  const codexError = Object.values(record(data.codexErrorInfo))[0];
  const status = data.status ?? data.statusCode ?? record(codexError).httpStatusCode;
  const detail = typeof data.message === "string" ? data.message :
    typeof data.details === "string" ? data.details.trim().slice(0, 600) || message : message;
  if (code === RequestError.authRequired().code || code === 401 || status === 401 || data.codexErrorInfo === "unauthorized") {
    return new AcpProviderError("auth_required", detail, code);
  }
  if (code === 429 || status === 429 || data.errorKind === "rate_limit"
    || data.codexErrorInfo === "usageLimitExceeded" || data.codexErrorInfo === "rateLimitExceeded"
    || /\b(resource_exhausted|quota exhausted|quota exceeded|usage limit reached|too many requests|rate limit exceeded)\b/i.test(detail)) {
    return new AcpProviderError("quota_exhausted", detail, code);
  }
  // An RPC error names the failed operation. EOF, stderr and free-form error text do not.
  const http = status ?? code;
  if (stage && (code === -32603 || code === http) && (http === 502 || http === 503 || http === 504) && !data.errorKind) {
    return new AcpProviderError("provider_error", detail, code, { stage, status: http });
  }
  if (stage === "session/load" && status === undefined && !data.errorKind &&
      (code === -32002 && data.sessionId === sessionId || code === -32601 && data.method === methodsSession.load)) {
    return new AcpProviderError("provider_error", detail, code, { stage, status: code });
  }
  return new AcpProviderError("provider_error", detail, code);
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function mcpIdentity(input: unknown): AcpPermissionRequest["toolCall"]["mcp"] {
  const { server, tool } = record(input);
  if (typeof server === "string" && server && typeof tool === "string" && tool) return { server, tool };
}

function claudeMcpIdentity(meta: unknown, fallbackName?: string | null): AcpPermissionRequest["toolCall"]["mcp"] {
  const claude = record(record(meta).claudeCode);
  const toolName = typeof claude.toolName === "string" ? claude.toolName : fallbackName;
  const declared = typeof claude.mcpServer === "string" ? claude.mcpServer : record(claude.mcpServer).name;
  const server = typeof declared === "string" && declared ? declared : undefined;
  if (typeof toolName !== "string" || !toolName) return;
  if (!toolName.startsWith("mcp__")) return server && !toolName.startsWith("mcp_") ? { server, tool: toolName } : undefined;
  const rest = toolName.slice("mcp__".length);
  const separator = rest.indexOf("__");
  if (separator <= 0 || separator + 2 >= rest.length) return;
  return { server: server ?? rest.slice(0, separator), tool: rest.slice(separator + 2) };
}

function fileChanges(content?: ToolCallContent[] | null) {
  return content?.flatMap((item) => item.type === "diff" ? [{ path: item.path, kind: item._meta?.kind }] : []);
}

function recordToolOutput(progress: ToolProgress, { content, rawOutput }: ToolCallUpdate): boolean {
  let changed = false;
  if (content?.some((item) => item.type !== "content" || item.content.type !== "text" || item.content.text.trim())
    && !isDeepStrictEqual(content, progress.content)) {
    progress.content = content;
    changed = true;
  }
  if ((typeof rawOutput === "string" ? rawOutput.trim() : rawOutput != null)
    && !isDeepStrictEqual(rawOutput, progress.rawOutput)) {
    progress.rawOutput = rawOutput;
    changed = true;
  }
  return changed;
}

function enrichPermission(request: RequestPermissionRequest, observed?: AcpPermissionRequest["toolCall"]): AcpPermissionRequest {
  const call = request.toolCall;
  const reported = fileChanges(call.content);
  const name = call.name === undefined ? observed?.name : call.name;
  const claudeMcp = claudeMcpIdentity(call._meta, name) ?? claudeMcpIdentity(request._meta, name);
  const identity = observed?.mcp;
  const requestedIdentity = call.rawInput === undefined ? identity : mcpIdentity(call.rawInput);
  const codexMcp = identity && request._meta?.is_mcp_tool_approval === true &&
    requestedIdentity?.server === identity.server && requestedIdentity.tool === identity.tool &&
    (call.name === undefined || call.name === (observed?.name ?? identity.tool)) ? identity : undefined;
  const mcp = codexMcp ?? claudeMcp;
  if (!observed) {
    return { ...request, toolCall: { ...call, mcp, fileChanges: reported } };
  }
  return {
    ...request,
    toolCall: {
      ...call,
      name: name ?? mcp?.tool,
      title: call.title === undefined ? observed.title : call.title,
      kind: call.kind === undefined ? observed.kind : call.kind,
      rawInput: call.rawInput === undefined ? observed.rawInput : call.rawInput,
      locations: call.locations === undefined ? observed.locations : call.locations,
      mcp,
      fileChanges: reported?.length ? [...(observed.fileChanges ?? []), ...reported] : observed.fileChanges,
    },
  };
}

function capabilitiesFrom(response: InitializeResponse): AcpCapabilitiesNormalized {
  const caps = response.agentCapabilities;
  const antigravity = (response._meta?.antigravity ?? caps?._meta?.antigravity) as
    | { systemPrompt?: { append?: boolean } }
    | undefined;
  const systemPromptStrategy = caps?.sessionCapabilities?.systemPrompt != null ? "standard_session"
    : antigravity?.systemPrompt?.append === true ? "antigravity_meta" : "first_turn_block";
  return {
    supportsLoadSession: caps?.loadSession === true,
    ...(caps?.sessionCapabilities?.options && { supportsSessionOptions: true }),
    ...((response.agentInfo?.name === "@agentclientprotocol/codex-acp" || response.agentInfo?.name === "@zed-industries/codex-acp") &&
      caps?.sessionCapabilities?.close != null && { closeBeforeLoad: true }),
    ...(response.agentInfo?.name === "@agentclientprotocol/claude-agent-acp" &&
      caps?.sessionCapabilities?.close != null && { refreshModelCatalog: true }),
    systemPromptStrategy,
    supportsModes: false,
    supportedConfigKeys: [],
    supportsMcpHttp: caps?.mcpCapabilities?.http === true,
    supportsImages: caps?.promptCapabilities?.image === true,
  };
}

function wireMcp(server: AcpMcpServer): McpServer {
  if ("type" in server) return server;
  const { env, ...stdio } = server;
  return { ...stdio, env: Object.entries(env ?? {}).map(([name, value]) => ({ name, value })) };
}

function roleFields(strategy: AcpCapabilitiesNormalized["systemPromptStrategy"], rolePrompt: string): {
  systemPrompt?: SystemPrompt;
  _meta?: { antigravity: { systemPrompt: { append: string } } };
} {
  const prompt = rolePrompt.trim();
  if (!prompt) return {};
  if (strategy === "standard_session") return { systemPrompt: { mode: "append", content: [textBlock(prompt)] } };
  if (strategy === "antigravity_meta") return { _meta: { antigravity: { systemPrompt: { append: prompt } } } };
  return {};
}

export class AcpClient implements AcpAdapter {
  private readonly sessions = new Map<string, SessionState>();
  private supervisor?: ProcessSupervisor;
  private connection?: ClientConnection;
  private startup?: Promise<AcpCapabilitiesNormalized>;
  private capabilities?: AcpCapabilitiesNormalized;
  private closing?: Promise<{ verifiedExited: boolean }>;
  private retired = false;
  private stderr = Buffer.alloc(0);

  constructor(private readonly launch: {
    command: string;
    args: string[];
    cwd: string;
    env?: NodeJS.ProcessEnv;
    setupTimeoutMs?: number | null;
    model?: string;
    onProcessStart?: (pid: number) => void;
  }) {}

  get pid(): number | undefined {
    return this.supervisor?.child.pid;
  }

  get processExited(): Promise<unknown> | undefined {
    return this.supervisor?.exited;
  }

  hasProcessTreeExited(): boolean {
    return this.supervisor?.hasExited() ?? true;
  }

  start(): Promise<AcpCapabilitiesNormalized> {
    if (this.retired) return Promise.reject(new AcpProviderError("provider_error", "ACP process has been retired"));
    return this.startup ??= this.open();
  }

  private setupRequestOptions() {
    const { setupTimeoutMs = setupTimeout } = this.launch;
    if (setupTimeoutMs === null) return undefined;
    return { cancellationSignal: AbortSignal.timeout(setupTimeoutMs), stopWaitingOnCancel: true };
  }

  private async open(): Promise<AcpCapabilitiesNormalized> {
    const { command, args, cwd, env, onProcessStart } = this.launch;
    if (process.platform === "win32" && [".cmd", ".bat"].includes(extname(command).toLowerCase())) {
      throw new AcpProviderError("provider_error", "Use an ACP .exe or launch its JavaScript entry with Node on Windows");
    }
    try {
      const supervisor = new ProcessSupervisor(command, args, {
        cwd, env: acpEnvironment(command, args, env, this.launch.model), watchParent: true,
        onProcessStart: (pid, watched) => {
          this.supervisor = watched;
          onProcessStart?.(pid);
        },
      });
      this.supervisor = supervisor;
      const { child } = supervisor;
      child.stderr.on("data", (bytes: Buffer) => {
        const tail = bytes.subarray(-2048);
        this.stderr = Buffer.concat([this.stderr.subarray(Math.max(0, this.stderr.length + tail.length - 2048)), tail]);
      });
      const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
      const connection = client()
        .onRequest(methods.client.session.requestPermission, ({ params, signal }) => this.permission(params, signal))
        .onNotification(methods.client.session.update, ({ params }) => this.update(params))
        .connect(stream);
      this.connection = connection;
      void supervisor.closed.then(
        ({ code, signal }) => connection.close(new Error(`ACP process exited (code=${code}, signal=${signal})`)),
        (error: unknown) => connection.close(error),
      );
      const response = await connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { session: { configOptions: { boolean: {} } } },
        clientInfo: { name: "myharness", version: "0.1.0" },
      }, this.setupRequestOptions());
      if (response.protocolVersion !== PROTOCOL_VERSION) throw new Error(`Unsupported ACP version ${response.protocolVersion}`);
      return this.capabilities = capabilitiesFrom(response);
    } catch (error) {
      const failure = await this.failure(error, "initialize");
      await this.forceKillTree();
      throw failure;
    }
  }

  async discoverOptions(cwd: string, model?: string): Promise<AcpConfigOptionView[]> {
    // session/options 只报告默认配置。明确指定型号时直接走实际配置，避免串行探测两次。
    const capabilities = await this.start();
    if (!model && capabilities.supportsSessionOptions && !capabilities.refreshModelCatalog) {
      try {
        const result = await this.agent().request<SessionOptionsResponse, SessionOptionsRequest>(
          methodsSession.options, { cwd }, this.setupRequestOptions());
        const views = configViews(result.configOptions ?? [], result.modes);
        if (views.some(option => option.key === "model" && option.options.length)) return views;
      } catch (error) {
        if (!(error instanceof RequestError && error.code === -32601)) throw await this.failure(error);
      }
    }
    return (await this.createOrLoadSession({ cwd, rolePrompt: "", model, discoverModels: true })).configOptions;
  }

  async createOrLoadSession(input: AcpSessionOptions): Promise<{ sessionId: string; configOptions: AcpConfigOptionView[] }> {
    const capabilities = await this.start();
    const agent = this.agent();
    const { cwd, rolePrompt } = input;
    const mcpServers = (input.mcpServers ?? []).map(wireMcp);
    if (!capabilities.supportsMcpHttp && mcpServers.some((server) => "type" in server && server.type === "http")) {
      throw new AcpProviderError("provider_error", "ACP provider did not advertise HTTP MCP support");
    }
    const payload = {
      cwd,
      mcpServers,
      ...roleFields(capabilities.systemPromptStrategy, rolePrompt),
    };
    const open = async () => {
      if (input.sessionId !== undefined) {
        if (!capabilities.supportsLoadSession) throw new Error("ACP provider does not support session/load");
        const sessionId = input.sessionId;
        const loaded = await agent.request<LoadSessionResponse, LoadSessionRequest>(methodsSession.load,
          { ...payload, sessionId }, this.setupRequestOptions());
        return { ...loaded, sessionId };
      }
      return agent.request<NewSessionResponse, NewSessionRequest>(methodsSession.new, payload, this.setupRequestOptions());
    };
    const close = async (sessionId: string) => {
      await agent.request(methodsSession.close, { sessionId }, this.setupRequestOptions());
      this.sessions.delete(sessionId);
    };
    const operation = input.sessionId === undefined ? "session/new" : "session/load";
    let stage: SetupStage | undefined;
    let response: NewSessionResponse;
    try {
      // A live Codex thread keeps its previous MCP connection until its subscription is closed.
      if (input.sessionId && capabilities.closeBeforeLoad && this.sessions.has(input.sessionId)) await close(input.sessionId);
      stage = operation;
      response = await open();
      // Claude Code can initially advertise only built-in models while gateway discovery warms up.
      // Reopen before the first prompt only, preserving the exact durable ID on a load.
      if (capabilities.refreshModelCatalog) {
        const desired = input.model;
        const missing = desired && !configViews(response.configOptions ?? [])
          .some(option => option.key === "model" && configValue(option, "model", desired) !== undefined);
        if (input.discoverModels || missing) {
          stage = undefined;
          await close(response.sessionId);
          stage = operation;
          response = await open();
        }
      }
    } catch (error) {
      throw await this.failure(error, stage, input.sessionId);
    }
    const { sessionId } = response;
    this.sessions.set(sessionId, {
      options: response.configOptions ?? [],
      modes: response.modes,
      firstTurnRole: input.sessionId === undefined && capabilities.systemPromptStrategy === "first_turn_block" ? rolePrompt : undefined,
    });
    this.refreshCapabilities();
    return { sessionId, configOptions: await this.configure(sessionId, input) };
  }

  async configure(sessionId: string, settings: AcpSessionSettings): Promise<AcpConfigOptionView[]> {
    const agent = this.agent();
    const state = this.sessionState(sessionId);
    if (state.turn || state.configuring) throw new Error("ACP session is busy");
    state.configuring = true;
    const requested: Array<[AcpConfigKey, string | undefined]> = [
      ["model", settings.model], ["effort", settings.effort], ["speed", settings.speedTier], ["mode", settings.mode],
    ];
    const applied: Array<{ key: AcpConfigKey; desired: string; value: string | boolean }> = [];
    try {
      for (const [key, desired] of requested) {
        if (desired === undefined) continue;
        const views = configViews(state.options, state.modes);
        const option = views.find((view) => view.key === key);
        const value = option && configValue(option, key, desired);
        if (value === undefined || !option) {
          // A room may switch to a model without a setting inherited from the role.
          if ((key === "effort" || key === "speed") && settings.inherited?.[key]) continue;
          throw new AcpConfigurationError(key, desired, views);
        }
        applied.push({ key, desired, value });
        if (value === option.currentValue) continue;

        const raw = state.options.find((entry) => configKey(entry) === key && entry.id === option.id);
        if (raw) {
          const result = await agent.request(methodsSession.setConfigOption, {
            sessionId,
            configId: raw.id,
            ...(typeof value === "boolean" ? { type: "boolean" as const, value } : { value }),
          }, this.setupRequestOptions()).catch(async (error: unknown) => {
            if (error instanceof RequestError && error.code === RequestError.invalidParams().code) {
              throw new AcpConfigurationError(key, desired, configViews(state.options, state.modes));
            }
            const cause = await this.failure(error, "session/set_config_option");
            cause.message = "配置 " + key + "（" + desired + "）失败：" + cause.message;
            throw cause;
          });
          state.options = result.configOptions;
        } else {
          if (!state.modes || typeof value !== "string") throw new AcpConfigurationError(key, desired, views);
          await agent.request(methodsSession.setMode, { sessionId, modeId: value }, this.setupRequestOptions())
            .catch(async (error: unknown) => { throw await this.failure(error); });
          state.modes.currentModeId = value;
        }
      }
      // Applying effort or speed can also change the selected model. Verify the final snapshot as a unit.
      const final = configViews(state.options, state.modes);
      for (const { key, desired, value } of applied) {
        if (final.find(o => o.key === key)?.currentValue !== value) throw new AcpConfigurationError(key, desired, final);
      }
      return final;
    } finally {
      state.configuring = false;
      this.refreshCapabilities();
    }
  }

  async prompt(options: AcpPromptOptions): Promise<{ stopReason: string; finalText: string }> {
    const { sessionId } = options;
    const agent = this.agent();
    const state = this.sessionState(sessionId);
    if (state.turn || state.configuring) throw new Error("ACP session is busy");
    if (options.images?.length && !this.capabilities?.supportsImages) {
      throw new AcpProviderError("provider_error", "ACP provider did not advertise image prompts");
    }
    const controller = new AbortController();
    const completion = deferred<void>();
    const runningTools = new Set<string>();
    const configuredSilence = Number(process.env.MYHARNESS_ACP_QUIET_NOTICE_MS ?? 180_000);
    const silenceMs = Number.isSafeInteger(configuredSilence) && configuredSilence > 0 &&
      configuredSilence <= 2_147_483_647 ? configuredSilence : 180_000;
    const onSilence = options.onSilence;
    let watchdog: NodeJS.Timeout | undefined;
    let fired = false;
    const clearWatchdog = () => { if (watchdog) clearTimeout(watchdog); };
    const watchSilence = () => {
      clearWatchdog();
      if (!onSilence || fired || runningTools.size || controller.signal.aborted) return;
      watchdog = setTimeout(() => {
        if (controller.signal.aborted) return;
        fired = true;
        onSilence(silenceMs);
      }, silenceMs).unref();
    };
    const activity = () => {
      options.onActivity?.(runningTools.size > 0);
      watchSilence();
    };
    const turn: Turn = { options, activity, permissions: controller, settled: completion.promise, chunks: [],
      toolCalls: new Map(), toolCategories: new Map(), toolProgress: new Map(), runningTools };
    state.turn = turn;
    watchSilence();
    const prefix = state.firstTurnRole ? `<role_profile>\n${state.firstTurnRole}\n</role_profile>\n\n` : "";
    try {
      const result = await agent.request<PromptResponse, PromptRequest>(methodsSession.prompt, {
        sessionId, prompt: [textBlock(prefix + options.text), ...(options.images ?? [])
          .map(({ mimeType, data }) => ({ type: "image" as const, mimeType, data }))],
      });
      if (result.stopReason !== "cancelled") state.firstTurnRole = undefined;
      return { stopReason: result.stopReason, finalText: turn.chunks.join("") };
    } catch (error) {
      throw await this.failure(error);
    } finally {
      clearWatchdog();
      turn.permissions.abort();
      state.turn = undefined;
      completion.resolve();
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const turn = this.sessions.get(sessionId)?.turn;
    if (!turn) return;
    turn.permissions.abort();
    const cancelled = this.agent().notify(methodsSession.cancel, { sessionId }).then(() => turn.settled);
    await waitWithin(cancelled, cancelGraceMs, "ACP prompt did not settle after cancellation");
  }

  forceKillTree(): Promise<{ verifiedExited: boolean }> {
    this.retired = true;
    return this.closing ??= this.close().then((result) => {
      if (!result.verifiedExited) this.closing = undefined;
      return result;
    });
  }

  private async close(): Promise<{ verifiedExited: boolean }> {
    for (const state of this.sessions.values()) state.turn?.permissions.abort();
    const supervisor = this.supervisor;
    try {
      await supervisor?.terminate();
      if (supervisor?.child.pid !== undefined) {
        await waitWithin(supervisor.closed.catch(() => undefined), 3_000, "ACP process stdio did not close after termination");
      }
      return { verifiedExited: this.hasProcessTreeExited() };
    } catch {
      return { verifiedExited: false };
    } finally {
      this.connection?.close();
      this.sessions.clear();
    }
  }

  private async failure(error: unknown, stage?: SetupStage, sessionId?: string): Promise<AcpProviderError> {
    const failure = providerFailure(error, stage, sessionId);
    // The SDK can observe stdout EOF before Node drains stderr or emits close.
    if (this.supervisor && (this.connection?.signal.aborted || this.supervisor.child.exitCode !== null)) {
      await waitWithin(this.supervisor.closed, 100, "").catch(() => {});
    }
    return this.withStderr(failure);
  }

  diagnostic(message: string): string {
    const detail = this.stderr.toString("utf8").replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "").trim();
    return detail ? message + "\nACP stderr:\n" + detail : message;
  }

  private withStderr(failure: AcpProviderError): AcpProviderError {
    const message = this.diagnostic(failure.message);
    return message === failure.message ? failure : new AcpProviderError(failure.kind, message, failure.code, failure.recovery);
  }

  private agent() {
    if (!this.connection || this.retired || this.connection.signal.aborted) {
      throw this.withStderr(new AcpProviderError("provider_error", "ACP connection is unavailable"));
    }
    return this.connection.agent;
  }

  private sessionState(sessionId: string): SessionState {
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error(`ACP session ${sessionId} is not attached`);
    return state;
  }

  private refreshCapabilities(): void {
    if (!this.capabilities) return;
    const views = [...this.sessions.values()].flatMap((state) => configViews(state.options, state.modes));
    this.capabilities.supportsModes = views.some(({ key }) => key === "mode");
    this.capabilities.supportedConfigKeys = [...new Set(views.flatMap(({ key }) => key && key !== "mode" ? [key] : []))];
  }

  private update({ sessionId, update }: SessionNotification): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (update.sessionUpdate === "config_option_update") {
      state.options = update.configOptions;
      this.refreshCapabilities();
    }
    if (update.sessionUpdate === "current_mode_update" && state.modes) state.modes.currentModeId = update.currentModeId;

    const turn = state.turn;
    if (!turn || turn.permissions.signal.aborted) return;
    if (update.sessionUpdate === "notice") {
      const position = update._meta?.queuePosition;
      turn.options.onNotice?.(update.title.slice(0,180),
        typeof position === "number" && Number.isSafeInteger(position) && position >= 0 ? position : undefined);
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
      const channel = update.sessionUpdate === "agent_message_chunk" ? "text" : "thought";
      const delta = update.content.type === "text" ? update.content.text : "";
      if (delta) {
        if (channel === "text") {
          if (turn.chunks.length && turn.lastChannel !== "text") turn.chunks.push("\n\n");
          turn.chunks.push(delta);
        }
        turn.lastChannel = channel;
        if (delta.trim()) turn.activity();
      }
      turn.options.onEvent({ channel, delta });
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const { toolCallId, status, rawInput, title, kind, locations } = update;
      const previous = turn.toolCalls.get(toolCallId);
      const changes = fileChanges(update.content);
      const previousToolCategory = turn.toolCategories.get(toolCallId);
      const inferred = toolCategory({ kind: kind ?? previous?.kind, title: title ?? previous?.title,
        name: update.name ?? previous?.name, fileChanges: changes?.length ? changes : previous?.fileChanges });
      const category = inferred === "other" ? previousToolCategory ?? inferred : inferred;
      turn.toolCategories.set(toolCallId, category);
      if (!previousToolCategory) turn.lastChannel = "tool";
      const toolUpdate: AgentToolActivity = { id: toolCallId, updatedAt: Date.now(), category,
        ...(title && { title: title.slice(0, 1000) }), ...(kind && { kind }), ...(status && { status }),
        ...(locations && { locations: locations.slice(0, 8).map(({ path }) => path.slice(0, 1000)) }),
      };
      if (status === "completed" || status === "failed") {
        turn.toolCalls.delete(toolCallId);
      } else {
        turn.toolCalls.set(toolCallId, {
          toolCallId,
          name: update.name ?? previous?.name,
          title: title ?? previous?.title,
          kind: kind ?? previous?.kind,
          locations: locations ?? previous?.locations,
          rawInput: rawInput === undefined ? previous?.rawInput : rawInput,
          mcp: rawInput === undefined
            ? claudeMcpIdentity(update._meta, update.name ?? previous?.name) ?? previous?.mcp
            : update._meta?.is_mcp_tool_call === true ? mcpIdentity(rawInput)
            : claudeMcpIdentity(update._meta, update.name ?? previous?.name),
          fileChanges: changes?.length ? changes : previous?.fileChanges,
        });
      }
      const previousProgress = turn.toolProgress.get(toolCallId);
      const previousStatus = previousProgress?.status;
      if (toolCallId.trim() && (previousProgress || update.sessionUpdate === "tool_call")
        && previousStatus !== "completed" && previousStatus !== "failed") {
        const nextStatus = previousStatus === "in_progress" && status === "pending"
          ? previousStatus : status ?? previousStatus ?? "pending";
        const progress = previousProgress?.status === nextStatus ? previousProgress : { status: nextStatus };
        turn.toolProgress.set(toolCallId, progress);
        if (nextStatus === "in_progress") turn.runningTools.add(toolCallId);
        else turn.runningTools.delete(toolCallId);
        // ACP tool updates replace the previous output snapshot.
        const newOutput = nextStatus === "pending" && recordToolOutput(progress, update);
        if (nextStatus !== previousStatus || newOutput) {
          turn.activity();
        }
      }
      turn.options.onEvent({ channel: "tool", delta: toolUpdate.title ?? "", toolUpdate, previousToolCategory });
    }
  }

  private async permission(request: RequestPermissionRequest, requestSignal: AbortSignal): Promise<RequestPermissionResponse> {
    const turn = this.sessions.get(request.sessionId)?.turn;
    if (!turn) return { outcome: { outcome: "cancelled" } };
    const signal = AbortSignal.any([requestSignal, turn.permissions.signal]);
    if (signal.aborted) return { outcome: { outcome: "cancelled" } };

    const { promise: aborted, resolve } = deferred<undefined>();
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const approval = enrichPermission(request, turn.toolCalls.get(request.toolCall.toolCallId));
      const decision = await Promise.race([
        Promise.resolve().then(() => turn.options.onPermissionRequest(approval)),
        aborted,
      ]).catch(() => "deny");
      if (!signal.aborted && decision) {
        const option = request.options.find(({ kind }) => kind === (decision === "allow" ? "allow_once" : "reject_once"));
        if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
