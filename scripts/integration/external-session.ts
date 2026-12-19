import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ExternalSessionView } from "../../packages/shared/src/index.js";
import { createExternalSessionReaderForTest } from "../../packages/server/src/runtime/external-session-reader.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store } from "../../packages/server/src/storage/store.js";
import { startHttpServer } from "../../packages/server/src/transport/http-server.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";

const git = promisify(execFile);
const require = createRequire(import.meta.url);

type FixtureMessage = { role: "user" | "assistant"; text: string };
type FixtureState = {
  messages?: FixtureMessage[];
  mode?: "ok" | "fail" | "delay";
  startedFile?: string;
  releaseFile?: string;
  pidFile?: string;
  cwdFile?: string;
  error?: string;
};
type FixtureStates = Record<string, FixtureState>;
type HttpResult<T> = { status: number; body: T; text: string };

async function gitRepo(path: string): Promise<void> {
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
    if (state.mode === "delay" && state.releaseFile) {
      while (!existsSync(state.releaseFile)) await delay(20);
    }
    if (state.mode === "fail") throw new Error(state.error ?? "fixture read failed");
    const notify = (target, update) => client.notify(methods.client.session.update, { sessionId: target, update });
    await notify("other-thread", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OTHER THREAD" } });
    await notify(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "PRIVATE THOUGHT" } });
    await notify(sessionId, { sessionUpdate: "tool_call", toolCallId: "tool-1", status: "pending", name: "Read", title: "Read", kind: "read" });
    await notify(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
    for (const message of state.messages ?? []) {
      await notify(sessionId, {
        sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk",
        content: { type: "text", text: message.text },
      });
    }
    return {};
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
await connection.closed;
`;
}

async function setStates(stateFile: string, states: FixtureStates): Promise<void> {
  const temporary = stateFile + ".tmp";
  await writeFile(temporary, JSON.stringify(states));
  await rename(temporary, stateFile);
}

async function waitForFile(path: string, timeoutMs = 8_000): Promise<void> {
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

async function request<T>(baseUrl: string, path: string, method = "GET", body?: unknown): Promise<HttpResult<T>> {
  const response = await fetch(baseUrl + "/api" + path, {
    method,
    signal: AbortSignal.timeout(12_000),
    ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T, text };
}

async function expectOk<T>(baseUrl: string, path: string, method = "GET", body?: unknown): Promise<T> {
  const result = await request<T>(baseUrl, path, method, body);
  assert.equal(result.status, 200, method + " " + path + ": " + result.text);
  return result.body;
}

async function fixtureCalls(callsFile: string): Promise<Array<{ method: string; sessionId?: string }>> {
  const text = await readFile(callsFile, "utf8");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; sessionId?: string });
}

const root = await realpath(await mkdtemp(join(tmpdir(), "straw-external-session-")));
const repo = join(root, "repo");
const stateFile = join(root, "fixture-state.json");
const callsFile = join(root, "fixture-calls.jsonl");
const fixtureScript = join(root, "acp-fixture.mjs");
let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;
let runtime: RoomRuntime | undefined;
let store: Store | undefined;
try {
  await gitRepo(repo);
  const sdkUrl = pathToFileURL(require.resolve("@agentclientprotocol/sdk/unstable")).href;
  await writeFile(fixtureScript, fixtureSource(sdkUrl));
  await writeFile(stateFile, "{}");
  await writeFile(callsFile, "");
  const reader = createExternalSessionReaderForTest({
    command: process.execPath,
    args: [fixtureScript, stateFile, callsFile],
    setupTimeoutMs: 3_000,
    readTimeoutMs: 3_000,
    maxMessages: 12,
    maxMessageChars: 8_000,
    maxTotalBytes: 1_000_000,
  });
  store = new Store(join(root, "state.sqlite"));
  const mcp = new McpBridge();
  runtime = new RoomRuntime(store, root, mcp, reader);
  http = await startHttpServer(runtime, async () => assert.fail("Unexpected MCP request in external session fixture"), { port: 0 });
  const workspace = await runtime.registerWorkspace({ name: "fixture", repoRoot: repo });
  const roomA = runtime.createRoom(workspace.id, "External A");
  const roomB = runtime.createRoom(workspace.id, "External B");
  const pathA = "/rooms/" + roomA.id + "/external-session";
  const pathB = "/rooms/" + roomB.id + "/external-session";
  const roomPathA = "/rooms/" + roomA.id;
  const sessionA = randomUUID();
  const sessionB = randomUUID();
  const sessionC = randomUUID();

  const empty = await expectOk<ExternalSessionView>(http.url, pathA);
  assert.equal(empty.session, undefined);
  assert.deepEqual(empty.excerpts, []);

  const invalid = await request<{ error: string }>(http.url, pathA, "POST", { reference: "https://example.invalid/thread" });
  assert.equal(invalid.status, 400);
  const boundA = await expectOk<ExternalSessionView>(http.url, pathA, "POST", { reference: sessionA });
  assert.equal(boundA.session?.reference, "codex://threads/" + sessionA);
  assert.equal(boundA.session?.publicCount, 0);
  assert.equal((await fixtureCalls(callsFile)).length, 0, "binding must not read the external session");

  const initialMessages: FixtureMessage[] = [
    { role: "user", text: "Q1" }, { role: "assistant", text: "A1" },
  ];
  await setStates(stateFile, { [sessionA]: { messages: initialMessages } });
  const first = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(first.session?.publicCount, 2);
  assert.equal(first.session?.lastIncrement, 0);
  assert.ok(first.session?.lastSuccessAt);
  assert.deepEqual(first.excerpts.map(({ text }) => text), ["Q1", "A1"]);
  assert.ok(first.excerpts.every(({ text }) => !["PRIVATE THOUGHT", "Read", "OTHER THREAD"].includes(text)));
  const firstIds = first.excerpts.map(({ id }) => id);

  const second = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  const third = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  for (const view of [second, third]) {
    assert.equal(view.session?.publicCount, 2);
    assert.equal(view.session?.lastIncrement, 0);
    assert.deepEqual(view.excerpts.map(({ id }) => id), firstIds);
  }
  const callsAfterThree = await fixtureCalls(callsFile);
  assert.equal(callsAfterThree.filter(({ method }) => method === "_session/read").length, 3);
  assert.ok(callsAfterThree.every(({ method }) => method === "initialize" || method === "_session/read"));

  const rebound = await expectOk<ExternalSessionView>(http.url, pathA, "POST", { reference: "codex://threads/" + sessionA });
  assert.deepEqual(rebound.excerpts.map(({ id }) => id), firstIds);
  assert.equal((await fixtureCalls(callsFile)).filter(({ method }) => method === "_session/read").length, 3);

  const appended: FixtureMessage[] = [...initialMessages, { role: "user", text: "Q2" }, { role: "assistant", text: "A2" }];
  await setStates(stateFile, { [sessionA]: { messages: appended } });
  const incremental = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(incremental.session?.publicCount, 4);
  assert.equal(incremental.session?.lastIncrement, 2);
  assert.equal(incremental.session?.partial, false);
  assert.deepEqual(incremental.excerpts.slice(0, 2).map(({ id }) => id), firstIds);
  assert.deepEqual(incremental.excerpts.slice(-2).map(({ text }) => text), ["Q2", "A2"]);

  const unchangedAfterIncrement = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(unchangedAfterIncrement.session?.partial, false);
  assert.equal(unchangedAfterIncrement.session?.lastIncrement, 0);
  assert.equal(unchangedAfterIncrement.excerpts.length, 4);

  const successAt = unchangedAfterIncrement.session?.lastSuccessAt;
  await setStates(stateFile, { [sessionA]: { messages: appended, mode: "fail", error: "fixture failure" } });
  const failed = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.match(failed.session?.lastError ?? "", /已保留上次成功记录/u);
  assert.ok(!failed.session?.lastError?.includes(root));
  assert.equal(failed.session?.lastSuccessAt, successAt);
  assert.equal(failed.session?.publicCount, 4);
  assert.equal(failed.excerpts.length, 4);

  const recoveredMessages: FixtureMessage[] = [
    ...appended, { role: "user", text: "\u53bb\u5427" }, { role: "assistant", text: "A3" },
  ];
  await setStates(stateFile, { [sessionA]: { messages: recoveredMessages } });
  const recovered = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(recovered.session?.lastError, undefined);
  assert.equal(recovered.session?.lastIncrement, 2);
  assert.equal(recovered.session?.publicCount, 6);
  assert.equal(recovered.excerpts.at(-1)?.text, "A3");

  const tooMany: FixtureMessage[] = Array.from({ length: 13 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant", text: "L" + index,
  }));
  await setStates(stateFile, { [sessionA]: { messages: tooMany } });
  const limited = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.match(limited.session?.lastError ?? "", /超过上限|已保留上次成功记录/u);
  assert.equal(limited.session?.publicCount, 6);
  assert.deepEqual(limited.excerpts.map(({ text }) => text), recovered.excerpts.map(({ text }) => text));
  assert.ok(limited.excerpts.every(({ text }) => !text.startsWith("L")));
  await setStates(stateFile, { [sessionA]: { messages: recoveredMessages } });
  const restoredAfterLimit = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(restoredAfterLimit.session?.lastError, undefined);
  assert.equal(restoredAfterLimit.session?.publicCount, 6);

  const roomView = await runtime.readRoom(roomA.id, false);
  assert.equal(roomView.events.length, 0, "external text must not become room events");
  assert.equal(roomView.hasActiveJob, false);
  assert.equal(roomView.queue?.length ?? 0, 0);

  await expectOk<ExternalSessionView>(http.url, pathB, "POST", { reference: "codex://threads/" + sessionB });
  const bInitial: FixtureMessage[] = [{ role: "user", text: "BQ1" }, { role: "assistant", text: "BA1" }];
  await setStates(stateFile, {
    [sessionA]: { messages: [...recoveredMessages, { role: "user", text: "AQ3" }, { role: "assistant", text: "AA4" }] },
    [sessionB]: { messages: bInitial },
  });
  const [concurrentA, concurrentB] = await Promise.all([
    expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {}),
    expectOk<ExternalSessionView>(http.url, pathB + "/refresh", "POST", {}),
  ]);
  assert.equal(concurrentA.session?.publicCount, 8);
  assert.equal(concurrentB.session?.publicCount, 2);
  assert.ok(concurrentA.excerpts.every(({ text }) => !text.startsWith("B")));
  assert.ok(concurrentB.excerpts.every(({ text }) => text.startsWith("B")));
  const viewB = await expectOk<ExternalSessionView>(http.url, pathB);
  assert.deepEqual(viewB.excerpts.map(({ text }) => text), ["BQ1", "BA1"]);
  await setStates(stateFile, { [sessionB]: { messages: [{ role: "assistant", text: "X".repeat(8_001) }] } });
  const partialB = await expectOk<ExternalSessionView>(http.url, pathB + "/refresh", "POST", {});
  assert.equal(partialB.session?.partial, true);
  assert.match(partialB.session?.partialReason ?? "", /单条公开文本超过读取上限/u);
  assert.equal(partialB.excerpts[0]?.truncated, true);
  assert.equal(partialB.excerpts[0]?.text.length, 4_000);

  const started = join(root, "unbind-started");
  const release = join(root, "unbind-release");
  await rm(started, { force: true });
  await rm(release, { force: true });
  await setStates(stateFile, {
    [sessionA]: { mode: "delay", startedFile: started, releaseFile: release,
      messages: [...recoveredMessages, { role: "assistant", text: "LATE-AFTER-UNBIND" }] },
  });
  const pendingUnbind = request<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  await waitForFile(started);
  const unbound = await expectOk<ExternalSessionView>(http.url, pathA, "DELETE");
  assert.equal(unbound.session, undefined);
  assert.deepEqual(unbound.excerpts, []);
  const reboundWhileReading = await expectOk<ExternalSessionView>(http.url, pathA, "POST", { reference: sessionC });
  assert.equal(reboundWhileReading.session?.sessionId, sessionC);
  assert.deepEqual(reboundWhileReading.excerpts, []);
  const lateUnbind = await pendingUnbind;
  assert.equal(lateUnbind.status, 409, lateUnbind.text);
  const afterRebind = await expectOk<ExternalSessionView>(http.url, pathA);
  assert.equal(afterRebind.session?.sessionId, sessionC);
  assert.deepEqual(afterRebind.excerpts, []);
  await writeFile(release, "release");

  await expectOk<ExternalSessionView>(http.url, pathA, "POST", { reference: sessionA });
  await setStates(stateFile, { [sessionA]: { messages: [{ role: "user", text: "Before archive" }, { role: "assistant", text: "Archive answer" }] } });
  const beforeArchive = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  await expectOk<unknown>(http.url, roomPathA + "/archive", "POST");
  const archivedView = await expectOk<ExternalSessionView>(http.url, pathA);
  assert.deepEqual(archivedView.excerpts.map(({ id }) => id), beforeArchive.excerpts.map(({ id }) => id));
  assert.equal((await request(http.url, pathA + "/refresh", "POST", {})).status, 409);
  assert.equal((await request(http.url, pathA, "DELETE")).status, 409);
  assert.equal((await request(http.url, pathA, "POST", { reference: sessionB })).status, 409);
  await expectOk<unknown>(http.url, roomPathA + "/restore", "POST");
  await setStates(stateFile, { [sessionA]: { messages: [
    { role: "user", text: "Before archive" }, { role: "assistant", text: "Archive answer" },
    { role: "assistant", text: "After restore" },
  ] } });
  const restored = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(restored.session?.lastIncrement, 1);
  assert.equal(restored.excerpts.at(-1)?.text, "After restore");

  const archiveStarted = join(root, "archive-started");
  const archiveRelease = join(root, "archive-release");
  await rm(archiveStarted, { force: true });
  await rm(archiveRelease, { force: true });
  await setStates(stateFile, {
    [sessionA]: { mode: "delay", startedFile: archiveStarted, releaseFile: archiveRelease,
      messages: [{ role: "assistant", text: "LATE-AFTER-ARCHIVE" }] },
  });
  const pendingArchive = request<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  await waitForFile(archiveStarted);
  await expectOk<unknown>(http.url, roomPathA + "/archive", "POST");
  const lateArchive = await pendingArchive;
  assert.equal(lateArchive.status, 409, lateArchive.text);
  const stillArchived = await expectOk<ExternalSessionView>(http.url, pathA);
  assert.ok(stillArchived.excerpts.every(({ text }) => text !== "LATE-AFTER-ARCHIVE"));
  await writeFile(archiveRelease, "release");
  await expectOk<unknown>(http.url, roomPathA + "/restore", "POST");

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
    maxMessages: 12, maxMessageChars: 8_000, maxTotalBytes: 1_000_000,
  });
  const timeoutRead = timeoutReader.read(timeoutSession, new AbortController().signal);
  await waitForFile(timeoutStarted);
  await assert.rejects(timeoutRead, /timed out/u);
  const pid = Number((await readFile(timeoutPid, "utf8")).trim());
  const cwd = (await readFile(timeoutCwd, "utf8")).trim();
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  await waitForExit(pid);
  await assert.rejects(access(cwd));

  const calls = await fixtureCalls(callsFile);
  assert.ok(calls.length >= 6);
  assert.ok(calls.every(({ method }) => method === "initialize" || method === "_session/read"));
  assert.ok(calls.filter(({ method }) => method === "_session/read").length >= 3);
  console.log("external-session integration fixture passed", { rooms: 2, reads: calls.filter(({ method }) => method === "_session/read").length });
} finally {
  await runtime?.close().catch(() => undefined);
  await http?.close().catch(() => undefined);
  store?.close();
  await rm(root, { recursive: true, force: true });
}
