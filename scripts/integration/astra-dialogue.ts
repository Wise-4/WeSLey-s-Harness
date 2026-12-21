import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agent, methods, ndJsonStream, RequestError } from "@agentclientprotocol/sdk/unstable";
import type { HandoffReceipt, RoomEvent, RoomRecord, TaskMemory, WorkspaceRecord } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";

type Access = "edit" | "readonly";
type Operation =
  | { kind: "new" | "load"; id: string; cwd: string; servers: number }
  | { kind: "close"; id: string }
  | { kind: "mode"; id: string; mode: string; rejected: boolean }
  | { kind: "prompt"; id: string; mode: string; servers: number; text: string };
type Trace = Operation & { pid: number };
type View = RoomRecord & { hasActiveJob: boolean; hasProposal: boolean; events: RoomEvent[] };
type Payload = {
  requestEventId?: number;
  stopReason?: string;
  directAccess?: Access;
  externalHistory?: boolean;
  handoff?: HandoffReceipt;
  timing?: { hot: boolean; resumed: boolean };
};
const info = (event: RoomEvent) => event.payload as Payload;
const preference = "以后所有项目先给结论，再列证据。";
const sourceSummary = "结论：批次边界导致样本重复。根因：边界对同一时间戳重复计数。下一步：用两个时区验证边界。";

async function trace(root: string): Promise<Trace[]> {
  const log = await readFile(join(root, "calls.jsonl"), "utf8");
  return log.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Trace);
}

async function peer(root: string) {
  const record = (operation: Operation) =>
    appendFile(join(root, "calls.jsonl"), JSON.stringify({ ...operation, pid: process.pid }) + "\n");
  const markers = () => readFile(join(root, "controls.json"), "utf8").then(text =>
    JSON.parse(text) as { missing?: string; failMode?: string; empty?: string });
  const modes = (currentModeId: string) => ({
    currentModeId,
    availableModes: [{ id: "edit", name: "Edit" }, { id: "readonly", name: "Read only" }],
  });
  let endpoint: string | undefined;
  const open = new Map<string, { mode: string; servers: number }>();
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion,
    agentInfo: { name: "@agentclientprotocol/codex-acp", version: "test" },
    agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} }, mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, async ({ params }) => {
    const id = randomUUID();
    const server = params.mcpServers[0];
    endpoint = server && "url" in server ? server.url : undefined;
    const servers = params.mcpServers.length;
    await record({ kind: "new", id, cwd: params.cwd, servers });
    open.set(id, { mode: "edit", servers });
    return { sessionId: id, modes: modes("edit") };
  }).onRequest(methods.agent.session.close, async ({ params }) => {
    assert(open.delete(params.sessionId), "Only an open session can be closed");
    await record({ kind: "close", id: params.sessionId });
    return {};
  }).onRequest(methods.agent.session.load, async ({ params }) => {
    const id = params.sessionId;
    const server = params.mcpServers[0];
    endpoint = server && "url" in server ? server.url : undefined;
    const servers = params.mcpServers.length;
    const prior = await trace(root);
    await record({ kind: "load", id, cwd: params.cwd, servers });
    if ((await markers()).missing === id || !prior.some(call => call.kind === "new" && call.id === id)) {
      throw RequestError.sessionNotFound(id);
    }
    assert(!open.has(id), "Close the hot subscription before rebinding MCP");
    const configured = prior.findLast(call => call.kind === "mode" && call.id === id && !call.rejected);
    const mode = configured?.kind === "mode" ? configured.mode : "edit";
    open.set(id, { mode, servers });
    return { modes: modes(mode) };
  }).onRequest(methods.agent.session.setMode, async ({ params }) => {
    const session = open.get(params.sessionId);
    assert(session);
    const rejected = (await markers()).failMode === params.sessionId;
    await record({ kind: "mode", id: params.sessionId, mode: params.modeId, rejected });
    if (rejected) throw RequestError.internalError({ reason: "Fixture rejected mode change" });
    session.mode = params.modeId;
    return {};
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const id = params.sessionId;
    const session = open.get(id);
    assert(session);
    const text = params.prompt.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    await record({ kind: "prompt", id, ...session, text });
    if (text.endsWith(preference) || text.endsWith("核对历史资料边界")) {
      assert(endpoint);
      const { requestEventId } = JSON.parse(text.split("\n").find(line => line.startsWith('{"version":1,"roomId":'))!);
      const check = text.endsWith("核对历史资料边界");
      const args = { target: "preference", key: "reply-order", action: "upsert", section: "偏好", content: preference,
        reason: check ? sourceSummary : "Operator request",
        provenance: { kind: "explicit", sourceEventId: requestEventId, quote: preference } };
      const response = await fetch(endpoint, { method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "upsert_memory_entry", arguments: args } }) });
      const body = await response.json() as { result?: { isError?: boolean; content: {text: string}[] } };
      assert(body.result);
      assert.equal(!!body.result.isError, check, JSON.stringify(body));
      if (check) assert.match(body.result.content[0]!.text, /without forwarding the original history/u);
    }
    if ((await markers()).empty === id) return { stopReason: "end_turn" };
    const answer = text.endsWith("排查 ZEBRA_98432 的批次边界") ? sourceSummary : "已收到本轮问题。";
    await client.notify(methods.client.session.update, {
      sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
    });
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "astra-dialogue-")));
  const folder = join(root, "Project folder");
  const dataDir = join(root, "data");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let database: DatabaseSync | undefined;
  const controls = (value: { missing?: string; failMode?: string; empty?: string }) =>
    writeFile(join(root, "controls.json"), JSON.stringify(value));
  try {
    await mkdir(folder);
    const plainFolder = process.argv.includes("--folder");
    if (!plainFolder) {
      const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: folder, windowsHide: true });
      await git("init", "--initial-branch=main", "--template=");
      await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "initial");
    }
    await writeFile(join(root, "calls.jsonl"), "");
    await controls({});
    daemon = await startDaemon(dataDir, 0);
    const api = async <T>(path: string, body?: object, method = body ? "POST" : "GET"): Promise<T> => {
      const response = await fetch(daemon!.url + "/api/" + path, {
        method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await response.text();
      assert(response.ok, method + " " + path + " " + response.status + " " + text);
      return JSON.parse(text) as T;
    };
    const workspace = await api<WorkspaceRecord>("workspaces", { name: "Dialogue", repoRoot: folder });
    if (plainFolder) assert.equal(workspace.defaultBranch, "");
    else assert.equal(workspace.defaultBranch, "main");
    const role = await api<{ id: string }>("roles", {
      handle: "astra", displayName: "Astra", rolePrompt: "Dialogue test",
      acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--peer", root],
    });
    const createRoom = async (title: string) => {
      const room = await api<RoomRecord>("workspaces/" + workspace.id + "/rooms", { title });
      const path = "rooms/" + room.id;
      await api(path, { team: { astraRoleId: role.id, subagentRoleIds: [], maxConcurrency: 1 } }, "PATCH");
      return { id: room.id, path };
    };
    const room = await createRoom("Current oncall");
    database = new DatabaseSync(join(dataDir, "data.sqlite"), { readOnly: true });
    const checkpoint = () => database!.prepare(
      "SELECT json_extract(checkpoint_json, '$.acpSessionId') AS id FROM room_dialogue_sessions WHERE room_id=? AND role_id=?",
    ).get(room.id, role.id)?.id;
    const send = async (path: string, text: string) => {
      const before = (await trace(root)).length;
      const request = await api<RoomEvent>(path + "/messages", { text });
      const deadline = Date.now() + 15_000;
      for (;;) {
        const view = await api<View>(path + "?includeDiff=false");
        if (!view.hasActiveJob) {
          const reply = view.events.find(event => event.kind === "agent_message" && info(event).requestEventId === request.id);
          return { request, reply, view, calls: (await trace(root)).slice(before) };
        }
        assert(Date.now() < deadline, "Timed out waiting for " + text);
        await delay(25);
      }
    };
    const historyReaders = new Set<string>();
    const success = async (path: string, text: string, kind: "new" | "load", mode: Access, source?: number) => {
      const { request, reply, view, calls } = await send(path, text);
      assert(reply && info(reply).stopReason === "end_turn", JSON.stringify(view.events.slice(-4)));
      assert.equal(info(request).directAccess, mode, text);
      assert.equal(info(reply).timing?.resumed, kind === "load", text);
      assert.deepEqual(info(reply).handoff, source === undefined ? undefined : { kind: "matched", sourceEventIds: [source] });
      assert(!view.hasProposal && !view.taskState.organization && !view.taskState.taskSourceEventId);
      const opens = calls.filter(call => call.kind === "new" || call.kind === "load");
      assert.equal(opens.length, 1, text);
      const opening = opens[0]!;
      assert(opening.kind === "new" || opening.kind === "load");
      if (source !== undefined) historyReaders.add(opening.id);
      assert.equal(!!info(reply).externalHistory, historyReaders.has(opening.id), "an ordinary reply may inherit protected history");
      const prompts = calls.filter(call => call.kind === "prompt");
      assert.equal(prompts.length, 1, text);
      const prompt = prompts[0]!;
      assert.deepEqual([opening.kind, opening.cwd, opening.id, prompt.mode], [kind, folder, prompt.id, mode]);
      assert.equal(opening.servers, prompt.servers);
      assert.equal(prompt.servers, source === undefined ? 1 : 0, text);
      assert(prompt.text.endsWith(text), "The submitted prompt must retain the original question");
      assert.equal(prompt.text.includes("<task_handoff>"), source !== undefined);
      if (source !== undefined) assert(prompt.text.includes(sourceSummary));
      return { reply, id: prompt.id, pid: prompt.pid };
    };
    const restart = async () => {
      await daemon!.close();
      daemon = await startDaemon(dataDir, 0);
    };
    const fail = async (text: string) => {
      const { request, reply, view, calls } = await send(room.path, text);
      assert(!reply, "Setup failure unexpectedly sent a prompt");
      assert(view.events.some(event => event.id > request.id && event.kind === "paused" && event.contentText),
        JSON.stringify(view.events.slice(-4)));
      assert(!calls.some(call => call.kind === "new" || call.kind === "prompt"), JSON.stringify(calls));
      return calls;
    };

    const ticket = "oc_" + randomUUID().replaceAll("-", "");
    const firstText = ticket + " 看一下这个oncall问题，我需要\n1、问题背景以及需求是什么？\n" +
      "2、问题卡点在哪以及上次是谁搞的？\n3、可以做POC验证后给我可靠修复答案\n4、其他都可以";
    const first = await success(room.path, firstText, "new", "edit");
    for (const followup of ["新的oncall", "crux‘"]) {
      const next = await success(room.path, followup, "load", "edit");
      assert.deepEqual([next.id, next.pid], [first.id, first.pid]);
    }
    assert.equal(checkpoint(), first.id);
    const initial = (await trace(root)).filter(c => c.kind === "prompt");
    assert.equal(initial.length, 3);
    assert(initial[0]!.kind === "prompt" && initial[0]!.text.endsWith(firstText));
    assert(initial.every(c => c.id === first.id && c.kind === "prompt" && c.servers === 1));

    assert.equal((await success(room.path, preference, "load", "edit")).id, first.id);
    const continued = await success(room.path, "继续刚才的排查", "load", "edit");
    assert.equal(continued.id, first.id);
    const afterAddition = (await trace(root)).at(-1);
    assert(afterAddition?.kind === "prompt" && afterAddition.text.includes("<preference>") && afterAddition.text.includes(preference));
    const other = await createRoom("ZEBRA_98432 的批次排查");
    const original = await success(other.path, "排查 ZEBRA_98432 的批次边界", "new", "edit");
    assert.notEqual(original.id, first.id);
    const { cases } = await api<{ cases: TaskMemory[] }>("memory/cases?workspaceId=" + workspace.id);
    assert(cases.some(item => item.sourceEventId === original.reply.id && item.roomId === other.id));

    await restart();
    const cold = await success(room.path, "接着看当前工单", "load", "edit");
    assert.equal(cold.id, first.id);
    assert.notEqual(cold.pid, first.pid);
    assert.equal(info(cold.reply).timing?.hot, false);
    assert.equal((await success(room.path, "只读：核对当前工单", "load", "readonly")).id, first.id);
    assert.equal((await success(room.path, "回到当前排查", "load", "edit")).id, first.id);
    const historical = await success(room.path, "继续上次的 ZEBRA_98432 任务", "load", "readonly", original.reply.id);
    assert.equal(historical.id, first.id);
    assert.equal((await success(room.path, "新的限制是什么？", "load", "readonly", original.reply.id)).id, first.id);
    for (const followup of ["新的 oncall", "crux", "核对历史资料边界"]) {
      assert.equal((await success(room.path, followup, "load", "edit")).id, first.id);
    }
    assert.equal(checkpoint(), first.id);

    await controls({ failMode: first.id });
    const modeFailure = await fail("只读：检查本轮权限");
    assert(modeFailure.some(call => call.kind === "mode" && call.id === first.id && call.mode === "readonly" && call.rejected));
    assert.equal(checkpoint(), first.id);
    await controls({});
    const warm = await success(room.path, "权限恢复后核对当前数据", "load", "edit");

    await controls({ missing: first.id });
    const hotLoads = (await fail("本轮请核对线程是否可用")).filter(call => call.kind === "load");
    assert(hotLoads.length > 0);
    assert(hotLoads.every(call => call.id === first.id));
    assert.equal(hotLoads[0]!.pid, warm.pid);
    assert.equal(checkpoint(), first.id);
    await restart();
    const coldLoads = (await fail("重启后请核对线程是否可用")).filter(call => call.kind === "load");
    assert(coldLoads.length > 0);
    assert(coldLoads.every(call => call.id === first.id && call.pid !== warm.pid));
    assert.equal(checkpoint(), first.id);

    await api(room.path + "/roles/" + role.id + "/reset-session", {});
    assert.equal(checkpoint(), undefined);
    const reset = await success(room.path, "重置后开始新的排查", "new", "edit");
    assert.notEqual(reset.id, first.id);
    assert.notEqual(reset.id, original.id);
    assert.equal(checkpoint(), reset.id);
    // An empty completion can still mean that the host persisted the complete historical input.
    await controls({ empty: reset.id });
    const empty = await send(room.path, "继续上次的 ZEBRA_98432 任务");
    assert(empty.calls.some(c => c.kind === "prompt" && c.id === reset.id && c.text.includes(sourceSummary)));
    assert(empty.reply && info(empty.reply).stopReason === "empty_reply");
    assert.equal(checkpoint(), reset.id);
    await controls({});
    await api("memory/cases/" + original.reply.id, { roomId: other.id, excluded: true });
    const blocked = await fail("新的问题，核实本轮资料");
    assert(!blocked.some(c => c.kind === "load"), "already-revoked sources must stop before session/load");
    assert.equal(checkpoint(), reset.id);
    await restart();
    assert(!(await fail("重启后再检查")).some(c => c.kind === "load"));
    assert.equal(checkpoint(), reset.id);
    console.log("PASS Astra dialogue identity, handoff and permissions across hot and cold ACP loads, failures, and explicit reset");
  } finally {
    database?.close();
    await daemon?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]!);
else await verify();
