import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type McpServer, type SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { AcpClient } from "../../packages/server/src/acp/acp-client.js";
import { AcpSessionPool, type AcpPoolKey } from "../../packages/server/src/acp/acp-session-pool.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { processTreeIsAlive } from "../../packages/server/src/process/process-supervisor.js";
import type { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import type { RoomRecord } from "../../packages/server/src/storage/store.js";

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
    options: [{ value: "fixture-small", name: "Small" }, { value: "fixture-large", name: "Large" }],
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
    agentCapabilities: { loadSession: true, mcpCapabilities: { http: !agy } },
    ...(agy && { _meta: { antigravity: { systemPrompt: { append: true } } } }),
  })).onRequest(methods.agent.session.new, ({ params }) => {
    connect(params.mcpServers);
    return { sessionId, modes, configOptions: options() };
  }).onRequest(methods.agent.session.load, ({ params }) => {
    sessionId = params.sessionId;
    connect(params.mcpServers);
    loaded = true;
    return { modes, configOptions: options() };
  }).onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    assert.equal(typeof params.value, "string");
    model = params.value as string;
    return { configOptions: options() };
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    assert.equal(params.sessionId, sessionId);
    assert(url);
    if (agy) {
      const text = params.prompt.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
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
    await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify({ pid: process.pid, sessionId, loaded, model, url, serverName, priorTokenStatus }) },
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

type View = Awaited<ReturnType<RoomRuntime["readRoom"]>>;
type Reply = { pid: number; sessionId: string; loaded: boolean; model: string; url: string; serverName: string; priorTokenStatus?: number };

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
    await request(`/api/workspaces/${ws}/memory/import`, { title: "fixture memory 空表", text: "fixture memory for 空表" }, 201);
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
    assert.equal(override.sessionId, second.sessionId, "Applying an explicit setting can keep the saved history");
    await request(`${room}/roles/${roleId}/override`, {});
    assert.equal(processTreeIsAlive(override.wrapper), false);
    const reset = await prompt();
    assert.equal(reset.model, "fixture-small");
    assert.notEqual(reset.sessionId, override.sessionId);
    await request(`/api/roles/${roleId}`, { ...role, model: "fixture-large" }, 200, "PUT");
    const globalModel = await prompt();
    assert.equal(globalModel.model, "fixture-large");
    assert.equal(globalModel.sessionId, reset.sessionId);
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
    await daemon.close();
    closed = true;
    assert.equal(processTreeIsAlive(shutdown.wrapper), false);
  } finally {
    if (!closed) await daemon.close();
  }
}

if (process.argv.includes(flag)) await fixture();
else {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-p1-pool-")));
  try {
    await verifyCapacity(root);
    console.log("Real ACP pool: six distinct PIDs, queued cancellation, eviction, idle TTL and verified process exits passed.");
    await verifyRuntime(root);
    console.log("ACP pool: real stdio PIDs, 6-slot wait/abort/eviction, idle TTL, MCP token rotation, override/profile/cwd/Stop/delete/close and abnormal exit passed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
