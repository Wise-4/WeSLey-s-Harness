import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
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
import { Store, type RoomEvent, type RoomRecord, type RoomRoleSessionRecord } from "../../packages/server/src/storage/store.js";
import { conversationApproval, dialogueText, parseWorkIntent, requestsReadOnly, type RoomConversationRouting, type RoomDisplayState } from "../../packages/shared/src/index.js";

type Step = { name: string; outcome: "ok" | "cancel" | "hold" };
type Attempt = Step & { handle: string; mode: string; prompt: string; cwd: string; sessionId: string };
type Room = RoomRecord & RoomConversationRouting & { hasActiveJob: boolean; events: RoomEvent[]; sessions: RoomRoleSessionRecord[]; displayState?: RoomDisplayState };
type Frame = { type: string; roomId: string; payload: {status?: string; displayState?: RoomDisplayState} };
const markerFile = "dialogue-note.txt";
const anchor = "CHECKPOINT-91：核对上轮审计和已经验证的依据";
const partial = "PARTIAL-27：本地候选已核对，远端状态尚未核实";
const foreground = "FRONTIER-38：继续核对时发现的第二条线索";

async function peer(handle: string, control: string) {
  const modes = { currentModeId: "readonly", availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] };
  let mode = "readonly", cwd = "", url = "";
  async function call(name: string, args: object) {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const reply = await response.json() as { result?: {isError?:boolean}; error?: unknown };
    assert(response.ok && !reply.error && reply.result && !reply.result.isError, JSON.stringify(reply));
  }
  function openSession(directory: string, servers: ReadonlyArray<{ name: string }>) {
    cwd = directory;
    const mcp = servers[0];
    assert(mcp && "url" in mcp && typeof mcp.url === "string");
    url = mcp.url;
  }
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true }, loadSession: true },
  })).onRequest(methods.agent.session.new, ({params}) => {openSession(params.cwd, params.mcpServers); return { sessionId: randomUUID(), modes };})
    .onRequest(methods.agent.session.load, ({params}) => {openSession(params.cwd, params.mcpServers); return { modes };})
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const step: Step = JSON.parse(await readFile(join(control, "step"), "utf8"));
      const prompt = params.prompt.map(b => b.type === "text" ? b.text : "").join("\n");
      await appendFile(join(control, "attempts"), JSON.stringify({ ...step, handle, mode, prompt, cwd, sessionId:params.sessionId } satisfies Attempt) + "\n");
      let body: string | undefined;
      if (step.name === "prime-main" && handle === "astra") {
        const source = Number(/"requestEventId":(\d+)/u.exec(prompt)?.[1]);
        assert(source); await call("report", {kind:"diagnosis",summary:"Registered workspace is ready.",evidenceEventIds:[source],limitations:[]});
      } else if (step.name === "functional-decision" && handle === "astra") {
        await call("escalate_functional",{question:"Which source should drive this report?",
          options:[{id:"first",label:"First sample"},{id:"second",label:"Second sample"}]});
      } else if (step.name === "resume-team" && handle === "astra") {
        const source = Number(/"requestEventId":(\d+)/u.exec(prompt)?.[1]);
        assert(source); await call("report", {kind:"diagnosis",summary:"Resumed organization is complete.",evidenceEventIds:[source],limitations:[]});
      } else if (["write-held", "lost-write", "reconcile-write", "read-only"].includes(step.name)) {
        const path = join(cwd, markerFile);
        const approved = await client.request(methods.client.session.requestPermission,{sessionId:params.sessionId,
          toolCall:{toolCallId:"edit-marker",kind:"edit",title:"Edit the requested local marker",rawInput:{path}},
          options:[{kind:"allow_once",optionId:"yes",name:"Allow once"},{kind:"reject_once",optionId:"no",name:"Reject once"}]});
        const readOnly = step.name === "reconcile-write" || step.name === "read-only";
        assert.equal(mode,readOnly ? "readonly" : "edit");
        assert.deepEqual(approved.outcome,{outcome:"selected",optionId:readOnly ? "no" : "yes"});
        if (step.name === "read-only") body = "Edit denied";
        else if (step.name === "reconcile-write") body = (await readFile(path,"utf8")).trim();
        else if (step.name === "write-held") await writeFile(path,randomUUID()+"\n");
        else { await appendFile(path,"confirmed-on-disk\n"); process.exit(0); }
      } else if (step.name === "read-marker") {
        assert.equal(mode,"edit"); body = (await readFile(join(cwd, markerFile),"utf8")).trim();
      }
      if (step.name === "anchor" || step.name === "plain") {
        // A settled read has a receipt; cancellation without any evidence must not imply "no writes".
        await readFile(join(cwd,"checks.md"),"utf8");
        await client.notify(methods.client.session.update,{sessionId:params.sessionId,update:{
          sessionUpdate:"tool_call",toolCallId:"observed-read",kind:"read",title:"Read checks.md",status:"completed",
        }});
      }
      if (step.outcome === "hold") {
        const until = Date.now() + 15000;
        while (!await readFile(join(control, "release-" + step.name), "utf8").catch(() => "")) {
          assert(Date.now() < until, "Hold fixture timed out"); await delay(25);
        }
      }
      const text = body ?? (step.name === "anchor" ? partial : step.name === "short" ? foreground : step.name + " reply");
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

async function subscribe(base: string, query: Record<string,string>) {
  const url = new URL("/ws",base); url.protocol = "ws:"; url.search = new URLSearchParams(query).toString();
  const socket = new WebSocket(url), frames: Frame[] = [];
  socket.addEventListener("message",({data}) => frames.push(JSON.parse(String(data)) as Frame));
  await once(socket,"open",{signal:AbortSignal.timeout(5000)});
  return {socket,frames};
}

async function verify() {
  for (const text of ["请只读调查", "@astra 请先只读核实", "请你务必先别改任何文件", "不做任何修改", "请不要改代码，只给出解释",
    "@astra 请帮我只读检查这份 diff", "本次只读审阅", "Read-only review, do not edit files", "@astra Read only analysis",
    "Please do not modify the project", "先看一下，暂时不要修改代码", "检查一下。不要进行任何改动", "@astra：仅做只读检查"]) {
    assert(requestsReadOnly(text), text);
  }
  for (const text of ["请帮我修复只读模式", "Fix read-only mode", "给只读用户加权限", "请修复只读模式", "不需要只读，执行修改", "请修改代码"]) {
    assert.equal(requestsReadOnly(text), false, text);
  }
  for (const [text, handle, target] of [
    ["@Astra:go,目标分支:feat/example", "astra", "feat/example"],
    ["@阿星：按这个方案派人继续，目标工作树：示例", "阿星", "示例"],
    ["@astra\n好，直接按上轮方案推进吧；在工作树 `D:\\Demo Repo`", "astra", "D:\\Demo Repo"],
  ] as const) {
    assert(conversationApproval(dialogueText(text, handle)), text);
    assert.equal(parseWorkIntent(dialogueText(text, handle)).worktree, target);
  }
  for (const text of ["按照路线持续推进吧", "按计划继续推进", "按方案执行", "按上轮方案开始实施", "按照这个思路选择合适的subagent去完成推进"]) {
    assert(conversationApproval(text), text);
  }
  for (const text of ["按计划继续讨论", "要不要按照路线持续推进？", "先不要按方案执行", "按方案执行，先别改代码", "按路线推进\n只读",
    "go，目标工作树：feat/foo\n先等我确认", "go，目标分支：", "执行，目标分支：main？", "go，目标分支 main，别改代码"]) {
    assert.equal(conversationApproval(text), false, text);
    assert.equal(parseWorkIntent(text).worktree, undefined, text);
  }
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
  const opened: WebSocket[] = [];
  try {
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
    async function createRoom(title: string) {
      const room = await api<Room>("/workspaces/" + ws.id + "/rooms", "POST", { title }, 201);
      return api<Room>("/rooms/" + room.id, "PATCH", {
        team: { neonRoleId: ids.neon, astraRoleId: ids.astra, subagentRoleIds: [], maxConcurrency: 4 },
      });
    }

    const investigation = await createRoom("Read-only team conversation");
    await step("team-read-only", "ok");
    await send(investigation.id, "请只读调查这轮验收");
    const consulted = await settle(investigation.id);
    assert.equal((await roleAttempt("team-read-only", "astra")).mode, "readonly");
    assert.equal(consulted.taskState.organization, undefined);
    const inspect = new DatabaseSync(join(data, "data.sqlite"), { readOnly: true });
    try {
      assert.equal(inspect.prepare("SELECT count(*) AS n FROM memory_items WHERE room_id = ?").get(investigation.id)?.n, 0);
    } finally { inspect.close(); }
    await api("/rooms/" + investigation.id + "/messages", "POST", {text:"请不要改代码，只给出解释",mode:"work"}, 409);
    assert.equal((await read(investigation.id)).events.length, consulted.events.length);

    const header = await createRoom("Header address");
    await step("header", "ok");
    await send(header.id, "这是 agy 对话 id：fixture-123 @astra\n1、核实当前判断\n2、复核最新 neon 审计");
    const headerDone = await settle(header.id);
    assert.equal(headerDone.taskState.organization, undefined);
    assert.equal(headerDone.conversationRoleId, ids.astra);
    const editing = await roleAttempt("header", "astra");
    assert.equal(editing.mode, "edit");

    await step("read-only", "hold");
    await send(header.id, "@astra：请只读调查 checks.md，不做任何修改");
    await until(attempts, turns => turns.some(t => t.name === "read-only"), "Read-only consultation did not start");
    const reading = await roleAttempt("read-only", "astra");
    assert.equal(reading.mode, "readonly");
    assert.notEqual(reading.sessionId, editing.sessionId);
    const queuedRead = await api<{queued: boolean}>("/rooms/" + header.id + "/messages", "POST", {text:"@astra:请不要改代码，继续检查"}, 202);
    assert(queuedRead.queued);
    await step("queued-read", "ok");
    await writeFile(join(root, "release-read-only"), "continue");
    const readDone = await until(() => read(header.id), r => !r.hasActiveJob && r.events.some(e => e.contentText === "queued-read reply"), "Queued read did not finish");
    assert(readDone.events.some(e => e.kind === "agent_message" && e.contentText === "Edit denied"));
    const queuedReader = await roleAttempt("queued-read", "astra");
    assert.equal(queuedReader.mode, "readonly");
    assert.equal(queuedReader.sessionId, reading.sessionId);
    await step("back-to-edit", "ok");
    await send(header.id, "请修复只读模式");
    await settle(header.id);
    const nextWriter = await roleAttempt("back-to-edit", "astra");
    assert.equal(nextWriter.mode, "edit");
    assert.notEqual(nextWriter.sessionId, reading.sessionId);
    const picker = await createRoom("Recipient picker");
    const picked = { text: "原文保持不变", recipientRoleId: ids.astra, requestId: randomUUID() };
    await step("picker", "cancel");
    const sent = await send(picker.id, picked.text, picked);
    const pickerPaused = await settle(picker.id);
    assert.equal(sent.contentText, picked.text);
    assert.equal(pickerPaused.resumeTarget?.kind, "conversation");
    assert.equal((await send(picker.id, picked.text, picked)).id, sent.id);
    await api("/rooms/" + picker.id + "/messages", "POST", { ...picked, recipientRoleId: ids.neon }, 409);
    await api("/rooms/" + picker.id + "/messages", "POST", { text: picked.text, recipientRoleId: "removed" }, 400);
    await api("/rooms/" + picker.id, "PATCH", { team: { astraRoleId: ids.astra, subagentRoleIds: [], maxConcurrency: 2 } });
    const solo = await read(picker.id);
    assert.deepEqual(solo.resumeTarget, pickerPaused.resumeTarget, "Switching to a single lead must preserve interrupted direct turns");
    await step("picker-resume", "ok");
    await resume(picker.id, { target:"conversation",requestEventId:sent.id });
    await settle(picker.id);
    await roleAttempt("picker-resume","astra");
    await step("explicit-over-picker", "ok");
    await send(picker.id, "@neon 帮我解释", { recipientRoleId: ids.astra });
    await settle(picker.id);
    await roleAttempt("explicit-over-picker", "neon");

    // One actual primary session and a separate operator-directed writer in the same room.
    const personal = await createRoom("Personal workspace actions");
    await step("prime-main","hold"); await send(personal.id, "@astra 根据本地材料说明现状", {mode:"work"});
    await until(attempts, turns => turns.some(t => t.name === "prime-main"), "Engineering turn did not start");
    const activeEpoch = (await read(personal.id)).taskState.mandateEpoch;
    await api("/rooms/" + personal.id + "/messages", "POST", { text:"@astra 只读检查", mode:"steer", expectedEpoch:activeEpoch }, 409);
    assert.equal((await read(personal.id)).taskState.mandateEpoch, activeEpoch);
    await writeFile(join(root, "release-prime-main"), "continue");
    const diagnosed = await settle(personal.id);
    assert.equal(diagnosed.taskState.organization?.engineering?.result?.kind,"diagnosis");
    await step("background-astra","cancel");
    const background = await send(personal.id,"@astra 由团队处理这项报表需求",{mode:"work"});
    const prior = await settle(personal.id);
    assert.equal((await roleAttempt("background-astra","astra")).mode,"edit");
    assert.equal(prior.status,"paused"); assert.equal(prior.taskState.organization?.phase,"astra");
    const primary = prior.sessions.find(s => s.roleId === ids.astra)?.acpSessionId; assert(primary);
    const rawTask = [prior.taskState.mandateEpoch,background.id,prior.taskState.worktreePath];
    const sub = async (query: Record<string,string>) => {const value = await subscribe(daemon!.url,query); opened.push(value.socket); return value;};
    const roomFeed = await sub({roomId:personal.id}), workspaceFeed = await sub({workspaceId:ws.id});
    const projectRoom = async () => (await api<Room[]>("/workspaces/"+ws.id+"/rooms")).find(r=>r.id===personal.id)!;
    const display = (status:RoomDisplayState["status"],inboxGroup:RoomDisplayState["inboxGroup"]):RoomDisplayState => ({status,inboxGroup,conversationRoleId:ids.astra!});
    const check = async (target: RoomDisplayState, feeds: Array<{frames:Frame[]}>) => {
      const [detail, listed] = await Promise.all([read(personal.id),projectRoom()]);
      for (const view of [detail,listed]) {
        assert.equal(view.status,"paused"); assert.deepEqual(view.displayState,target);
        assert.deepEqual(view.taskState.organization,prior.taskState.organization);
        assert.deepEqual([view.taskState.mandateEpoch,view.taskState.taskSourceEventId,view.taskState.worktreePath],rawTask);
      }
      for (const feed of feeds) {
        const frame = await until(async () => feed.frames.findLast(f => f.roomId === personal.id &&
          (f.type === "room.state_changed" || f.type === "workspace.room_activity")),f => f?.payload.displayState?.status === target.status,
          "No matching WS projection: "+JSON.stringify(target));
        assert.equal(frame!.payload.status,"paused"); assert.deepEqual(frame!.payload.displayState,target);
      }
    };
    await step("write-held","hold"); await send(personal.id,"@astra 请在当前项目写入 "+markerFile);
    const marker = await until(() => readFile(join(repo,markerFile),"utf8").catch(()=>""),Boolean,"No write in the registered checkout");
    const writer = await roleAttempt("write-held","astra");
    await api("/rooms/" + personal.id + "/messages", "POST", { text: "@astra go" }, 409);
    await api("/rooms/" + personal.id + "/messages", "POST", { text: "go", mode: "queue" }, 409);
    assert.equal(writer.mode,"edit"); assert.equal(await realpath(writer.cwd),repo); assert.notEqual(writer.sessionId,primary);
    await check(display("discussing","running"),[roomFeed,workspaceFeed]);
    const fresh = await sub({roomId:personal.id});
    await until(async()=>fresh.frames,f=>f.length>0,"No initial room WS packet");
    assert.deepEqual(fresh.frames[0]!.payload.displayState,display("discussing","running"));
    await writeFile(join(root,"release-write-held"),"done"); await settle(personal.id);
    await check(display("idle","idle"),[roomFeed,workspaceFeed]);
    assert.equal((await read(personal.id)).sessions.find(s=>s.roleId===ids.astra)?.acpSessionId,primary);

    const room = await createRoom("Paused organization and interrupted consultation");
    await step("main", "cancel");
    const task = await send(room.id, "@astra 原主任务由团队接收：请确认报表的范围", { mode: "work" });
    const paused = await settle(room.id);
    assert.equal(paused.status, "paused");
    assert.equal(paused.taskState.organization?.phase, "astra");
    assert.deepEqual(paused.resumeTarget, { kind:"organization", roleId:ids.astra });
    const organizationAttempt = await roleAttempt("main", "astra");
    const epoch = paused.taskState.mandateEpoch;
    await step("anchor", "cancel");
    const original = await send(room.id, "@astra\n" + anchor);
    const stopped = await settle(room.id);
    assert.deepEqual(stopped.resumeTarget, { kind:"conversation", roleId:ids.astra, requestEventId:original.id });
    assert.equal(stopped.organizationResumeRoleId, ids.astra);
    await step("short", "cancel");
    const short = await send(room.id, "@astra 继续");
    const before = await settle(room.id);
    const shortAttempt = await roleAttempt("short", "astra");
    assert(shortAttempt.prompt.includes(anchor) && shortAttempt.prompt.includes(partial));
    assert.equal(before.taskState.conversation?.anchorEventId, original.id);
    assert.equal(before.taskState.conversation?.requestEventId, short.id);
    const humanIds = before.events.filter(e => e.kind === "human_message").map(e => e.id);

    // Reproduce the older readonly-direct storage contract for this room only. The other room retains its real edit receipt.
    for (const socket of opened.splice(0)) socket.close();
    const priorPort = Number(new URL(daemon.url).port);
    await daemon.close(); daemon = undefined;
    const db = new DatabaseSync(join(data, "data.sqlite"));
    try {
      db.prepare("UPDATE events SET payload_json=json_set(payload_json,'$.access','readonly') WHERE room_id=? AND kind='context_prepared' AND json_extract(payload_json,'$.tier')='direct'").run(room.id);
      db.prepare("UPDATE events SET payload_json=json_remove(payload_json,'$.mayHaveWritten') WHERE room_id=? AND kind='agent_message'").run(room.id);
      db.prepare("UPDATE rooms SET task_state_json=json_remove(task_state_json,'$.conversation') WHERE id=?").run(room.id);
      db.prepare("UPDATE events SET payload_json=json_remove(payload_json,'$.recipientRoleId','$.directAccess') WHERE room_id=? AND kind='human_message'").run(room.id);
    } finally { db.close(); }
    const fence = createServer();
    await new Promise<void>((resolve,reject) => fence.once("error", reject).listen(priorPort, "127.0.0.1", resolve));
    try { daemon = await startDaemon(data, 0); } finally { await new Promise<void>(resolve => fence.close(() => resolve())); }
    assert.notEqual(Number(new URL(daemon.url).port), priorPort);
    const cold = await sub({roomId:personal.id}), coldWorkspace = await sub({workspaceId:ws.id});
    await check(display("idle","idle"),[cold]);
    await step("read-marker","ok"); await send(personal.id,"读回上轮留在项目里的文件，原样回复。");
    let reopened = await settle(personal.id);
    assert.equal(reopened.events.findLast(e=>e.kind==="agent_message")?.contentText,marker.trim());
    await check(display("idle","idle"),[cold,coldWorkspace]);
    assert.equal(reopened.sessions.find(s=>s.roleId===ids.astra)?.acpSessionId,primary);
    await step("lost-write","ok"); const lost = await send(personal.id,"给文件追加一行；这是本轮的新操作。");
    reopened = await settle(personal.id);
    assert.deepEqual(reopened.resumeTarget,{kind:"conversation",roleId:ids.astra,requestEventId:lost.id,reconcile:true});
    const onceOnly = marker+"confirmed-on-disk\n";
    assert.equal(await readFile(join(repo,markerFile),"utf8"),onceOnly);
    assert.equal((await attempts()).filter(a=>a.name==="lost-write").length,1);
    await check(display("paused","decision"),[cold,coldWorkspace]);
    const originalHuman = reopened.events.filter(e=>e.kind==="human_message").map(e=>e.id);
    await step("reconcile-write","ok");
    await resume(personal.id,{target:"conversation",requestEventId:lost.id});
    reopened = await settle(personal.id);
    const inspected = await roleAttempt("reconcile-write","astra"); assert.equal(inspected.mode,"readonly");
    assert.equal(await realpath(inspected.cwd),repo);
    assert.equal(reopened.events.findLast(e=>e.kind==="agent_message")?.contentText,onceOnly.trim());
    assert.deepEqual(reopened.events.filter(e=>e.kind==="human_message").map(e=>e.id),originalHuman);
    assert.equal(await readFile(join(repo,markerFile),"utf8"),onceOnly);
    assert.equal(reopened.sessions.find(s=>s.roleId===ids.astra)?.acpSessionId,primary);

    const oldRoom = await read(room.id);
    const expected = { kind:"conversation", roleId:ids.astra, requestEventId:short.id };
    assert.deepEqual(oldRoom.resumeTarget, expected);
    assert.equal(oldRoom.conversationRoleId, ids.astra);
    assert.equal(oldRoom.organizationResumeRoleId, ids.astra);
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
      assert.equal(resumed.taskState.organization?.phase, "astra");
    }
    const defaultAttempt = await roleAttempt("default","astra");
    assert.notEqual(defaultAttempt.sessionId, organizationAttempt.sessionId, "Foreground consultation must not reuse the organization session");
    await step("plain", "cancel");
    const plain = await send(room.id, "只读：还有哪条证据没有核实？");
    const interruptedAgain = await settle(room.id);
    assert.deepEqual(interruptedAgain.resumeTarget, {kind:"conversation", roleId:ids.astra, requestEventId:plain.id});
    const plainAttempt = await roleAttempt("plain","astra");
    assert.equal(plainAttempt.sessionId, defaultAttempt.sessionId);
    assert(!plainAttempt.prompt.includes(anchor));
    assert(plainAttempt.prompt.includes("还有哪条证据没有核实？"));
    await step("resume-team", "ok");
    await resume(room.id, {target:"organization"});
    const finish = await settle(room.id);
    await roleAttempt("resume-team","astra");
    assert.equal(finish.taskState.organization?.phase, "done");
    assert.equal(finish.conversationRoleId, undefined);

    const formal = await createRoom("Formal engineering work");
    await step("formal", "cancel");
    const formalSource = await send(formal.id, "@astra 检查现有方案", {mode:"work"});
    const formalPaused = await settle(formal.id);
    assert.deepEqual(formalPaused.resumeTarget, {kind:"organization",roleId:ids.astra});
    await step("multiline", "ok");
    await send(formal.id, "@astra：go，目标工作树：feat/foo\n先等我确认");
    const discussed = await settle(formal.id);
    assert.equal(discussed.taskState.mandateEpoch, formalPaused.taskState.mandateEpoch);
    assert.deepEqual(discussed.taskState.organization, formalPaused.taskState.organization);
    assert((await roleAttempt("multiline", "astra")).prompt.includes("先等我确认"));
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
    await writeFile(join(root, "release-held"), "continue");
    await until(() => read(busy.id), r => !r.hasActiveJob && r.events.some(e => e.contentText === "dequeued reply"), "Queued turn did not finish");
    const deliveredTurn = await roleAttempt("dequeued","astra");
    assert.equal(deliveredTurn.mode,"edit");
    const delivered = deliveredTurn.prompt;
    assert(delivered.includes("排队时收件人是 Astra") && delivered.includes("checks.md"));
    assert.equal((await read(busy.id)).conversationRoleId, ids.neon);
    const choice = await createRoom("Real product decision remains reachable");
    await step("functional-decision","ok"); await send(choice.id,"@astra 请我决定报告数据源",{mode:"work"});
    const decision = (await settle(choice.id)).taskState.organization?.decision; assert(decision);
    await step("decision-side","ok"); await send(choice.id,"@astra 继续讨论背景");
    const pending = await settle(choice.id);
    assert.equal(pending.status,"awaiting_approval");
    assert.equal(pending.taskState.organization?.decision?.id,decision.id);
    assert.equal(pending.displayState?.inboxGroup,"decision","An actual pending decision must stay in its inbox");
    // This isolated persisted state reproduces the process-verification gate without leaving an orphan OS process.
    const local = new Store(join(data,"data.sqlite"));
    try {
      const stored = local.rooms.getRoom(choice.id)!;
      local.rooms.updateRoom({...stored,status:"needs_check",taskState:{...stored.taskState,
        processCheck:{status:"awaiting_approval",recoveryId:randomUUID(),pauseReason:"Fixture: pending process verification"}}});
    } finally {local.close();}
    const gated = await read(choice.id); assert.equal(gated.status,"needs_check"); assert.equal(gated.displayState,undefined);
    assert.equal(gated.taskState.organization?.decision?.id,decision.id);
    const gatedList = await api<Room[]>("/workspaces/"+ws.id+"/rooms");
    assert.equal(gatedList.find(r=>r.id===choice.id)?.displayState,undefined);
    const gatedFeed = await sub({roomId:choice.id});
    const gates = await until(async()=>gatedFeed.frames,f=>f.length>0,"No process-check WS snapshot");
    assert.equal(gates[0]!.payload.status,"needs_check"); assert.equal(gates[0]!.payload.displayState,undefined);
    const oldQueueRoom = await createRoom("A pre-upgrade queued consultation");
    // The only change in the real checkout is the explicitly requested untracked file.
    for (const socket of opened.splice(0)) socket.close();
    await daemon.close(); daemon = undefined;
    assert.deepEqual(await checkout(), [initialCheckout[0],initialCheckout[1],"?? "+markerFile]);
    const saved = new Store(join(data,"data.sqlite"));
    try {
      for (const [text, kind, roleId, access] of [
        ["@astra Inspect the original evidence", "direct", ids.astra!, undefined],
        ["只读检查 checks.md", "neon", ids.neon!, undefined],
        ["@astra 请只读检查", "direct", ids.astra!, "edit"],
        ["@astra 修改说明", "direct", ids.astra!, "edit"],
      ] as const) {
        saved.queue.enqueueMessage(oldQueueRoom.id, {id:randomUUID(),text,roleIds:[roleId],createdAt:Date.now()},
          JSON.stringify({ text, mode:kind === "neon" || access ? "queue" : undefined, queuedRoute:{kind,roleId},
            ...(kind === "direct" && {queuedConversation:{selected:null,access}}) }), 0);
      }
    } finally { saved.close(); }
    // 迁移后的第二条旧 Neon 排队必须保留显式 queue 屏障与只读收件人，避免在首条回合结束前抢跑。
    const migrated = new Store(join(data, "data.sqlite"));
    migrated.close();
    const queueDb = new DatabaseSync(join(data, "data.sqlite"), { readOnly: true });
    try {
      const migratedQueue = queueDb.prepare("SELECT input_json AS inputJson FROM room_message_queue WHERE room_id = ? ORDER BY position").all(oldQueueRoom.id);
      assert.equal(migratedQueue.length, 4);
      const neonQueue = JSON.parse(String(migratedQueue[1]?.inputJson)) as {
        mode?: string;
        queuedRoute?: { kind?: string; roleId?: string };
        queuedConversation?: { access?: string };
      };
      assert.equal(neonQueue.mode, "queue");
      assert.deepEqual(neonQueue.queuedRoute, { kind: "direct", roleId: ids.neon });
      assert.equal(neonQueue.queuedConversation?.access, "readonly");
    } finally { queueDb.close(); }
    await step("legacy-queued","ok");
    daemon = await startDaemon(data,0);
    const upgraded = await until(()=>read(oldQueueRoom.id),r=>!r.hasActiveJob&&r.events.filter(e=>e.contentText==="legacy-queued reply").length===4,
      "Legacy queued questions did not settle");
    assert.equal(upgraded.taskState.organization, undefined);
    assert.equal(upgraded.conversationRoleId, ids.astra, "A legacy Neon queue item must not reclaim dialogue focus");
    assert.deepEqual((await attempts()).filter(a=>a.name==="legacy-queued").map(a=>[a.handle,a.mode]),
      [["astra","readonly"],["neon","readonly"],["astra","readonly"],["astra","edit"]]);
    console.log("PASS V9 editable direct ACP, interrupted writer reconciliation, GET/list/WS foreground status, durable legacy resume, queued recipient and actual primary session isolation");
  } finally {
    for (const socket of opened) socket.close();
    await daemon?.close(); await rm(root,{recursive:true,force:true});
  }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]!, process.argv[4]!); else await verify();
