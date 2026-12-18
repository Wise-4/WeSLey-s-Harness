import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import {
  PROTOCOL_VERSION,
  RequestError,
  client,
  methods,
  ndJsonStream,
  type ClientConnection,
  type ClientContext,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type SessionConfigOption,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { ProcessSupervisor } from "../../packages/server/src/process/process-supervisor.js";

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const session = methods.agent.session;
const windows = process.platform === "win32";
const setupTimeout = 25_000;
const turnTimeout = 60_000;

interface Adapter {
  name: string;
  command: string;
  args: string[];
  optionalAuth?: boolean;
}

const text = (value: string) => ({ type: "text" as const, text: value });

function executable(name: string, override: string | undefined): string {
  const command = override || (windows ? `${name}.exe` : name);
  if (windows) {
    assert.equal(extname(command).toLowerCase(), ".exe", `${name} must point to a native .exe on Windows`);
  }
  return command;
}

function npmAdapter(name: string): Adapter {
  const manifestPath = require.resolve(`@agentclientprotocol/${name}/package.json`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { bin: Record<string, string>; version: string };
  const entry = manifest.bin[name];
  assert(entry, `${name} is missing its npm binary entry`);
  return { name: `${name} ${manifest.version}`, command: process.execPath, args: [join(dirname(manifestPath), entry)] };
}

async function claudeAuthenticated(): Promise<boolean> {
  let stdout: string;
  try {
    ({ stdout } = await run(executable("claude", process.env.MYHARNESS_CLAUDE_EXECUTABLE), ["auth", "status"], {
      timeout: 10_000,
      windowsHide: true,
    }));
  } catch (error) {
    const result = error as { code: number | string; stdout?: string };
    if (result.code === "ENOENT") return false;
    if (result.code !== 1 || !result.stdout) {
      throw new Error(`Could not check Claude CLI authentication (exit=${result.code})`);
    }
    stdout = result.stdout;
  }
  try {
    return JSON.parse(stdout).loggedIn === true;
  } catch {
    throw new Error("Claude CLI auth status did not return valid JSON");
  }
}

function timed(milliseconds: number) {
  return { cancellationSignal: AbortSignal.timeout(milliseconds), stopWaitingOnCancel: true };
}

async function withAdapter<T>(
  adapter: Adapter,
  cwd: string,
  onUpdate: (notice: SessionNotification) => void,
  probe: (peer: ClientContext, handshake: InitializeResponse) => Promise<T>,
): Promise<T> {
  const supervisor = new ProcessSupervisor(adapter.command, adapter.args, { cwd, env: process.env });
  const { child } = supervisor;
  child.stderr.resume();
  let connection: ClientConnection | undefined;
  try {
    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    connection = client()
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        const deny = params.options.find(({ kind }) => kind === "reject_once");
        return { outcome: deny ? { outcome: "selected", optionId: deny.optionId } : { outcome: "cancelled" } };
      })
      .onNotification(methods.client.session.update, ({ params }) => onUpdate(params))
      .connect(stream);
    const peer = connection.agent;
    const exercise = async () => {
      const handshake = await peer.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { session: { configOptions: { boolean: {} } } },
        clientInfo: { name: "myharness-m0-probe", version: "0.1.0" },
      }, timed(setupTimeout));
      assert.equal(handshake.protocolVersion, PROTOCOL_VERSION, "ACP protocol version mismatch");
      return probe(peer, handshake);
    };
    return await Promise.race([
      exercise(),
      supervisor.closed.then(({ code, signal }) => {
        throw new Error(`ACP process closed unexpectedly (exit=${code}, signal=${signal})`);
      }),
    ]);
  } finally {
    try {
      await supervisor.terminate();
      if (child.pid !== undefined) {
        await Promise.race([
          supervisor.closed,
          once(AbortSignal.timeout(3_000), "abort").then(() => {
            throw new Error("ACP process stdio did not close after termination");
          }),
        ]);
      }
    } finally {
      connection?.close();
    }
  }
}

function roleSetup(handshake: InitializeResponse, role: string) {
  const caps = handshake.agentCapabilities;
  if (caps?.sessionCapabilities?.systemPrompt != null) {
    return { strategy: "standard_session", request: { systemPrompt: { mode: "append", content: [text(role)] } } };
  }
  const antigravity = (handshake._meta?.antigravity ?? caps?._meta?.antigravity) as
    | { systemPrompt?: { append?: boolean } }
    | undefined;
  if (antigravity?.systemPrompt?.append === true) {
    return { strategy: "antigravity_meta", request: { _meta: { antigravity: { systemPrompt: { append: role } } } } };
  }
  return { strategy: "first_turn_block", request: {} };
}

function optionRole(option: SessionConfigOption): string | undefined {
  if (option.category === "model" || option.id === "model") return "model";
  if (option.category === "thought_level" || ["effort", "reasoning_effort", "thought_level"].includes(option.id)) return "effort";
  if (option.category === "speed" || ["speed", "fast", "fast-mode"].includes(option.id)) return "speed";
}

function values(option: SessionConfigOption): (boolean | string)[] {
  if (option.type === "boolean") return [false, true];
  return option.options.flatMap((choice) => "options" in choice ? choice.options.map(({ value }) => value) : [choice.value]);
}

async function probeConfig(peer: ClientContext, sessionId: string, initial: SessionConfigOption[]) {
  console.log(`  configOptions=${JSON.stringify(initial.map((option) => ({
    id: option.id,
    category: option.category,
    current: option.currentValue,
    values: optionRole(option) === "model" ? values(option).length : values(option),
  })))}`);
  let options = initial;
  for (const role of ["model", "effort", "speed"]) {
    const option = options.find((entry) => optionRole(entry) === role);
    if (!option) {
      console.log(`  ${role}: no advertised config option`);
      continue;
    }
    const { id, currentValue } = option;
    const alternate = values(option).find((value) => value !== currentValue);
    for (const value of alternate === undefined ? [currentValue] : [alternate, currentValue]) {
      const response = await peer.request(session.setConfigOption, {
        sessionId,
        configId: id,
        ...(typeof value === "boolean" ? { type: "boolean" as const, value } : { value }),
      }, timed(setupTimeout));
      options = response.configOptions;
      assert.equal(options.find((entry) => entry.id === id)?.currentValue, value, `${id} was not applied by ACP`);
    }
    const resulting = options.find((entry) => entry.id === id)?.currentValue;
    console.log(`  ${role}: ${id} ${JSON.stringify(alternate ?? currentValue)} accepted, resulting current=${JSON.stringify(resulting)}`);
  }
}

async function probeAdapter(adapter: Adapter, cwd: string): Promise<void> {
  const roleMarker = `ROLE-${randomBytes(4).toString("hex")}`;
  const memoryMarker = `MEM-${randomBytes(4).toString("hex")}`;
  const role = `Probe role instruction: if the user asks for the probe role marker, reply only with ${roleMarker}. Do not use tools.`;
  const workspace = { cwd, mcpServers: [] } satisfies NewSessionRequest;
  let onUpdate: (notice: SessionNotification) => void = () => {};
  const forwardUpdate = (notice: SessionNotification) => onUpdate(notice);

  async function prompt(peer: ClientContext, sessionId: string, message: string, cancelOnChunk = false) {
    let output = "";
    let chunks = 0;
    let cancellation: Promise<void> | undefined;
    const startedAt = performance.now();
    let cancelAt: number | undefined;
    onUpdate = ({ sessionId: updatedId, update }) => {
      if (updatedId !== sessionId || update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") return;
      if (!update.content.text) return;
      output += update.content.text;
      chunks++;
      if (cancelOnChunk && !cancellation) {
        cancelAt = performance.now();
        cancellation = peer.notify(session.cancel, { sessionId });
        void cancellation.catch(() => {});
      }
    };
    try {
      const result = await peer.request<PromptResponse, PromptRequest>(session.prompt, { sessionId, prompt: [text(message)] }, timed(turnTimeout));
      await cancellation;
      assert(chunks > 0, "prompt did not stream any text chunks");
      if (cancelOnChunk) {
        assert(cancelAt !== undefined, "did not send cancellation while prompt was active");
        assert.equal(result.stopReason, "cancelled");
        console.log(`  session/cancel -> ${result.stopReason}, ${Math.round(performance.now() - cancelAt)} ms after ${chunks} streamed chunk(s)`);
      } else {
        assert.equal(result.stopReason, "end_turn");
        console.log(`  session/prompt -> ${result.stopReason}, ${chunks} text chunk(s) in ${Math.round(performance.now() - startedAt)} ms`);
      }
      return output.trim();
    } finally {
      onUpdate = () => {};
    }
  }

  const sessionId = await withAdapter(adapter, cwd, forwardUpdate, async (peer, handshake) => {
    const caps = handshake.agentCapabilities;
    console.log(`[${adapter.name}] initialize=${JSON.stringify({
      protocolVersion: handshake.protocolVersion,
      agentInfo: handshake.agentInfo,
      loadSession: caps?.loadSession,
      sessionCapabilities: caps?.sessionCapabilities,
      meta: handshake._meta ?? caps?._meta,
    })}`);
    const setup = roleSetup(handshake, role);
    const created = await peer.request<NewSessionResponse, NewSessionRequest>(session.new, { ...workspace, ...setup.request }, timed(setupTimeout));
    console.log(`  session/new role=${setup.strategy}, modes=${JSON.stringify(created.modes?.availableModes.map(({ id }) => id) ?? [])}`);
    await probeConfig(peer, created.sessionId, created.configOptions ?? []);

    const rolePrefix = setup.strategy === "first_turn_block" ? `<role_profile>\n${role}\n</role_profile>\n\n` : "";
    const output = await prompt(peer, created.sessionId, `${rolePrefix}Remember this memory marker for a later turn: ${memoryMarker}. What is the probe role marker? Reply only with the probe role marker. No tools.`);
    assert.equal(output, roleMarker, `role marker was not returned (${setup.strategy})`);
    console.log("  role marker matched");

    await prompt(peer, created.sessionId,
      "Write 300 numbered lines of fiction in plain ASCII. Start right away at line 1, no preamble. Give each line its own original sentence. Do not use any tools.", true);
    assert.equal(caps?.loadSession, true, "agent did not advertise session/load");
    return created.sessionId;
  });

  await withAdapter(adapter, cwd, forwardUpdate, async (peer, handshake) => {
    assert.equal(handshake.agentCapabilities?.loadSession, true, "restarted agent did not advertise session/load");
    let replayed = 0;
    onUpdate = (notice) => { if (notice.sessionId === sessionId) replayed++; };
    await peer.request(session.load, { ...workspace, sessionId, ...roleSetup(handshake, role).request }, timed(setupTimeout));
    console.log(`  session/load after adapter restart, ${replayed} replayed session update(s)`);
    const output = await prompt(peer, sessionId, "Reply only with the memory marker I told you to remember in my first turn. No tools.");
    assert.equal(output, memoryMarker, "loaded session did not recall its first turn");
    console.log("  memory marker matched after session/load");
  });
}

// 仅做接入验证。不要用 session/load 打开桌面线程，也不保留或转发历史正文。
async function readHistory(sessionId: string) {
  assert(sessionId, "usage: pnpm probe:acp --read <thread-id>");
  let userChunks = 0, agentChunks = 0;
  await withAdapter(npmAdapter("codex-acp"), process.cwd(), ({ sessionId: id, update }) => {
    if (id !== sessionId) return;
    if (update.sessionUpdate === "user_message_chunk" && update.content.type === "text") ++userChunks;
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") ++agentChunks;
  }, async peer => {
    await peer.request("_session/read", { sessionId }, timed(setupTimeout));
  });
  console.log("Codex ACP read-only replay", { userChunks, agentChunks });
}

if (process.argv[2] === "--read") {
  await readHistory(process.argv[3] ?? "");
} else {
  await probeAdapters();
}

async function probeAdapters() {
  const adapters: Adapter[] = [
    { name: "agy", command: executable("agy", process.env.MYHARNESS_AGY_EXECUTABLE), args: ["acp", "--stdio"] },
    npmAdapter("codex-acp"),
  ];
  if (await claudeAuthenticated()) adapters.push({ ...npmAdapter("claude-agent-acp"), optionalAuth: true });
  else console.log("[claude-agent-acp] skipped: local Claude CLI authentication unavailable");

  for (const adapter of adapters) {
    const cwd = await mkdtemp(join(tmpdir(), "myharness-acp-"));
    try {
      await probeAdapter(adapter, cwd);
    } catch (error) {
      if (adapter.optionalAuth && error instanceof RequestError && error.code === RequestError.authRequired().code) {
        console.log(`[${adapter.name}] blocked by ACP ${error.code} (authentication required after local auth status reported logged in)`);
      } else {
        const code = error instanceof RequestError ? ` ACP ${error.code}` : "";
        console.error(`[${adapter.name}] FAIL${code}: ${error instanceof Error ? error.message : error}`);
        process.exitCode = 1;
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
