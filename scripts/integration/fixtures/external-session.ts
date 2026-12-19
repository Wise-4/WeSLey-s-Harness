import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createExternalSessionReaderForTest, ExternalSessionReadError } from "../../../packages/server/src/runtime/external-session-reader.js";

const git = promisify(execFile);
const require = createRequire(import.meta.url);

export type FixtureMessage = { role: "user" | "assistant"; text: string; messageId?: string };
type FixtureChunk =
  | { kind: "text"; role: "user" | "assistant"; text: string; messageId?: string }
  | { kind: "thought"; text: string; messageId?: string }
  | { kind: "tool"; id?: string };
type FixtureState = {
  messages?: FixtureMessage[];
  chunks?: FixtureChunk[];
  longCount?: number;
  longChars?: number;
  longPrefix?: string;
  longRewriteIndex?: number;
  longRewriteText?: string;
  mode?: "ok" | "fail" | "delay";
  startedFile?: string;
  releaseFile?: string;
  pidFile?: string;
  cwdFile?: string;
  envFile?: string;
  error?: string;
};
type FixtureStates = Record<string, FixtureState>;
type HttpResult<T> = { status: number; body: T; text: string };

export async function gitRepo(path: string): Promise<void> {
  await mkdir(path);
  await git("git", ["init", "--initial-branch=main", "--template="], { cwd: path, windowsHide: true });
  await writeFile(join(path, "README.md"), "external session fixture\n");
  await git("git", ["add", "README.md"], { cwd: path, windowsHide: true });
  await git("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-m", "Initial"], { cwd: path, windowsHide: true });
}

function fixtureSource(sdkUrl: string): string {
  return `
import { existsSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { agent, methods, ndJsonStream } from ${JSON.stringify(sdkUrl)};

const stateFile = process.argv[2];
const callsFile = process.argv[3];
async function readStates() {
  try { return JSON.parse(await readFile(stateFile, "utf8")); } catch { return {}; }
}
async function record(method, sessionId) {
  await appendFile(callsFile, JSON.stringify({ method, ...(sessionId && { sessionId }) }) + "\\n");
}

const connection = agent()
  .onRequest(methods.agent.initialize, async ({ params }) => {
    await record("initialize");
    return { protocolVersion: params.protocolVersion };
  })
  .onRequest(methods.agent.session.new, async () => { await record("session/new"); throw new Error("forbidden session/new"); })
  .onRequest(methods.agent.session.load, async () => { await record("session/load"); throw new Error("forbidden session/load"); })
  .onRequest(methods.agent.session.resume, async () => { await record("session/resume"); throw new Error("forbidden session/resume"); })
  .onRequest(methods.agent.session.prompt, async () => { await record("session/prompt"); throw new Error("forbidden session/prompt"); })
  .onRequest("_session/read", (params) => params, async ({ params, client }) => {
    const sessionId = params?.sessionId;
    await record("_session/read", sessionId);
    const state = (await readStates())[sessionId] ?? {};
    if (state.startedFile) await writeFile(state.startedFile, "started");
    if (state.pidFile) await writeFile(state.pidFile, String(process.pid));
    if (state.cwdFile) await writeFile(state.cwdFile, process.cwd());
    if (state.envFile) await writeFile(state.envFile, JSON.stringify({
      PATH: process.env.PATH,
      CODEX_PATH: process.env.CODEX_PATH,
      MYHARNESS_CODEX_EXECUTABLE: process.env.MYHARNESS_CODEX_EXECUTABLE,
      STRAW_EXTERNAL_SESSION_TEST_SECRET: process.env.STRAW_EXTERNAL_SESSION_TEST_SECRET,
    }));
    if (state.mode === "delay" && state.releaseFile) {
      while (!existsSync(state.releaseFile)) await delay(20);
    }
    if (state.mode === "fail") throw new Error(state.error ?? "fixture read failed");
    const notify = (target, update) => client.notify(methods.client.session.update, { sessionId: target, update });
    await notify("other-thread", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OTHER THREAD" } });
    await notify(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "PRIVATE THOUGHT" } });
    await notify(sessionId, { sessionUpdate: "tool_call", toolCallId: "tool-1", status: "pending", name: "Read", title: "Read", kind: "read" });
    await notify(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
    const notifyText = (role, text, messageId) => notify(sessionId, {
      sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk",
      content: { type: "text", text },
      ...(messageId !== undefined && { messageId }),
    });
    for (const chunk of state.chunks ?? []) {
      if (chunk.kind === "text") {
        await notifyText(chunk.role, chunk.text, chunk.messageId);
      } else if (chunk.kind === "thought") {
        await notify(sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: chunk.text },
          ...(chunk.messageId !== undefined && { messageId: chunk.messageId }),
        });
      } else {
        const id = chunk.id ?? "chunk-tool";
        await notify(sessionId, { sessionUpdate: "tool_call", toolCallId: id, status: "pending", name: "Read", title: "Read", kind: "read" });
        await notify(sessionId, { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
      }
    }
    for (const [index, message] of (state.messages ?? []).entries()) {
      await notifyText(message.role, message.text, message.messageId ?? "msg-" + index);
    }
    for (let index = 0; index < (state.longCount ?? 0); index++) {
      const text = index === state.longRewriteIndex
        ? state.longRewriteText ?? "REWRITTEN"
        : (state.longPrefix ?? "L") + index + ":" + "x".repeat(state.longChars ?? 0);
      await notify(sessionId, {
        sessionUpdate: index % 2 === 0 ? "user_message_chunk" : "agent_message_chunk",
        messageId: "long-" + index,
        content: { type: "text", text },
      });
    }
    return {};
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
await connection.closed;
`;
}

export async function setStates(stateFile: string, states: FixtureStates): Promise<void> {
  const temporary = stateFile + ".tmp";
  await writeFile(temporary, JSON.stringify(states));
  await rename(temporary, stateFile);
}

export async function waitForFile(path: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await access(path);
      return;
    } catch {
      await delay(20);
    }
  }
  assert.fail("Timed out waiting for " + path);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForExit(pid: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return;
    await delay(20);
  }
  assert.fail("Fixture process is still alive: " + pid);
}

export async function request<T>(baseUrl: string, path: string, method = "GET", body?: unknown): Promise<HttpResult<T>> {
  const response = await fetch(baseUrl + "/api" + path, {
    method,
    signal: AbortSignal.timeout(30_000),
    ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T, text };
}

export async function expectOk<T>(baseUrl: string, path: string, method = "GET", body?: unknown): Promise<T> {
  const result = await request<T>(baseUrl, path, method, body);
  assert.equal(result.status, 200, method + " " + path + ": " + result.text);
  return result.body;
}

export async function fixtureCalls(callsFile: string): Promise<Array<{ method: string; sessionId?: string }>> {
  const text = await readFile(callsFile, "utf8");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; sessionId?: string });
}

export async function startExternalFixture(root: string, stateFile: string, callsFile: string) {
  const fixtureDir = join(root, "adapter", "@agentclientprotocol", "codex-acp", "dist");
  const fixtureScript = join(fixtureDir, "index.js");
  const sdkUrl = pathToFileURL(require.resolve("@agentclientprotocol/sdk/unstable")).href;
  await mkdir(fixtureDir, { recursive: true });
  await writeFile(join(fixtureDir, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(fixtureScript, fixtureSource(sdkUrl));
  await writeFile(stateFile, "{}");
  await writeFile(callsFile, "");
  const reader = createExternalSessionReaderForTest({
    command: process.execPath,
    args: [fixtureScript, stateFile, callsFile],
    setupTimeoutMs: 3_000,
    readTimeoutMs: 20_000,
    maxMessageChars: 8_000,
  });
  return { reader, fixtureScript };
}

export async function checkReaderShutdown(root: string, fixtureScript: string, stateFile: string, callsFile: string) {
  const timeoutSession = randomUUID();
  const timeoutStarted = join(root, "timeout-started");
  const timeoutRelease = join(root, "timeout-release");
  const timeoutPid = join(root, "timeout-pid");
  const timeoutCwd = join(root, "timeout-cwd");
  await rm(timeoutStarted, { force: true });
  await rm(timeoutRelease, { force: true });
  await rm(timeoutPid, { force: true });
  await rm(timeoutCwd, { force: true });
  await setStates(stateFile, {
    [timeoutSession]: { mode: "delay", startedFile: timeoutStarted, releaseFile: timeoutRelease, pidFile: timeoutPid, cwdFile: timeoutCwd },
  });
  const timeoutReader = createExternalSessionReaderForTest({
    command: process.execPath, args: [fixtureScript, stateFile, callsFile], setupTimeoutMs: 2_000, readTimeoutMs: 2_000,
    maxMessageChars: 8_000,
  });
  const timeoutRead = timeoutReader.read(timeoutSession, new AbortController().signal);
  await waitForFile(timeoutStarted);
  await assert.rejects(timeoutRead, (error) => error instanceof ExternalSessionReadError && error.kind === "timeout");
  const pid = Number((await readFile(timeoutPid, "utf8")).trim());
  const cwd = (await readFile(timeoutCwd, "utf8")).trim();
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  await waitForExit(pid);
  await assert.rejects(access(cwd));

  const missingAdapterReader = createExternalSessionReaderForTest({
    command: join(root, "missing-codex-acp"), args: [], setupTimeoutMs: 2_000, readTimeoutMs: 2_000, maxMessageChars: 8_000,
  });
  await assert.rejects(missingAdapterReader.read(randomUUID(), new AbortController().signal),
    (error) => error instanceof ExternalSessionReadError && error.kind === "adapter");
}
