import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord } from "../../packages/server/src/storage/store.js";
import type { RoomConversationRouting } from "../../packages/shared/src/index.js";

type Step = { name: string; outcome: "ok" | "cancel" | "hold" };
type Attempt = Step & { handle: string; mode: string; prompt: string };
type Room = RoomRecord & RoomConversationRouting & { hasActiveJob: boolean; events: RoomEvent[] };
const anchor = "CHECKPOINT-91：核对上轮审计和已经验证的依据";
const partial = "PARTIAL-27：本地候选已核对，远端状态尚未核实";
const foreground = "FRONTIER-38：继续核对时发现的第二条线索";

async function peer(handle: string, control: string) {
  const modes = { currentModeId: "readonly", availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] };
  let mode = "readonly";
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true }, loadSession: true },
  })).onRequest(methods.agent.session.new, () => ({ sessionId: randomUUID(), modes }))
    .onRequest(methods.agent.session.load, () => ({ modes }))
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const step: Step = JSON.parse(await readFile(join(control, "step"), "utf8"));
      const prompt = params.prompt.map(b => b.type === "text" ? b.text : "").join("\n");
      await appendFile(join(control, "attempts"), JSON.stringify({ ...step, handle, mode, prompt } satisfies Attempt) + "\n");
      if (step.outcome === "hold") {
        const until = Date.now() + 15000;
        while (!await readFile(join(control, "release"), "utf8").catch(() => "")) {
          assert(Date.now() < until, "Hold fixture timed out"); await delay(25);
        }
      }
      const text = step.name === "anchor" ? partial : step.name === "short" ? foreground : step.name + " reply";
      await client.notify(methods.client.session.update, { sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
      return { stopReason: step.outcome === "cancel" ? "cancelled" : "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, label: string) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    assert(Date.now() < deadline, label); await delay(25);
  }
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mh-v9-addressed-resume-")));
  const repo = join(root, "repo"), data = join(root, "data");
  const git = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: repo, windowsHide: true })).stdout.trim();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  async function api<T>(path: string, method = "GET", body?: unknown, expected = 200) {
    const response = await fetch(daemon!.url + "/api" + path, { method, headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.text();
    assert.equal(response.status, expected, path + ": " + result);
    return JSON.parse(result) as T;
  }
  const step = (name: string, outcome: Step["outcome"]) => writeFile(join(root, "step"), JSON.stringify({ name, outcome }));
  const attempts = async (): Promise<Attempt[]> => (await readFile(join(root, "attempts"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(s => JSON.parse(s));
  const read = (id: string) => api<Room>("/rooms/" + id + "?includeDiff=false");
  const settle = (id: string) => until(() => read(id), r => !r.hasActiveJob, "Room did not settle: " + id);
  const send = (id: string, text: string, extra: Record<string, unknown> = {}) =>
    api<RoomEvent>("/rooms/" + id + "/messages", "POST", { text, ...extra }, 202);
  const resume = (id: string, body?: unknown, status = 202) => api("/rooms/" + id + "/resume", "POST", body, status);
  const roleAttempt = async (name: string, handle: string) => {
    const found = (await attempts()).filter(a => a.name === name);
    assert.deepEqual(found.map(a => a.handle), [handle], name + " should reach exactly one recipient");
    return found[0]!;
  };
  const env = process.env.MYHARNESS_FLOW_VERSION;
  try {
    process.env.MYHARNESS_FLOW_VERSION = "9";
    await mkdir(repo); await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(repo, "checks.md"), "Queue attachment fixture"); await git("add", "--", "checks.md");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial");
    const checkout = async () => [await git("rev-parse", "HEAD"), await git("worktree", "list", "--porcelain"), await git("status", "--porcelain")];
    const initialCheckout = await checkout();
    daemon = await startDaemon(data, 0);
    const ws = await api<{ id: string }>("/workspaces", "POST", { name: "addressing", repoRoot: repo }, 201);
    const ids: Record<string, string> = {};
    for (const handle of ["neon", "astra"]) {
      ids[handle] = (await api<{ id: string }>("/roles", "POST", { handle, displayName: handle, rolePrompt: "",
        acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--peer", handle, root] }, 201)).id;
    }
    const createRoom = (title: string) => api<Room>("/workspaces/" + ws.id + "/rooms", "POST", { title,
      team: { neonRoleId: ids.neon, astraRoleId: ids.astra, subagentRoleIds: [], maxConcurrency: 4 } }, 201);

    const header = await createRoom("Header address");
    await step("header", "ok");
    await send(header.id, "这是 agy 对话 id：fixture-123 @astra\n1、核实当前判断\n2、复核最新 neon 审计");
    const headerDone = await settle(header.id);
    assert.equal(headerDone.taskState.organization, undefined);
    assert.equal(headerDone.conversationRoleId, ids.astra);
    assert.equal((await roleAttempt("header", "astra")).mode, "readonly");

    const room = await createRoom("Paused organization and interrupted consultation");
    await step("main", "cancel");
    const task = await send(room.id, "原主任务由团队接收：请确认报表的范围");
    const paused = await settle(room.id);
    assert.equal(paused.status, "paused");
    assert.equal(paused.taskState.organization?.phase, "neon");
    assert.deepEqual(paused.resumeTarget, { kind:"organization", roleId:ids.neon });
    await roleAttempt("main", "neon");
    const epoch = paused.taskState.mandateEpoch;
    await step("anchor", "cancel");
    const original = await send(room.id, "@astra\n" + anchor);
    const stopped = await settle(room.id);
    assert.deepEqual(stopped.resumeTarget, { kind:"conversation", roleId:ids.astra, requestEventId:original.id });
    assert.equal(stopped.organizationResumeRoleId, ids.neon);
    await step("short", "cancel");
    const short = await send(room.id, "@astra 继续");
    const before = await settle(room.id);
    const shortAttempt = await roleAttempt("short", "astra");
    assert(shortAttempt.prompt.includes(anchor) && shortAttempt.prompt.includes(partial));
    assert.equal(before.taskState.conversation?.anchorEventId, original.id);
    assert.equal(before.taskState.conversation?.requestEventId, short.id);
    const humanIds = before.events.filter(e => e.kind === "human_message").map(e => e.id);

    // Preserve the real ACP evidence; remove only the fields pre-fix V9 rooms never had.
    const priorPort = Number(new URL(daemon.url).port);
    await daemon.close(); daemon = undefined;
    const db = new DatabaseSync(join(data, "data.sqlite"));
    try {
      db.prepare("UPDATE rooms SET task_state_json=json_remove(task_state_json,'$.conversation') WHERE id=?").run(room.id);
      db.prepare("UPDATE events SET payload_json=json_remove(payload_json,'$.recipientRoleId') WHERE room_id=? AND kind='human_message'").run(room.id);
    } finally { db.close(); }
    const fence = createServer();
    await new Promise<void>((resolve,reject) => fence.once("error", reject).listen(priorPort, "127.0.0.1", resolve));
    try { daemon = await startDaemon(data, 0); } finally { await new Promise<void>(resolve => fence.close(() => resolve())); }
    assert.notEqual(Number(new URL(daemon.url).port), priorPort);
    const oldRoom = await read(room.id);
    const expected = { kind:"conversation", roleId:ids.astra, requestEventId:short.id };
    assert.deepEqual(oldRoom.resumeTarget, expected);
    assert.equal(oldRoom.conversationRoleId, ids.astra);
    assert.equal(oldRoom.organizationResumeRoleId, ids.neon);
    assert.equal(oldRoom.hasActiveJob, false);
    const count = (await attempts()).length;
    await resume(room.id, { target:"conversation", requestEventId:original.id }, 409);
    assert.equal((await attempts()).length, count);
    for (const [name, outcome, body] of [
      ["explicit", "cancel", {target:"conversation",requestEventId:short.id}],
      ["default", "ok", {}],
    ] as const) {
      await step(name, outcome);
      await resume(room.id, body);
      const resumed = await settle(room.id);
      const attempt = await roleAttempt(name, "astra");
      assert.equal(attempt.mode, "readonly");
      for (const token of [anchor,partial,foreground,"@astra 继续"]) assert(attempt.prompt.includes(token), name + " lost " + token);
      const reply = resumed.events.findLast(e => e.kind === "agent_message")!;
      assert.equal((reply.payload as {requestEventId:number}).requestEventId, short.id);
      assert.deepEqual(resumed.events.filter(e => e.kind === "human_message").map(e => e.id), humanIds);
      assert.equal(resumed.taskState.mandateEpoch, epoch);
      assert.equal(resumed.taskState.taskSourceEventId, task.id);
      assert.equal(resumed.taskState.worktreePath, paused.taskState.worktreePath);
      assert.equal(resumed.taskState.organization?.phase, "neon");
    }
    await step("plain", "cancel");
    const plain = await send(room.id, "还有哪条证据没有核实？");
    const interruptedAgain = await settle(room.id);
    assert.deepEqual(interruptedAgain.resumeTarget, {kind:"conversation", roleId:ids.astra, requestEventId:plain.id});
    assert((await roleAttempt("plain","astra")).prompt.includes(anchor));
    await step("resume-team", "ok");
    await resume(room.id, {target:"organization"});
    const finish = await settle(room.id);
    await roleAttempt("resume-team","neon");
    assert.equal(finish.taskState.organization?.phase, "done");
    assert.equal(finish.conversationRoleId, undefined);

    const formal = await createRoom("Formal engineering work");
    await step("formal", "cancel");
    const formalSource = await send(formal.id, "@astra 检查现有方案", {mode:"work"});
    const formalPaused = await settle(formal.id);
    assert.deepEqual(formalPaused.resumeTarget, {kind:"organization",roleId:ids.astra});
    await step("resume-formal", "cancel");
    await resume(formal.id, {});
    const formalResumed = await settle(formal.id);
    assert.equal(formalResumed.taskState.taskSourceEventId, formalSource.id);
    assert((await roleAttempt("resume-formal","astra")).prompt.includes("检查现有方案"));

    const busy = await createRoom("Changing recipient with accepted queued question");
    await step("held", "hold");
    await send(busy.id,"@astra 等候独立资料");
    await until(attempts, turns => turns.some(t => t.name === "held"), "First consultation did not start");
    const queued = await api<{queued:boolean}>("/rooms/" + busy.id + "/messages","POST",{text:"排队时收件人是 Astra",
      fileReferences:[{source:"repo",path:"checks.md"}]},202);
    assert.equal(queued.queued, true);
    await step("switch", "ok");
    await send(busy.id,"@neon 换回和你聊天");
    await until(() => read(busy.id), r => r.events.some(e => e.contentText === "switch reply"), "Neon did not answer independently");
    await roleAttempt("switch","neon");
    await step("dequeued", "ok");
    await writeFile(join(root, "release"), "continue");
    await until(() => read(busy.id), r => !r.hasActiveJob && r.events.some(e => e.contentText === "dequeued reply"), "Queued turn did not finish");
    const delivered = (await roleAttempt("dequeued","astra")).prompt;
    assert(delivered.includes("排队时收件人是 Astra") && delivered.includes("checks.md"));
    assert.equal((await read(busy.id)).conversationRoleId, ids.neon);
    // Read snapshots may stay pooled until daemon shutdown; no formal branch may be created by these resumes.
    await daemon.close(); daemon = undefined;
    assert.deepEqual(await checkout(), initialCheckout);
    console.log("PASS V9 header address, sticky and queued recipient, legacy cold continuation with exact evidence, explicit task owner and formal Astra resume");
  } finally {
    await daemon?.close(); await rm(root,{recursive:true,force:true});
    if (env === undefined) delete process.env.MYHARNESS_FLOW_VERSION; else process.env.MYHARNESS_FLOW_VERSION = env;
  }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]!, process.argv[4]!); else await verify();
