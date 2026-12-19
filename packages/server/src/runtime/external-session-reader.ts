import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  PROTOCOL_VERSION, RequestError, client, methods, ndJsonStream, type ClientConnection, type InitializeResponse,
} from "@agentclientprotocol/sdk/unstable";
import type { ExternalSessionRole, ExternalSessionSource } from "@myharness/shared";
import { acpEnvironment } from "../acp/launch-args.js";
import { ProcessSupervisor } from "../process/process-supervisor.js";

const require = createRequire(import.meta.url);
const defaults = {
  setupTimeoutMs: 15_000,
  readTimeoutMs: 25_000,
  maxMessageChars: 16_000,
};
const externalExcerptLimit = 12;
const sessionEnvKeys = new Set([
  "PATH", "Path", "PATHEXT", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "TEMP", "TMP", "TMPDIR", "SystemRoot", "WINDIR", "ComSpec",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "CODEX_HOME", "CODEX_PATH", "OPENAI_API_KEY", "CODEX_API_KEY",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
]);

export interface ExternalSessionReadMessage {
  role: ExternalSessionRole;
  text: string;
  truncated: boolean;
}

export interface ExternalSessionReadResult {
  messages: ExternalSessionReadMessage[];
  publicCount: number;
  digest: string;
  prefixDigest?: string;
  partial: boolean;
  partialReason?: string;
}

export interface ExternalSessionReader {
  readonly source: ExternalSessionSource;
  read(sessionId: string, signal: AbortSignal, prefixCount?: number): Promise<ExternalSessionReadResult>;
}

export class ExternalSessionReadError extends Error {
  constructor(readonly kind: "timeout" | "adapter", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ExternalSessionReadError";
  }
}

interface Adapter {
  command: string;
  args: string[];
}

interface ReaderOptions extends Adapter {
  setupTimeoutMs: number;
  readTimeoutMs: number;
  maxMessageChars: number;
}

export function clipText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function codexAdapter(): Adapter {
  try {
    const manifestPath = require.resolve("@agentclientprotocol/codex-acp/package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { bin?: Record<string, string> };
    const entry = manifest.bin?.["codex-acp"];
    if (!entry) throw new Error("codex-acp package is missing its binary entry");
    return { command: process.execPath, args: [join(dirname(manifestPath), entry)] };
  } catch (error) {
    throw new ExternalSessionReadError("adapter", "Codex 只读适配器不可用", { cause: error });
  }
}

function sessionEnvironment(command: string, args: string[]): NodeJS.ProcessEnv {
  const env = acpEnvironment(command, args);
  return Object.fromEntries(Object.entries(env).filter(([key]) => sessionEnvKeys.has(key)));
}

async function closeProcess(
  supervisor: ProcessSupervisor | undefined, connection: ClientConnection | undefined, cwd: string,
): Promise<void> {
  try {
    if (supervisor) {
      await supervisor.terminate();
      if (supervisor.child.pid !== undefined) {
        await Promise.race([
          supervisor.closed.then(() => undefined, () => undefined),
          once(AbortSignal.timeout(3_000), "abort").then(() => { throw new Error("ACP process did not close"); }),
        ]);
      }
    }
  } finally {
    connection?.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

async function readAcpSession(
  options: ReaderOptions, sessionId: string, signal: AbortSignal, prefixCount?: number,
): Promise<ExternalSessionReadResult> {
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), "straw-external-session-"));
  let supervisor: ProcessSupervisor | undefined;
  let connection: ClientConnection | undefined;
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();

  type PendingMessage = ExternalSessionReadMessage & { messageId?: string };
  const messages: ExternalSessionReadMessage[] = [];
  const partialReasons = new Set<string>();
  const hash = createHash("sha256");
  const expectedPrefix = prefixCount !== undefined && Number.isSafeInteger(prefixCount) && prefixCount >= 0 ? prefixCount : undefined;
  let current: PendingMessage | undefined;
  let publicCount = 0;
  let prefixDigest = expectedPrefix === 0 ? hash.copy().digest("hex") : undefined;
  const markPartial = (reason: string) => { partialReasons.add(reason); };
  const finishCurrent = () => {
    const message = current;
    current = undefined;
    if (!message || !message.text.trim()) return;
    publicCount += 1;
    hash.update(message.role).update("\0").update(String(Buffer.byteLength(message.text))).update(":").update(message.text).update("\0");
    if (expectedPrefix !== undefined && publicCount === expectedPrefix) prefixDigest = hash.copy().digest("hex");
    messages.push({ role: message.role, text: message.text, truncated: message.truncated });
    if (messages.length > externalExcerptLimit) messages.shift();
    if (publicCount > externalExcerptLimit) markPartial(`公开消息超过 ${externalExcerptLimit} 条，仅保留最近 ${externalExcerptLimit} 条`);
  };
  const appendCurrent = (text: string) => {
    if (!current || !text) return;
    const remaining = options.maxMessageChars - current.text.length;
    if (remaining <= 0) {
      current.truncated = true;
      markPartial("单条公开文本超过读取上限");
      return;
    }
    const slice = clipText(text, remaining);
    current.text += slice;
    if (slice.length < text.length) {
      current.truncated = true;
      markPartial("单条公开文本超过读取上限");
    }
  };
  const boundary = () => {
    if (current?.messageId === undefined) finishCurrent();
  };
  const append = (role: ExternalSessionRole, text: string, messageId?: string) => {
    if (!text) return;
    if (messageId !== undefined) {
      if (!current || current.messageId !== messageId || current.role !== role) {
        finishCurrent();
        current = { role, messageId, text: "", truncated: false };
      }
    } else if (!current || current.messageId !== undefined || current.role !== role) {
      finishCurrent();
      current = { role, text: "", truncated: false };
    }
    appendCurrent(text);
  };

  try {
    try {
      supervisor = new ProcessSupervisor(options.command, options.args, {
        cwd, env: sessionEnvironment(options.command, options.args), watchParent: true,
      });
    } catch (error) {
      throw new ExternalSessionReadError("adapter", "Codex 只读适配器无法启动", { cause: error });
    }
    const { child } = supervisor;
    child.stderr.resume();
    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    connection = client()
      .onRequest(methods.client.session.requestPermission, () => ({ outcome: { outcome: "cancelled" } }))
      .onNotification(methods.client.session.update, ({ params }) => {
        const update = params.update;
        if (params.sessionId !== sessionId) return;
        if (update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") {
          if (update.content.type === "text") {
            append(update.sessionUpdate === "user_message_chunk" ? "user" : "assistant",
              update.content.text, update.messageId || undefined);
          } else {
            boundary();
          }
          return;
        }
        boundary();
      })
      .connect(stream);
    const peer = connection.agent;
    const work = (async (): Promise<ExternalSessionReadResult> => {
      const setupSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(options.setupTimeoutMs)]);
      let handshake: InitializeResponse;
      try {
        handshake = await peer.request<InitializeResponse>(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { session: { configOptions: { boolean: {} } } },
          clientInfo: { name: "straw-external-session", version: "0.1.0" },
        }, { cancellationSignal: setupSignal, stopWaitingOnCancel: true });
      } catch (error) {
        if (setupSignal.aborted && !controller.signal.aborted) {
          throw new ExternalSessionReadError("timeout", "external session setup timed out", { cause: error });
        }
        // The SDK may report EOF before the supervisor reports a failed spawn.
        if (controller.signal.aborted) throw error;
        throw new ExternalSessionReadError("adapter", "ACP initialization failed", { cause: error });
      }
      if (handshake.protocolVersion !== PROTOCOL_VERSION) {
        throw new ExternalSessionReadError("adapter", "ACP protocol version mismatch");
      }
      const readTimeout = AbortSignal.timeout(options.readTimeoutMs);
      let requestError: unknown;
      try {
        await peer.request("_session/read", { sessionId }, {
          cancellationSignal: AbortSignal.any([controller.signal, readTimeout]),
          stopWaitingOnCancel: true,
        });
      } catch (error) {
        requestError = error;
      }
      if (requestError) {
        if (readTimeout.aborted) {
          throw new ExternalSessionReadError("timeout", "external session read timed out", { cause: requestError });
        }
        if (requestError instanceof RequestError && requestError.code === -32601) {
          throw new ExternalSessionReadError("adapter", "Codex 只读适配器不支持会话读取", { cause: requestError });
        }
        throw requestError;
      }
      finishCurrent();
      return {
        messages,
        publicCount,
        digest: hash.digest("hex"),
        ...(prefixDigest !== undefined && { prefixDigest }),
        partial: partialReasons.size > 0,
        ...(partialReasons.size > 0 && { partialReason: [...partialReasons].join("；") }),
      };
    })();
    return await Promise.race([
      work,
      supervisor.exited.then(({ code, signal: exitSignal }) => {
        throw new ExternalSessionReadError("adapter", `Codex ACP 意外退出（${code ?? exitSignal ?? "unknown"}）`);
      }, (error) => {
        throw new ExternalSessionReadError("adapter", "Codex ACP 启动失败", { cause: error });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", cancel);
    await closeProcess(supervisor, connection, cwd);
  }
}

export function createExternalSessionReaderForTest(options: Adapter & Partial<typeof defaults>): ExternalSessionReader {
  const settings: ReaderOptions = { ...defaults, ...options };
  return { source: "codex", read: (sessionId, signal, prefixCount) => readAcpSession(settings, sessionId, signal, prefixCount) };
}

export const codexExternalSessionReader: ExternalSessionReader = {
  source: "codex",
  async read(sessionId, signal, prefixCount) {
    return readAcpSession({ ...defaults, ...codexAdapter() }, sessionId, signal, prefixCount);
  },
};
