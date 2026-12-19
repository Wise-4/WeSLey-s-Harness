import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  PROTOCOL_VERSION, client, methods, ndJsonStream, type ClientConnection, type InitializeResponse, type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import type { ExternalSessionRole, ExternalSessionSource } from "@myharness/shared";
import { ProcessSupervisor } from "../process/process-supervisor.js";

const require = createRequire(import.meta.url);
const defaults = {
  setupTimeoutMs: 15_000,
  readTimeoutMs: 25_000,
  maxMessages: 10_000,
  maxMessageChars: 16_000,
  maxTotalBytes: 8 * 1024 * 1024,
};

export interface ExternalSessionReadMessage {
  role: ExternalSessionRole;
  text: string;
  truncated: boolean;
}

export interface ExternalSessionReadResult {
  messages: ExternalSessionReadMessage[];
  partial: boolean;
  partialReason?: string;
}

export interface ExternalSessionReader {
  readonly source: ExternalSessionSource;
  read(sessionId: string, signal: AbortSignal): Promise<ExternalSessionReadResult>;
}

interface Adapter {
  command: string;
  args: string[];
}

interface ReaderOptions extends Adapter {
  setupTimeoutMs: number;
  readTimeoutMs: number;
  maxMessages: number;
  maxMessageChars: number;
  maxTotalBytes: number;
}

function clipText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function codexAdapter(): Adapter {
  const manifestPath = require.resolve("@agentclientprotocol/codex-acp/package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { bin?: Record<string, string> };
  const entry = manifest.bin?.["codex-acp"];
  if (!entry) throw new Error("codex-acp package is missing its binary entry");
  return { command: process.execPath, args: [join(dirname(manifestPath), entry)] };
}

function textUpdate(notice: SessionNotification, sessionId: string): { role: ExternalSessionRole; text: string; messageId?: string } | undefined {
  if (notice.sessionId !== sessionId) return undefined;
  const { update } = notice;
  if (update.sessionUpdate !== "user_message_chunk" && update.sessionUpdate !== "agent_message_chunk") return undefined;
  if (update.content.type !== "text") return undefined;
  return {
    role: update.sessionUpdate === "user_message_chunk" ? "user" : "assistant",
    text: update.content.text,
    ...(update.messageId && { messageId: update.messageId }),
  };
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

async function readAcpSession(options: ReaderOptions, sessionId: string, signal: AbortSignal): Promise<ExternalSessionReadResult> {
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), "straw-external-session-"));
  let supervisor: ProcessSupervisor | undefined;
  let connection: ClientConnection | undefined;
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();

  const messages: ExternalSessionReadMessage[] = [];
  const byId = new Map<string, ExternalSessionReadMessage>();
  let totalBytes = 0;
  let partial = false;
  let partialReason: string | undefined;
  let limitReason: string | undefined;
  const markPartial = (reason: string) => {
    if (partial) return;
    partial = true;
    partialReason = reason;
  };
  const append = (role: ExternalSessionRole, text: string, messageId?: string) => {
    if (!text || limitReason) return;
    const key = messageId ? `${role}:${messageId}` : undefined;
    let entry = key ? byId.get(key) : undefined;
    if (!entry) {
      if (!text.trim()) return;
      if (messages.length >= options.maxMessages) {
        limitReason = "公开消息数超过读取上限";
        controller.abort();
        return;
      }
      entry = { role, text: "", truncated: false };
      if (key) byId.set(key, entry);
      messages.push(entry);
    }
    const remaining = options.maxMessageChars - entry.text.length;
    if (remaining <= 0) {
      entry.truncated = true;
      markPartial("单条公开文本超过读取上限");
      return;
    }
    const slice = clipText(text, remaining);
    entry.text += slice;
    if (slice.length < text.length) {
      entry.truncated = true;
      markPartial("单条公开文本超过读取上限");
    }
    totalBytes += Buffer.byteLength(slice);
    if (totalBytes > options.maxTotalBytes) {
      limitReason = "公开文本总量超过读取上限";
      controller.abort();
    }
  };

  try {
    supervisor = new ProcessSupervisor(options.command, options.args, { cwd, env: process.env, watchParent: true });
    const { child } = supervisor;
    child.stderr.resume();
    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    connection = client()
      .onRequest(methods.client.session.requestPermission, () => ({ outcome: { outcome: "cancelled" } }))
      .onNotification(methods.client.session.update, ({ params }) => {
        const update = textUpdate(params, sessionId);
        if (update) append(update.role, update.text, update.messageId);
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
        if (setupSignal.aborted && !controller.signal.aborted) throw new Error("external session setup timed out");
        throw error;
      }
      if (handshake.protocolVersion !== PROTOCOL_VERSION) throw new Error("ACP protocol version mismatch");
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
      if (limitReason) throw new Error("external session read limit: " + limitReason);
      if (requestError) {
        if (readTimeout.aborted) throw new Error("external session read timed out");
        throw requestError;
      }
      return {
        messages: messages.map(({ role, text, truncated }) => ({ role, text, truncated })),
        partial,
        ...(partialReason && { partialReason }),
      };
    })();
    return await Promise.race([
      work,
      supervisor.closed.then(({ code, signal: exitSignal }) => {
        throw new Error(`Codex ACP 意外退出（${code ?? exitSignal ?? "unknown"}）`);
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", cancel);
    await closeProcess(supervisor, connection, cwd);
  }
}

export function createExternalSessionReaderForTest(options: Adapter & Partial<typeof defaults>): ExternalSessionReader {
  const settings: ReaderOptions = { ...defaults, ...options };
  return { source: "codex", read: (sessionId, signal) => readAcpSession(settings, sessionId, signal) };
}

export const codexExternalSessionReader: ExternalSessionReader = {
  source: "codex",
  read: (sessionId, signal) => readAcpSession({ ...defaults, ...codexAdapter() }, sessionId, signal),
};
