import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, RequestError } from "@agentclientprotocol/sdk/unstable";
import { processIdMayBeActive } from "../../packages/server/src/process/process-supervisor.js";
import type { RoomEvent } from "../../packages/server/src/storage/store.js";

type Trace = { stage: string; value?: string; pid: number };
type Room = { id: string; hasActiveJob: boolean; events: RoomEvent[] };
const budget = 6000;
const hotMissing = ["reattach", "missing", "missing-wrong", "missing-unavailable", "missing-unsupported"];

async function trace(path: string): Promise<Trace[]> {
  const log = await readFile(path, "utf8").catch(() => "");
  return log.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function peer(key: string, path: string) {
  const prior = await trace(path);
  const first = prior.length === 0;
  const record = (stage: string, value?: string) =>
    appendFile(path, JSON.stringify({ stage, value, pid: process.ppid }) + "\n");
  const modes = { currentModeId: "edit",
    availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] };
  const preset = (currentValue: string) => [{ type: "select" as const, id: "mode", name: "Mode", currentValue,
    options: modes.availableModes.map(({id: value, name}) => ({ value, name })) }];
  await agent().onRequest(methods.agent.initialize, async ({ params }) => {
    await record("initialize");
    if (prior.length) assert(!processIdMayBeActive(prior[0]!.pid), "Old process group still alive");
    if (key === "initialize" && first) throw RequestError.internalError({ status: 503 });
    return { protocolVersion: params.protocolVersion, agentCapabilities: {
      loadSession: first || key !== "missing-unsupported", mcpCapabilities: { http: true },
    } };
  }).onRequest(methods.agent.session.new, async ({ params }) => {
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    await record("session/new", server.url);
    if (key === "stop") await delay(60_000);
    if (key === "budget") await delay(budget / 2 + 100);
    if (key === "twice" || first && ["new", "budget", "stop"].includes(key)) throw new RequestError(502, "Bad gateway");
    if (key === "auth") throw RequestError.authRequired({ status: 503 });
    if (key === "quota") throw RequestError.internalError({ status: 503, errorKind: "rate_limit" });
    if (key === "cancel") throw RequestError.requestCancelled({ status: 503 });
    if (key === "exit") process.exit(1);
    const sessionId = randomUUID();
    await record("created", sessionId);
    return key === "preset" ? { sessionId, configOptions: preset("readonly") } : { sessionId, modes };
  }).onRequest(methods.agent.session.load, async ({ params }) => {
    await record("session/load", params.sessionId);
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    await record("load-binding", server.url);
    if (key === "load" && first) throw RequestError.internalError({ statusCode: 504 });
    if (key === "missing" || first && hotMissing.includes(key)) throw RequestError.sessionNotFound(params.sessionId);
    if (key === "wrong-id" || key === "missing-wrong") throw RequestError.sessionNotFound("unrelated");
    if (key === "missing-unavailable") throw RequestError.internalError({ status: 503 });
    if (key === "no-id") throw RequestError.resourceNotFound();
    if (key === "unsupported") throw RequestError.methodNotFound("session/load");
    if (key === "other-method") throw RequestError.methodNotFound("session/close");
    if (key === "unknown") throw RequestError.internalError({ message: "503 service unavailable" });
    return { modes: key === "configure" ? { ...modes, currentModeId: "readonly" } : modes };
  }).onRequest(methods.agent.session.setConfigOption, async ({params}) => {
    assert.equal(params.configId, "mode");
    await record("preset", String(params.value));
    if (first) throw RequestError.internalError({ status: 503 });
    return { configOptions: preset(String(params.value)) };
  }).onRequest(methods.agent.session.setMode, async () => {
    await record("configure");
    throw RequestError.internalError({ status: 503 });
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const prompt = params.prompt.map(block => block.type === "text" ? block.text : "").join("");
    const value = prompt.trimEnd().slice(-1);
    await record("prompt", value);
    await record("prompt-session", params.sessionId);
    if (key === "late") throw RequestError.internalError({ status: 503 });
    await client.notify(methods.client.session.update, { sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Confirmed " + value } } });
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const { startDaemon } = await import("../../packages/server/src/index.js");
  const root = await mkdtemp(join(tmpdir(), "myharness-acp-recovery-"));
  const repo = join(root, "repo");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  process.env.MYHARNESS_ACP_TURN_TIMEOUT_MS = String(budget);
  process.env.MYHARNESS_ACP_TURN_IDLE_TIMEOUT_MS = String(budget * 2);
  async function api<T>(path: string, body?: object): Promise<T> {
    const response = await fetch(daemon!.url + "/api" + path, body && {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const text = await response.text();
    assert(response.ok, path + " " + text);
    return JSON.parse(text);
  }
  try {
    await mkdir(repo);
    const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: repo, windowsHide: true });
    await git("init", "--initial-branch=main", "--template=");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base");
    daemon = await startDaemon(join(root, "data"), 0);
    const workspace = await api<{ id: string }>("/workspaces", { name: "Recovery", repoRoot: repo });
    const hot = ["load", ...hotMissing, "wrong-id", "no-id", "unsupported", "other-method", "unknown", "configure"];
    const recoveries = new Map([["initialize", 503], ["preset", 503], ["new", 502], ["load", 504], ["twice", 502], ["budget", 502]]);
    for (const key of hotMissing) recoveries.set(key, -32002);
    for (const key of [...hot, "initialize", "preset", "new", "twice", "auth", "quota", "cancel", "exit", "late", "stop", "budget"]) {
      const log = join(root, key);
      await api("/roles", { handle: key, displayName: key, rolePrompt: "", acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--peer", key, log] });
      const room = await api<Room>("/workspaces/" + workspace.id + "/rooms", { title: key });
      const path = "/rooms/" + room.id;
      async function send(value: string) {
        await api(path + "/messages", { text: "@" + key + " " + value });
        const deadline = Date.now() + budget * 3;
        if (key === "stop") {
          while (!(await trace(log)).some(item => item.stage === "session/new")) {
            assert(Date.now() < deadline, key); await delay(20);
          }
          await api(path + "/stop", {});
        }
        for (;;) {
          const view = await api<Room>(path + "?includeDiff=false");
          if (!view.hasActiveJob) return view;
          assert(Date.now() < deadline, key); await delay(25);
        }
      }
      if (hot.includes(key)) await send("A");
      const view = await send("B");
      const logItems = await trace(log);
      const values = (stage: string) => logItems.filter(item => item.stage === stage).map(item => item.value);
      const retries = view.events.filter(e => e.kind === "acp_setup_retry");
      assert.equal(retries.length, Number(recoveries.has(key)), key + " " + JSON.stringify(view.events));
      assert.equal(values("initialize").length, 1 + retries.length, key);
      const success = ["initialize", "preset", "new", "load", "reattach", "missing", "unsupported"].includes(key);
      assert.deepEqual(values("prompt"), [...(hot.includes(key) ? ["A"] : []), ...(success || key === "late" ? ["B"] : [])], key);
      assert.equal(view.events.some(e => e.contentText === "Confirmed B"), success, key);
      if (key === "unsupported") {
        const [a,b] = values("created");
        assert(a && b && a !== b);
        assert.deepEqual(values("prompt-session"), [a,b]);
        assert.deepEqual(values("session/load"), [a]);
      }
      if (retries.length) {
        const status = recoveries.get(key);
        const payload = retries[0]!.payload as { stage: string; status: number; turnId: string };
        assert.equal(payload.status, status);
        assert.equal(payload.stage, key === "initialize" ? key : key === "preset" ? "session/set_config_option" :
          hot.includes(key) ? "session/load" : "session/new");
        assert(payload.turnId && !processIdMayBeActive(logItems[0]!.pid));
      }
      if (key === "new") {
        const [old, next] = values("session/new");
        assert(old && next && old !== next);
        assert.equal((await fetch(old, { method: "POST" })).status, 404);
      }
      if (key === "load" || hotMissing.includes(key)) {
        const [original, replacement] = values("created");
        assert(original);
        assert.equal(values("created").length, key === "missing" ? 2 : 1, key);
        assert.deepEqual(values("session/load"), key === "missing-unsupported" ? [original] : [original, original], key);
        assert.deepEqual(values("prompt-session"), success ? [original, replacement ?? original] : [original], key);
        const [hotBinding, coldBinding] = values("load-binding");
        assert(hotBinding && hotBinding !== coldBinding);
        assert.equal((await fetch(hotBinding, { method: "POST" })).status, 404);
      }
      if (key === "preset") assert.deepEqual(values("preset"), ["edit", "edit"]);
      if (key === "configure") assert.equal(values("configure").length, 1);
      if (key === "budget") assert(view.events.some(e => e.kind === "paused" && e.contentText?.includes("总时限")));
    }
    console.log("PASS V9 single verified ACP setup retry, time budget, session identity, token revocation and no replay after dispatch");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]!, process.argv[4]!);
else await verify();
