import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, RequestError, type McpServer, type SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { AcpClient, AcpConfigurationError, AcpProviderError } from "../../packages/server/src/acp/acp-client.js";
import { AcpSessionPool, type AcpPoolKey } from "../../packages/server/src/acp/acp-session-pool.js";
import { createTaskWorktree } from "../../packages/server/src/git/git-guard.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { processTreeIsAlive, ProcessSupervisor } from "../../packages/server/src/process/process-supervisor.js";
import type { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { turnTools } from "./fixtures/engineering.js";

const flag = "--p1-pool-fixture";
const fixtureArgs = ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag];
const run = promisify(execFile);

function search(url: string) {
  return fetch(url, { method: "POST", signal: AbortSignal.timeout(3_000),
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "search_memory", arguments: { query: "空表" } } }),
  });
}

async function fixture() {
  const agy = process.argv.includes("--p1-agy-mcp-names");
  const codex = process.argv.includes("--p1-codex-mcp-rebind");
  const catalog = process.argv.includes("--claude-catalog");
  const discovery = process.argv.find(arg => arg.startsWith("--options="))?.slice("--options=".length);
  let generation = 0;
  let localSessionOpen = false;
  let sessionId: string = randomUUID();
  let url: string | undefined;
  let oldUrl: string | undefined;
  let serverName: string;
  let oldServerName: string | undefined;
  let model = "fixture-small";
  let loaded = false;
  const modes = { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }] };
  const options = (): SessionConfigOption[] => [{
    id: "model", category: "model", name: "Model", type: "select", currentValue: model,
    options: [{ value: "fixture-small", name: "Small" },
      ...(!catalog || generation > 1 ? [{ value: "fixture-large", name: "Large" }] : [])],
  }];
  function connect(servers: McpServer[]) {
    oldUrl = url;
    oldServerName = serverName;
    const [mcp] = servers;
    assert(mcp);
    serverName = mcp.name;
    if (agy) {
      assert("args" in mcp);
      assert.equal(mcp.args[2], serverName);
      assert.match(serverName, /^myharness-mcp-[0-9a-f]{16}$/u);
      url = mcp.args[1];
    } else {
      assert("url" in mcp);
      assert.equal(serverName, "myharness-mcp");
      url = mcp.url;
    }
  }
  const peer = agent().onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion,
    agentCapabilities: { loadSession: true, mcpCapabilities: { http: !agy },
      sessionCapabilities: { ...((codex || catalog) && { close: {} }), ...(discovery && discovery !== "unsupported" && { options: {} }) } },
    ...(catalog && { agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.114.0" } }),
    ...(codex && { agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.13.0" } }),
    ...(agy && { _meta: { antigravity: { systemPrompt: { append: true } } } }),
  })).onRequest(methods.agent.session.options, ({ params }) => {
    assert(discovery && discovery !== "unsupported" && discovery !== "switch");
    assert.equal(params.cwd, process.cwd());
    assert.equal(params.sessionId, undefined);
    if (discovery === "missing") throw RequestError.methodNotFound("session/options");
    if (discovery === "auth") throw RequestError.authRequired();
    if (discovery === "empty") return {};
    return { modes, configOptions: options() };
  }).onRequest(methods.agent.session.new, ({ params }) => {
    if (discovery) {
      assert(!["auth", "default"].includes(discovery), "Default option lookup must not start a session");
      assert.deepEqual(params.mcpServers, []);
      return { sessionId, modes, configOptions: options() };
    }
    if (catalog) {
      assert(!localSessionOpen);
      sessionId = "catalog-" + (++generation);
    }
    connect(params.mcpServers);
    localSessionOpen = true;
    return { sessionId, modes, configOptions: options() };
  }).onRequest(methods.agent.session.close, ({ params }) => {
    assert((codex || catalog) && localSessionOpen);
    assert.equal(params.sessionId, sessionId);
    localSessionOpen = false;
    return {};
  }).onRequest(methods.agent.session.load, ({ params }) => {
    if (catalog) {
      assert(!localSessionOpen);
      generation++;
    }
    if (process.argv.includes("--p1-reject-cold-load") && params.sessionId !== sessionId) {
      throw RequestError.internalError({ message: "Fixture refused the previous process's ACP session" });
    }
    sessionId = params.sessionId;
    // Codex can return a successful load of an open thread while retaining its previous MCP connection.
    if (!codex || !localSessionOpen) connect(params.mcpServers);
    localSessionOpen = true;
    loaded = true;
    return { modes, configOptions: options() };
  }).onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    assert.equal(typeof params.value, "string");
    model = params.value as string;
    return { configOptions: options() };
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    assert.equal(params.sessionId, sessionId);
    assert(url);
    const text = params.prompt.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
    if (agy) {
      assert(text.includes(`<active_mcp_server name="${serverName}">`));
      const request = async (name: string) => {
        const { outcome } = await client.request(methods.client.session.requestPermission, {
          sessionId, toolCall: { toolCallId: randomUUID(), name, kind: "other", rawInput: { query: "空表" } },
          options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Deny" }],
        });
        return outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
      };
      assert.equal(await request(`mcp_${serverName}_search_memory`), "yes");
      assert.equal(await request(`mcp_${serverName}_399945cc_search_memory`), "no");
      if (oldServerName) assert.equal(await request(`mcp_${oldServerName}_search_memory`), "no");
    }
    const priorTokenStatus = oldUrl && (await search(oldUrl)).status;
    const result = await search(url);
    assert.equal(result.status, 200);
    const memory = await result.text();
    assert.match(memory, /fixture memory/);
    if (text.includes("You are Astra, the engineering owner.")) {
      const packet = JSON.parse(text.split("\n").find(line => line.startsWith('{"version":1,"roomId":'))!) as { requestEventId: number };
      const { call } = await turnTools(url);
      await call("report", { kind: "diagnosis", summary: "Fixture recovery diagnosis",
        evidenceEventIds: [packet.requestEventId], limitations: ["Fixture recovery scenario only"] });
    }
    await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify({ pid: process.pid, sessionId, loaded, model, url, serverName, priorTokenStatus,
        sawHistory: text.split("</work_context>")[0]!.includes("reset-history-seed") }) },
    } });
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await peer.closed;
}

async function waitFor<T>(poll: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 12_000;
  for (;;) {
    const value = await poll();
    if (ready(value)) return value;
    assert(Date.now() < deadline, JSON.stringify(value));
    await delay(30);
  }
}

async function verifyCatalog(cwd: string) {
  for (const [scenario, model] of [["default"], ["switch", "fixture-small"], ["switch", "fixture-large"],
    ["switch", "not-a-model"], ["unsupported"], ["empty"], ["missing"], ["auth"]] as const) {
    const client = new AcpClient({ command: process.execPath, args: [...fixtureArgs, "--options=" + scenario], cwd });
    try {
      const result = client.discoverOptions(cwd, model);
      if (scenario === "auth") await assert.rejects(result, error => error instanceof AcpProviderError && error.kind === "auth_required");
      else if (model === "not-a-model") await assert.rejects(result, AcpConfigurationError);
      else assert.equal((await result).find(option => option.key === "model")?.currentValue, model ?? "fixture-small");
    } finally { assert((await client.forceKillTree()).verifiedExited); }
  }
  const mcpServers = [{ type: "http" as const, name: "myharness-mcp", url: "http://127.0.0.1:1/fixture", headers: [] }];
  for (const [model, existing] of [["fixture-large"], ["fixture-small"], ["missing"], [], ["fixture-large", "prior-thread"]] as const) {
    const client = new AcpClient({ command: process.execPath, args: [...fixtureArgs, "--claude-catalog"], cwd });
    try {
      const open = client.createOrLoadSession({ cwd, rolePrompt: "", mcpServers, model, sessionId: existing, discoverModels: !model });
      if (model === "missing") {
        await assert.rejects(open, (error: unknown) => error instanceof AcpConfigurationError && error.key === "model" &&
          error.configOptions.some(item => item.options.length === 2));
      } else {
        const { sessionId, configOptions } = await open;
        assert.equal(sessionId, existing ?? (model === "fixture-small" ? "catalog-1" : "catalog-2"));
        const current = configOptions.find(item => item.key === "model")!;
        if (model) assert.equal(current.currentValue, model);
        else assert.equal(current.options.length, 2);
      }
    } finally { assert((await client.forceKillTree()).verifiedExited); }
  }
}

async function verifyCapacity(cwd: string) {
  const pool = new AcpSessionPool(() => {}, { maximum: 6, idleMs: 150 });
  const acquire = (roleId: string, signal = AbortSignal.timeout(8_000)) => {
    const key: AcpPoolKey = { roomId: "fixture", roleId, cwd, profileVersion: 1, mode: "readonly" };
    return pool.acquire(key, () => new AcpClient({ command: process.execPath, args: fixtureArgs, cwd }), signal);
  };
  try {
    const occupied = await Promise.all(Array.from({ length: 6 }, (_, index) => acquire(String(index))));
    await Promise.all(occupied.map(({ ready }) => ready));
    const pids = occupied.map(({ client }) => client.pid!);
    assert.equal(new Set(pids).size, 6);
    const client = occupied[0]!.client;
    const { sessionId } = await client.createOrLoadSession({ cwd, rolePrompt: "Fixture",
      mcpServers: [{ type: "http", name: "myharness-mcp", url: "http://127.0.0.1:1/fixture", headers: [] }] });
    const options = await client.configure(sessionId, { model: "fixture-large", effort: "high", speedTier: "fast",
      inherited: { effort: true, speed: true } });
    assert.equal(options.find(item => item.key === "model")?.currentValue, "fixture-large");
    await assert.rejects(client.configure(sessionId, { effort: "high" }), /did not apply effort/u);
    await assert.rejects(client.configure(sessionId, { speedTier: "fast" }), /did not apply speed/u);
    await assert.rejects(client.prompt({ sessionId, text: "Fixture", images: [{ mimeType: "image/png", data: "aW1hZ2U=" }],
      onEvent: () => assert.fail("The adapter cannot receive an image prompt"), onPermissionRequest: async () => "deny",
    }), /did not advertise image prompts/);
    let queuedStarted = false;
    const queued = acquire("waiting").then((lease) => { queuedStarted = true; return lease; });
    const controller = new AbortController();
    const aborted = assert.rejects(acquire("aborted", controller.signal), { name: "AbortError" });
    controller.abort();
    await aborted;
    await delay(30);
    assert.equal(queuedStarted, false);
    await occupied[2]!.release(true);
    const waiting = await queued;
    await waiting.ready;
    const next = waiting.client.pid!;
    assert.equal(processTreeIsAlive(pids[2]!), false);
    assert(pids.filter((_, index) => index !== 2).every(processTreeIsAlive));
    await waiting.release(true);
    await waitFor(async () => processTreeIsAlive(next), (alive) => !alive);
    assert.equal(await pool.close(), true);
    assert(pids.every((pid) => !processTreeIsAlive(pid)));
  } finally {
    await pool.close();
  }
}

async function verifyDelayedExit(cwd: string) {
  for (const rejects of [false, true]) {
    const verified: boolean[] = [];
    const pool = new AcpSessionPool((_, __, outcome) => verified.push(outcome.verifiedExited), { maximum: 1, idleMs: 1_000 });
    const client = () => new AcpClient({ command: process.execPath, args: fixtureArgs, cwd });
    const key = (roleId: string): AcpPoolKey => ({ roomId: "fixture", roleId, cwd, profileVersion: 1, mode: "edit" });
    const held = await pool.acquire(key("old"), client, AbortSignal.timeout(3_000));
    const terminate = held.client.forceKillTree.bind(held.client);
    held.client.forceKillTree = async () => {
      if (rejects) throw new Error("fixture termination rejected");
      return { verifiedExited: false };
    };
    try {
      await held.ready;
      const pid = held.client.pid!;
      assert.deepEqual(await held.retire(), { verifiedExited: false });
      let replacements = 0;
      const acquire = (roleId: string, signal = AbortSignal.timeout(5_000)) => pool.acquire(key(roleId), () => {
        assert.equal(processTreeIsAlive(pid), false, "The old tree must exit before any replacement launches");
        replacements++;
        return client();
      }, signal);
      const aborted = new AbortController();
      const cancelled = assert.rejects(acquire("old", aborted.signal), { name: "AbortError" });
      aborted.abort();
      await cancelled;
      // A new key and the retired key are both parked until the same slot is freed.
      const different = acquire("new");
      const same = acquire("old");
      await delay(300);
      assert.equal(replacements, 0);
      assert.deepEqual(verified, [false]);
      assert.equal(processTreeIsAlive(pid), true);
      assert.deepEqual(await terminate(), { verifiedExited: true });
      const first = await different;
      await first.ready;
      assert.deepEqual(verified, [false, true]);
      assert.equal(replacements, 1);
      await first.release(false);
      const second = await same;
      await second.ready;
      assert.equal(replacements, 2);

      const terminateSecond = second.client.forceKillTree.bind(second.client);
      try {
        if (rejects) {
          second.client.forceKillTree = async () => ({ verifiedExited: false });
          assert.deepEqual(await second.retire(), { verifiedExited: false });
        }
        const pending = assert.rejects(acquire("close"), /pool is closing/);
        assert.equal(await pool.close(), !rejects);
        await pending;
        if (rejects) {
          assert.equal(processTreeIsAlive(second.client.pid!), true);
          assert.deepEqual(await terminateSecond(), { verifiedExited: true });
          assert.equal(await pool.close(), true);
        }
      } finally {
        await terminateSecond();
      }
    } finally {
      await terminate();
      await pool.close();
    }
  }
}

async function verifyGroupOutlivesLeader(cwd: string) {
  if (process.platform === "win32") return;
  const supervisor = new ProcessSupervisor(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 1200)"], { stdio: "ignore" }).unref();
  `], { cwd });
  const pid = supervisor.child.pid!;
  try {
    assert.equal((await supervisor.closed).code, 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(processTreeIsAlive(pid), true, "A child still holds the original process group");
    assert.equal(supervisor.hasExited(), false, "Leader exit is insufficient");
    await waitFor(async () => supervisor.hasExited(), Boolean);
  } finally {
    if (processTreeIsAlive(pid)) await supervisor.terminate();
  }
}

type View = Awaited<ReturnType<RoomRuntime["readRoom"]>>;
type Reply = { pid: number; sessionId: string; loaded: boolean; model: string; url: string; serverName: string; priorTokenStatus?: number; sawHistory: boolean };

async function verifyRuntime(root: string) {
  const cwd = join(root, "repo");
  await mkdir(cwd);
  const git = (...args: string[]) => run("git", args, { cwd, windowsHide: true });
  await git("init", "--initial-branch=main", "--template=");
  const save = async (text: string) => {
    await writeFile(join(cwd, "sample.txt"), text);
    await git("add", "--all");
    await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", text);
  };
  await save("original");
  const daemon = await startDaemon(join(root, "data"), 0);
  let closed = false;
  async function request<T>(path: string, body?: object, status = 200, method = body ? "POST" : "GET"): Promise<T> {
    const response = await fetch(daemon.url + path, { method, signal: AbortSignal.timeout(8_000),
      ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, text);
    return JSON.parse(text) as T;
  }
  try {
    const { id: ws } = await request<{ id: string }>("/api/workspaces", { name: "fixture", repoRoot: cwd }, 201);
    await request("/api/memory/notes", { scope: "workspace", workspaceId: ws, title: "fixture memory 空表", text: "fixture memory for 空表" }, 201);
    const role = { handle: "fixture", displayName: "Fixture", acpCommand: process.execPath, acpArgs: fixtureArgs, rolePrompt: "Fixture" };
    const { id: roleId } = await request<{ id: string }>("/api/roles", role, 201);
    async function newRoom(title: string) {
      const { id } = await request<RoomRecord>(`/api/workspaces/${ws}/rooms`, { title }, 201);
      return `/api/rooms/${id}`;
    }
    let room = await newRoom("fixture");
    let turn = 0;
    async function prompt() {
      ++turn;
      await request(room + "/messages", { text: `@fixture discuss fixture ${turn}` }, 202);
      const view = await waitFor(() => request<View>(room), (view) => !view.hasActiveJob && view.status !== "discussing");
      const answers = view.events.filter(({ kind }) => kind === "agent_message");
      assert.equal(answers.length, turn, JSON.stringify(view.events));
      const payload = JSON.parse(answers.at(-1)!.contentText!) as Reply;
      const [wrapper] = view.taskState.ownedProcessIds ?? [];
      assert(wrapper && processTreeIsAlive(wrapper));
      assert.equal((await search(payload.url)).status, 404, "Idle token must be revoked");
      return { ...payload, wrapper };
    }
    const first = await prompt();
    const second = await prompt();
    assert.equal(second.pid, first.pid);
    assert.equal(second.wrapper, first.wrapper);
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.loaded, true);
    assert.equal(second.priorTokenStatus, 404);
    assert.notEqual(second.url, first.url);
    await request(`${room}/roles/${roleId}/override`, { model: "fixture-large" });
    assert.equal(processTreeIsAlive(second.wrapper), false);
    const override = await prompt();
    assert.equal(override.model, "fixture-large");
    assert.notEqual(override.sessionId, second.sessionId, "A non-Codex dialogue cannot reconfigure another model in place");
    await request(`${room}/roles/${roleId}/override`, {});
    assert.equal(processTreeIsAlive(override.wrapper), false);
    const reset = await prompt();
    assert.equal(reset.model, "fixture-small");
    assert.notEqual(reset.sessionId, override.sessionId);
    await request(`/api/roles/${roleId}`, { ...role, model: "fixture-large" }, 200, "PUT");
    const globalModel = await prompt();
    assert.equal(globalModel.model, "fixture-large");
    assert.notEqual(globalModel.sessionId, reset.sessionId);
    await request(`/api/roles/${roleId}`, role, 200, "PUT");
    const globalReset = await prompt();
    assert.equal(globalReset.model, "fixture-small");
    assert.notEqual(globalReset.sessionId, globalModel.sessionId);
    await save("new main repository commit");
    const sameDirectory = await prompt();
    assert.equal(sameDirectory.wrapper, globalReset.wrapper);
    assert.equal(sameDirectory.sessionId, globalReset.sessionId);
    await request(`/api/roles/${roleId}`, { ...role, rolePrompt: "New profile" }, 200, "PUT");
    assert.equal(processTreeIsAlive(sameDirectory.wrapper), false);
    const profile = await prompt();
    assert.notEqual(profile.sessionId, sameDirectory.sessionId);
    process.kill(profile.pid, "SIGTERM");
    await waitFor(() => request<View>(room), (view) => !view.taskState.ownedProcessIds?.length);
    assert.equal(processTreeIsAlive(profile.wrapper), false);
    const recovered = await prompt();
    assert.notEqual(recovered.wrapper, profile.wrapper);
    await request(room + "/stop", {});
    assert.equal(processTreeIsAlive(recovered.wrapper), false);
    const stopped = await prompt();
    await request(room, undefined, 200, "DELETE");
    assert.equal(processTreeIsAlive(stopped.wrapper), false);

    room = await newRoom("role removal");
    turn = 0;
    const removed = await prompt();
    await request(`/api/roles/${roleId}`, undefined, 200, "DELETE");
    assert.equal(processTreeIsAlive(removed.wrapper), false);
    await request("/api/roles", { ...role, acpArgs: [...fixtureArgs, "--p1-agy-mcp-names"] }, 201);
    const agyFirst = await prompt();
    const shutdown = await prompt();
    assert.equal(shutdown.pid, agyFirst.pid);
    assert.equal(shutdown.sessionId, agyFirst.sessionId);
    assert.notEqual(shutdown.serverName, agyFirst.serverName);
    assert.equal(shutdown.priorTokenStatus, 404);
    await request("/api/roles", { ...role, handle: "codex-fixture", acpArgs: [...fixtureArgs, "--p1-codex-mcp-rebind"] }, 201);
    const codexRoom = await newRoom("Codex turn-token rebinding");
    async function runCodexTurn(text: string) {
      await request(codexRoom + "/messages", { text: "@codex-fixture " + text }, 202);
      const detail = await waitFor(() => request<View>(codexRoom), view => !view.hasActiveJob);
      const answer = detail.events.findLast(e => e.kind === "agent_message");
      assert(answer?.contentText);
      return JSON.parse(answer.contentText) as Reply;
    }
    const firstCodex = await runCodexTurn("open");
    const nextCodex = await runCodexTurn("rebind");
    assert.equal(nextCodex.pid, firstCodex.pid);
    assert.equal(nextCodex.sessionId, firstCodex.sessionId);
    assert(nextCodex.loaded);
    assert.notEqual(nextCodex.url, firstCodex.url);
    assert.equal(nextCodex.priorTokenStatus, 404);
    await daemon.close();
    closed = true;
    assert.equal(processTreeIsAlive(shutdown.wrapper), false);
  } finally {
    if (!closed) await daemon.close();
  }
}

async function verifyRecovery(root: string) {
  const cwd = join(root, "repo");
  const dataDir = join(root, "recovery-data");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const waitSource = ["-e", "setInterval(() => {}, 1000)"];
  const previous = new ProcessSupervisor(process.execPath, waitSource, { cwd, watchParent: true });
  const foreign = spawn(process.execPath, waitSource, { cwd, stdio: "ignore", windowsHide: true });
  const foreignClosed = once(foreign, "close");
  const realTerminate = AcpClient.prototype.forceKillTree;
  async function request<T>(path: string, body?: object, status = 200, method = body ? "POST" : "GET"): Promise<T> {
    const response = await fetch(daemon!.url + "/api" + path, { method, signal: AbortSignal.timeout(8_000),
      ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, text);
    return JSON.parse(text) as T;
  }
  const view = (id: string) => request<View>(`/rooms/${id}`);
  const settled = (id: string) => waitFor(() => view(id), (room) => !room.hasActiveJob);
  const answer = (room: View) => JSON.parse(room.events.findLast(({ kind }) => kind === "agent_message")!.contentText!) as Reply;
  const post = (id: string, endpoint: string, status = 200) => request<RoomRecord>(`/rooms/${id}/${endpoint}`, {}, status);
  try {
    await once(foreign, "spawn");
    const foreignPid = foreign.pid!;
    const previousPid = previous.child.pid!;
    if (process.platform !== "win32") assert.equal(processTreeIsAlive(foreignPid), false, "The foreign PID is not itself a process group");
    daemon = await startDaemon(dataDir, 0);
    const { id: workspaceId } = await request<{ id: string }>("/workspaces", { name: "fixture", repoRoot: cwd }, 201);
    await request("/memory/notes", { scope: "workspace", workspaceId, title: "fixture memory 空表", text: "fixture memory for 空表" }, 201);
    const roleInput = { handle: "fixture", displayName: "Fixture", acpCommand: process.execPath,
      acpArgs: [...fixtureArgs, "--p1-reject-cold-load"], rolePrompt: "Fixture" };
    const { id: roleId } = await request<{ id: string }>("/roles", roleInput, 201);
    const { id: otherRoleId } = await request<{ id: string }>("/roles", { ...roleInput, handle: "other", acpArgs: fixtureArgs }, 201);
    const room = async (title: string) => (await request<RoomRecord>(`/workspaces/${workspaceId}/rooms`, { title }, 201)).id;
    const sessionRoom = await room("Session reset");
    const deadRoom = await room("Exited previous PID");
    const taskRoom = await room("Unfinished task");
    const decisionRoom = await room("Pending decision");
    const legacyRoom = await room("Legacy Neon phase");
    const resetPath = `roles/${roleId}/reset-session`;
    await request(`/rooms/${sessionRoom}/roles/${roleId}/override`, { model: "fixture-large" });
    await request(`/rooms/${sessionRoom}/messages`, { text: "@fixture reset-history-seed" }, 202);
    const warm = await settled(sessionRoom);
    const dialogue = (role: string) => {
      const db = new DatabaseSync(join(dataDir, "data.sqlite"), { readOnly: true });
      try {
        const row = db.prepare("SELECT checkpoint_json FROM room_dialogue_sessions WHERE room_id=? AND role_id=?").get(sessionRoom, role);
        return row && JSON.parse(String(row.checkpoint_json)) as View["sessions"][number];
      } finally { db.close(); }
    };
    const originalSession = dialogue(roleId)!;
    const [deadPid] = warm.taskState.ownedProcessIds!;
    assert(originalSession.acpSessionId && originalSession.lastSeenEventId && deadPid);
    await daemon.close();
    daemon = undefined;
    assert.equal(processTreeIsAlive(deadPid), false);

    const branch = "feat/fixture-session-preserved";
    const location = await createTaskWorktree(cwd, join(root, "preserved"), branch);
    const store = new Store(join(dataDir, "data.sqlite"));
    const card = { id: "fixture-decision", kind: "functional" as const, question: "Continue?", options: [{ id: "yes", label: "Yes" }] };
    let legacyHistoryId = 0;
    try {
      const seed = (id: string, status: RoomRecord["status"], state: Partial<RoomRecord["taskState"]>) => {
        const current = store.rooms.getRoom(id)!;
        store.rooms.updateRoom({ ...current, status, taskState: { ...current.taskState, ...state } });
      };
      seed(sessionRoom, "idle", { taskBranch: branch, worktreePath: location.worktreePath, baseCommitSha: location.baseCommitSha,
        ownedProcessIds: [previousPid] });
      seed(deadRoom, "needs_check", { pauseReason: "Could not verify ACP process tree exited", ownedProcessIds: [deadPid] });
      const team = { neonRoleId: roleId, astraRoleId: otherRoleId, subagentRoleIds: [], maxConcurrency: 2 };
      const taskRequest = store.roomEvents.appendEvent(store.rooms.getRoom(taskRoom)!, {
        kind: "human_message", actorType: "human", actorId: "operator", contentText: "resume fixture",
      });
      seed(taskRoom, "coding", { team, ownedProcessIds: [previousPid], taskSourceEventId: taskRequest.id,
        organization: { flowVersion: 9, request: "resume fixture", phase: "astra", revisionCount: 0, nodes: [], sourceEventIds: [taskRequest.id] } });
      const decisionRequest = store.roomEvents.appendEvent(store.rooms.getRoom(decisionRoom)!, {
        kind: "human_message", actorType: "human", actorId: "operator", contentText: "decide fixture",
      });
      seed(decisionRoom, "awaiting_approval", { team, ownedProcessIds: [previousPid, foreignPid], taskSourceEventId: decisionRequest.id,
        organization: { flowVersion: 9, request: "decide fixture", phase: "decision", decision: card, resumePhase: "astra", revisionCount: 0, nodes: [], sourceEventIds: [decisionRequest.id] } });
      seed(legacyRoom, "idle", { team, organization: {
        flowVersion: 9, request: "legacy neon phase", phase: "astra", resumePhase: "astra", revisionCount: 0, nodes: [],
      } });
      legacyHistoryId = store.roomEvents.appendEvent(store.rooms.getRoom(legacyRoom)!, {
        kind: "human_message", actorType: "human", actorId: "operator", contentText: "legacy history preserved",
      }).id;
    } finally {
      store.close();
    }
    const legacyDb = new DatabaseSync(join(dataDir, "data.sqlite"));
    try {
      // Seed the retired Neon phase directly in persisted JSON so normalization sees the old record.
      legacyDb.prepare(`UPDATE rooms SET task_state_json = json_set(task_state_json,
        '$.organization.phase', 'neon', '$.organization.resumePhase', 'neon') WHERE id = ?`).run(legacyRoom);
    } finally {
      legacyDb.close();
    }

    daemon = await startDaemon(dataDir, 0);
    const legacy = await view(legacyRoom);
    assert.equal(legacy.status, "idle");
    assert.equal(legacy.taskState.organization?.phase, "done");
    assert.equal(legacy.taskState.organization?.resumePhase, undefined);
    assert.equal(legacy.taskState.inboxGroup, "idle");
    assert.equal(legacy.resumeTarget, undefined);
    assert(legacy.events.some(event => event.id === legacyHistoryId && event.kind === "human_message" && event.contentText === "legacy history preserved"),
      "Legacy history must survive normalization");
    const dead = await view(deadRoom);
    assert.equal(dead.status, "idle");
    assert.equal(dead.taskState.ownedProcessIds, undefined);
    for (const id of [sessionRoom, taskRoom, decisionRoom]) {
      const blocked = await view(id);
      assert.equal(blocked.status, "needs_check");
      assert.match(blocked.taskState.pauseReason!, /无法确认其归属/);
      assert.equal((await post(id, "recheck-processes")).status, "needs_check");
      await post(id, "dismiss-notice", 409);
      await request(`/rooms/${id}/messages`, { text: "@fixture blocked" }, 409);
    }
    await post(sessionRoom, resetPath, 409);
    await request(`/rooms/${decisionRoom}/decision`, { cardId: card.id, optionId: "yes" }, 409);
    assert(process.kill(foreignPid, 0) && processTreeIsAlive(previousPid), "A read-only PID check must leave both processes alive");

    const acknowledge = (id: string, recoveryId: string, pids: number[], status = 200) =>
      request<RoomRecord>(`/rooms/${id}/acknowledge-processes`, { recoveryId, pids }, status);
    const oldRecovery = (await view(decisionRoom)).taskState.processCheck!.recoveryId!;
    await daemon.close();
    daemon = await startDaemon(dataDir, 0);
    const decisionCheck = (await view(decisionRoom)).taskState.processCheck!.recoveryId!;
    assert.notEqual(oldRecovery, decisionCheck);
    await acknowledge(decisionRoom, oldRecovery, [previousPid, foreignPid], 409);
    await acknowledge(decisionRoom, decisionCheck, [], 400);
    await acknowledge(decisionRoom, decisionCheck, [foreignPid, foreignPid], 400);
    await acknowledge(decisionRoom, decisionCheck, [foreignPid], 409);

    const taskCheck = (await view(taskRoom)).taskState.processCheck!.recoveryId!;
    const task = await acknowledge(taskRoom, taskCheck, [previousPid]);
    assert.equal(task.status, "interrupted_on_restart");
    assert.equal(task.taskState.ownedProcessIds, undefined);
    assert(processTreeIsAlive(previousPid));
    await previous.terminate();
    assert.equal((await post(sessionRoom, "recheck-processes")).status, "idle");
    const dismissed = await post(taskRoom, "dismiss-notice");
    assert.equal(dismissed.status, "interrupted_on_restart");
    assert.equal(dismissed.taskState.pauseReason, undefined);
    await post(taskRoom, "resume", 202);
    assert.equal((await settled(taskRoom)).taskState.organization?.phase, "done");
    await acknowledge(decisionRoom, decisionCheck, [previousPid, foreignPid], 409);
    await acknowledge(decisionRoom, decisionCheck, [foreignPid], 409);
    const rechecked = await post(decisionRoom, "recheck-processes");
    assert.deepEqual(rechecked.taskState.ownedProcessIds, [foreignPid]);
    const database = new DatabaseSync(join(dataDir, "data.sqlite"));
    try {
      database.exec(`CREATE TRIGGER refuse_detach_audit BEFORE INSERT ON events WHEN NEW.kind = 'previous_processes_detached'
        BEGIN SELECT RAISE(ABORT, 'fixture refused audit'); END;`);
      await acknowledge(decisionRoom, decisionCheck, [foreignPid], 500);
      const retained = await view(decisionRoom);
      assert.equal(retained.status, "needs_check");
      assert.equal(retained.taskState.processCheck!.recoveryId, decisionCheck);
      assert.deepEqual(retained.taskState.ownedProcessIds, [foreignPid]);
      database.exec("DROP TRIGGER refuse_detach_audit");
    } finally {
      database.close();
    }
    if (process.argv.includes("--browser")) {
      const { detachInBrowser } = await import("./fixtures/acknowledge-processes-browser.js");
      await detachInBrowser(daemon.url, workspaceId, decisionRoom, foreignPid);
    } else await acknowledge(decisionRoom, decisionCheck, [foreignPid]);
    const decision = await view(decisionRoom);
    assert.equal(decision.status, "awaiting_approval");
    assert.equal(decision.taskState.processCheck, undefined);
    assert.equal(decision.taskState.ownedProcessIds, undefined);
    assert.deepEqual(decision.taskState.organization?.decision, card);
    assert.equal(process.kill(foreignPid, 0), true, "Detaching a historic PID must leave the live process untouched");
    await acknowledge(decisionRoom, decisionCheck, [foreignPid], 409);
    await daemon.close();
    daemon = await startDaemon(dataDir, 0);
    const reopened = await view(decisionRoom);
    assert.equal(reopened.status, "awaiting_approval");
    const audits = reopened.events.filter(({ kind }) => kind === "previous_processes_detached");
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.actorType, "human");
    assert.equal(audits[0]!.actorId, "operator");
    assert.deepEqual(audits[0]!.payload, { recoveryId: decisionCheck, pids: [foreignPid], restoredStatus: "awaiting_approval" });
    await post(decisionRoom, "dismiss-notice", 409);
    await request(`/rooms/${decisionRoom}/decision`, { cardId: card.id, optionId: "yes" }, 202);
    assert.equal((await settled(decisionRoom)).taskState.organization?.phase, "done");

    await request(`/rooms/${sessionRoom}/messages`, { text: "@fixture try cold load" }, 202);
    const failed = await settled(sessionRoom);
    assert.equal(failed.events.filter(({ kind }) => kind === "agent_message").length, 1);
    assert(failed.events.some(({ kind, contentText }) => kind === "paused" && contentText?.includes("Fixture refused")),
      JSON.stringify(failed.events.slice(-3)));
    assert.deepEqual(dialogue(roleId), originalSession);
    await request(`/rooms/${sessionRoom}/messages`, { text: "@other other session" }, 202);
    const other = await settled(sessionRoom);
    const otherSession = dialogue(otherRoleId);
    const [otherPid] = other.taskState.ownedProcessIds!;
    assert(otherSession?.acpSessionId && otherPid);

    await post(sessionRoom, resetPath);
    const reset = await view(sessionRoom);
    const resetSession = reset.sessions.find((session) => session.roleId === roleId)!;
    assert.equal(resetSession.acpSessionId, undefined);
    assert.equal(resetSession.cwd, undefined);
    assert.equal(resetSession.lastSeenEventId, undefined);
    assert.equal(dialogue(roleId), undefined);
    assert.deepEqual(resetSession.override, { model: "fixture-large" });
    assert.deepEqual(dialogue(otherRoleId), otherSession);
    assert.deepEqual(reset.taskState.ownedProcessIds, [otherPid]);
    assert.equal(reset.taskState.taskBranch, branch);
    assert.equal(reset.taskState.worktreePath, location.worktreePath);
    assert.equal((await run("git", ["rev-parse", branch], { cwd })).stdout.trim(), location.baseCommitSha);
    await request(`/rooms/${sessionRoom}/messages`, { text: "@fixture after reset" }, 202);
    const recovered = await settled(sessionRoom);
    const recoveredReply = answer(recovered);
    assert.equal(recoveredReply.loaded, false);
    assert.equal(recoveredReply.sawHistory, true);
    assert.equal(recoveredReply.model, "fixture-large");
    assert.notEqual(recoveredReply.sessionId, originalSession.acpSessionId);

    const blockedPid = recovered.taskState.ownedProcessIds!.find((pid) => pid !== otherPid)!;
    let quarantined: AcpClient | undefined;
    let completeRetirement!: () => void;
    const retirement = new Promise<void>((resolve) => { completeRetirement = resolve; });
    AcpClient.prototype.forceKillTree = async function () {
      if (this.pid !== blockedPid) return realTerminate.call(this);
      quarantined = this;
      await retirement;
      return { verifiedExited: false };
    };
    const pending = post(sessionRoom, resetPath, 409);
    try {
      await waitFor(async () => quarantined, Boolean);
      await post(sessionRoom, resetPath, 409);
      await request(`/rooms/${sessionRoom}/roles/${otherRoleId}/override`, {}, 409);
      await request(`/roles/${roleId}`, { ...roleInput, rolePrompt: "Concurrent config" }, 409, "PUT");
      await request(`/rooms/${sessionRoom}/messages`, { text: "@other maintenance lock" }, 409);
    } finally {
      completeRetirement();
      await pending;
      AcpClient.prototype.forceKillTree = realTerminate;
    }
    const stillBlocked = await post(sessionRoom, "recheck-processes");
    assert.equal(stillBlocked.status, "needs_check");
    assert.equal(stillBlocked.taskState.processCheck?.recoveryId, undefined);
    await acknowledge(sessionRoom, decisionCheck, [blockedPid], 409);
    assert(stillBlocked.taskState.ownedProcessIds?.includes(blockedPid) && processTreeIsAlive(blockedPid));
    assert.equal(dialogue(roleId)?.acpSessionId, recoveredReply.sessionId);
    try {
      await post(sessionRoom, "dismiss-notice", 409);
    } finally {
      assert.equal((await realTerminate.call(quarantined!)).verifiedExited, true);
    }
    const unlocked = await post(sessionRoom, "recheck-processes");
    assert.equal(unlocked.status, "idle");
    assert.deepEqual(unlocked.taskState.ownedProcessIds, [otherPid]);
    assert.equal(processTreeIsAlive(otherPid), true);
  } finally {
    AcpClient.prototype.forceKillTree = realTerminate;
    if (foreign.exitCode === null && foreign.signalCode === null) foreign.kill();
    await foreignClosed;
    await previous.terminate();
    await daemon?.close();
  }
}

if (process.argv.includes(flag)) await fixture();
else {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-p1-pool-")));
  try {
    await verifyCatalog(root);
    await verifyCapacity(root);
    await verifyDelayedExit(root);
    await verifyGroupOutlivesLeader(root);
    console.log("Real ACP pool: capacity, eviction, delayed/rejected retirement, waiter cancellation/close and process tree verification passed.");
    await verifyRuntime(root);
    console.log("ACP pool: real stdio PIDs, 6-slot wait/abort/eviction, idle TTL, MCP token rotation, override/profile/cwd/Stop/delete/close and abnormal exit passed");
    await verifyRecovery(root);
    console.log("ACP recovery: HTTP + SQLite restart checks, live PID safety, room/role maintenance, cold load reset, task resume and decisions passed.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
