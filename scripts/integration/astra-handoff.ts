import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { HandoffReceipt, HandoffView, RoleProfile, RoomEvent, TaskMemory } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Handoffs } from "../../packages/server/src/runtime/handoff.js";
import { Recall } from "../../packages/server/src/runtime/recall.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { seedHandoffReplay } from "./fixtures/handoff-replay.js";

type Attempt = { sessionId: string; prompt: string; mode: string; servers: number; resumed: boolean };
async function peer(log?: string) {
  const modes = { currentModeId: "edit", availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] };
  let mode = "edit", servers = 0, resumed = false;
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true }, loadSession: true },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    servers = params.mcpServers.length;
    resumed = false;
    return { sessionId: randomUUID(), modes };
  }).onRequest(methods.agent.session.load, ({ params }) => {
    servers = params.mcpServers.length;
    resumed = true;
    return { modes };
  }).onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.map(b => b.type === "text" ? b.text : "").join("\n");
      if (log) await appendFile(log, JSON.stringify({ sessionId: params.sessionId, prompt, mode, servers, resumed } satisfies Attempt) + "\n");
      const handoff = prompt.includes("<task_handoff>");
      if (handoff) {
        assert.equal(mode, "readonly");
        assert.equal(servers, 0);
        assert(!resumed);
        if (process.env.MYHARNESS_HANDOFF_TEST_DELAY_MS) await delay(Number(process.env.MYHARNESS_HANDOFF_TEST_DELAY_MS));
      }
      const text = handoff ? "已核对所选任务，请查看原始依据。" :
        "结论：当前讨论仍需核查。根因：窗口按秒截断。失败尝试：延长刷新间隔。复用建议：保留原始时间戳。下一步：在两个时区核对结果。";
      await client.notify(methods.client.session.update, {
sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }
});
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

type View = RoomRecord & { events: RoomEvent[]; hasActiveJob: boolean; hasProposal: boolean };
type Page = { cases: TaskMemory[]; beforeId?: number };
type Payload = {
  handoff?: HandoffReceipt; externalHistory?: boolean; directAccess?: string; requestEventId?: number;
  stopReason?: string; contextDelivery?: { inputBytes: number; handoffBytes: number; promptTextBytes: number };
};
const data = (e: RoomEvent) => e.payload as Payload;

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "astra-handoff-")));
  const log = join(root, "attempts.jsonl");
  const role: RoleProfile = {
id: randomUUID(), handle: "astra", displayName: "Astra", defaultAccess: "discuss", profileVersion: 1,
    rolePrompt: "", acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--peer", log]
};
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let audit: DatabaseSync | undefined;
  try {
    const { dataDir, cases } = await seedHandoffReplay(root, role);
    const dbPath = join(dataDir, "data.sqlite");
    const seed = new Store(dbPath);
    const other = { ...role, id: randomUUID(), handle: "helper" };
    seed.roles.putRole(other);
    const testCase = (id: string) => cases.find(c => c.task.id === id)!;
    const search = testCase("search-latency"), decision = testCase("old-process"), choice = testCase("dialogue-restart");
    const external = testCase("warm-tools");
    const original = seed.rooms.getRoom(search.sourceRoomId)!;
    const foreign = seed.rooms.getRoom(external.roomId)!;
    const cwd = seed.workspaces.getWorkspace(original.workspaceId)!.repoRoot;
    const blank = (template: RoomRecord = original) => {
      const id = randomUUID();
      const room: RoomRecord = {
id, workspaceId: template.workspaceId, title: "新会话", status: "idle", updatedAt: Date.now(), createdAt: Date.now(),
        taskState: { roomId: id, team: { ...template.taskState.team!, subagentRoleIds: [other.id] }, mandateEpoch: 1, inboxGroup: "idle" }
};
      seed.rooms.createRoom(room);
      return room;
    };
    const local = blank(foreign), named = blank(foreign), unrelated = blank(), ordinary = blank(), second = blank(foreign);
    const question = blank(foreign), separate = blank(), short = blank(), repeated = blank(), privateRoom = blank(foreign);
    const missedHistory = blank(foreign), ambiguousHistory = blank(), responsibility = blank(), dateReference = blank(), shortQuestion = blank();
    const legacy = blank();
    const user = (text: string, payload: object = {}) => seed.roomEvents.appendEvent(legacy, {
kind: "human_message", actorType: "human", actorId: "operator",
      contentText: text, payload: { directAccess: "edit", ...payload }
});
    const reply = (requestEventId: number, text: string, payload: object = {}) => seed.roomEvents.appendEvent(legacy, {
kind: "agent_message", actorType: "agent",
      actorId: role.id, contentText: text, payload: { requestEventId, sideDiscussion: true, leadReply: true, stopReason: "end_turn", ...payload }
});
    const info = "根因：窗口时间戳误截断，造成批次偏差。下一步：比较两处原始数据和区间。";
    for (const text of ["不要记录本次任务，检查历史窗口。", "密码=FAKE-HIDDEN-KEY", "以后回答先给结论。"]) reply(user(text).id, info);
    for (const payload of [{ stopReason: "cancelled" }, { leadReply: false }, { audience: "progress" }, { instanceId: "worker" }, { externalHistory: true }, { toolRecovery: {} }]) {
      reply(user("排查窗口").id, info, payload);
    }
    reply(user("只读核对，不作任何更改。", { directAccess: "readonly" }).id, info);
    reply(user("检查窗口").id, "你好");
    const noSave = user("仅用于本轮，不要保存窗口方案。");
    const plan = seed.roomEvents.appendEvent(legacy, {
kind: "work_proposed", actorType: "agent", actorId: role.id, contentText: "拒收计划标记",
      payload: { requestEventId: noSave.id, sourceEventIds: [noSave.id] }
});
    const go = user("go", { proposalEventId: plan.id, sourceEventIds: [plan.id, noSave.id] });
    const result = (taskSourceEventId: number, refs: number[]) => seed.roomEvents.appendEvent(legacy, {
kind: "technical_result", actorType: "system", actorId: "daemon",
      contentText: "拒收方案执行结果", payload: { taskSourceEventId, kind: "diagnosis", summary: "拒收方案执行结果", limitations: [], evidenceEventIds: refs }
});
    result(go.id, [plan.id]);
    for (const mode of ["steer", "supplement"]) {
      const request = user("排查分区范围");
      seed.roomEvents.appendEvent(legacy, {
kind: "work_progress", actorType: "system", actorId: "daemon", contentText: "已有一部分结果",
        payload: { taskSourceEventId: request.id, stage: "implement" }
});
      user("新的条件".repeat(60) + "不要保存这个任务。", { mode, taskSourceEventId: request.id });
      result(request.id, [request.id]);
    }
    const incorrect = user("核验不一致的测试记录");
    const binding = { taskSourceEventId: incorrect.id, acceptanceRevision: 2 };
    const system = { actorType: "system", actorId: "daemon" } as const;
    const verification = seed.roomEvents.appendEvent(legacy, { ...system, kind: "test_result", payload: { ...binding, tree: "correct", code: 0 } });
    for (const delta of [{ acceptanceRevision: 1 }, { taskSourceEventId: go.id }, { verdict: "revise" }, { snapshot: { worktreeTree: "other" } }]) {
      const snapshot = { worktreeTree: "correct" };
      const review = seed.roomEvents.appendEvent(legacy, { ...system, kind: "work_audit", payload: { ...binding, snapshot, verdict: "pass", ...delta } });
      seed.roomEvents.appendEvent(legacy, {
...system, kind: "technical_result", payload: {
...binding, kind: "change", summary: "错误的验收", commit: "old",
          snapshot, evidenceEventIds: [verification.id, review.id]
}
});
    }
    seed.close();
    // 从尚无任务索引的旧库升级。历史已存在，启动不能重新请求模型或改变原房间。
    const oldDb = new DatabaseSync(dbPath);
    oldDb.exec("DROP TRIGGER task_memory_event; DROP TRIGGER task_memory_title; DROP TABLE task_memory_pending; DROP TABLE task_memories; DROP TABLE task_memory_fts;");
    oldDb.close();
    daemon = await startDaemon(dataDir, 0);
    const db = audit = new DatabaseSync(dbPath, { readOnly: true });
    async function api<T>(path: string, body?: object, status?: number, method = body ? "POST" : "GET") {
      const res = await fetch(daemon!.url + "/api/" + path, {
method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(10_000)
});
      const value = await res.json();
      assert(status ? res.status === status : res.ok, path + " " + res.status + " " + JSON.stringify(value).slice(0, 360));
      return value as T;
    }
    const read = (id: string) => api<View>("rooms/" + id + "?includeDiff=false");
    const view = (id: string, replyId: number) => api<HandoffView>("rooms/" + id + "/handoff?replyId=" + replyId);
    const list = (id: string, rest = "") => api<Page>("memory/cases?workspaceId=" + id + rest);
    const first = await list(original.workspaceId, "&limit=2");
    assert.equal(first.cases.length, 2);
    assert.equal(first.cases[1]!.sourceEventId, first.beforeId);
    const next = await list(original.workspaceId, "&limit=2&beforeId=" + first.beforeId);
    assert.equal(next.cases.length, 1);
    assert.equal(next.beforeId, undefined);
    assert(!db.prepare("SELECT 1 FROM task_memories WHERE room_id=?").get(legacy.id));
    assert.equal(db.prepare("SELECT count(*) AS n FROM task_memories").get()!.n, 10);
    assert(!db.prepare("SELECT * FROM task_memory_pending").get());
    await api("memory/cases?workspaceId=" + original.workspaceId + "&limit=51", undefined, 400);
    await api("memory/cases?workspaceId=" + original.workspaceId + "&beforeId=-1", undefined, 400);
    await api("rooms/" + search.roomId + "/handoff?replyId=0", undefined, 400);
    const attempts = async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line) as Attempt);
    const post = (id: string, body: object, status?: number) => api<RoomEvent>("rooms/" + id + "/messages", body, status);
    async function send(id: string, text: string, extra: object = {}) {
      const request = await post(id, { text, ...extra });
      for (let i = 0; i < 600; i++) {
        await delay(25);
        const room = await read(id);
        if (room.hasActiveJob) continue;
        const response = room.events.find(e => e.kind === "agent_message" && data(e).requestEventId === request.id);
        assert(response, JSON.stringify(room.events.slice(-2)));
        assert.equal(data(response).stopReason, "end_turn", JSON.stringify(room.events.slice(-2)));
        const attempt = (await attempts()).find(a => a.prompt.includes('"requestEventId":' + request.id + ',')) ?? (await attempts()).at(-1)!;
        return { request, response, room, attempt, receipt: data(response).handoff };
      }
      throw new Error("ACP timeout");
    }
    const refs = new Map<string, number>();
    const boundSessions = new Set<string>();
    for (const { task, roomId, sourceRoomId, sourceEventId } of cases) {
      const before = await read(sourceRoomId);
      const { request, response, room, attempt, receipt } = await send(roomId, task.query);
      assert.equal(data(request).directAccess, "readonly", task.id);
      assert.equal(attempt.mode, "readonly");
      assert.equal(attempt.servers, 0);
      assert(!attempt.resumed && !boundSessions.has(attempt.sessionId));
      boundSessions.add(attempt.sessionId);
      assert(receipt && data(response).externalHistory);
      const candidates = task.expect.action === "clarify" ? cases.filter(c => c.task.title === task.title && c.task.workspace === task.workspace) : [];
      assert.equal(receipt.kind, candidates.length ? "ambiguous" : "matched", task.id);
      assert.deepEqual(receipt.sourceEventIds.toSorted(), candidates.length ? candidates.map(c => c.sourceEventId).toSorted() : [sourceEventId]);
      const handoff = await view(roomId, response.id);
      assert.equal(handoff.kind, receipt.kind);
      const item = handoff.cases.find(t => t.sourceEventId === sourceEventId)!;
      assert(item && item.status === task.status && item.roomId === sourceRoomId);
      assert.equal(item.version, task.changed ? "changed" : task.otherWorkspace ? "other-workspace" : task.status === "verified" ? "same" : "unverified");
      assert.equal(item.corrections[0], task.history[2]!.text);
      assert(item.progress?.includes(task.history[1]!.text));
      const encoded = attempt.prompt.match(/<task_handoff>\n([^\n]+)\n<\/task_handoff>/u)![1]!;
      assert.equal(data(response).contextDelivery?.handoffBytes, Buffer.byteLength(encoded));
      // 确定性 peer 不支持原生 system prompt，ACP 适配层另加了角色前缀。
      assert.equal(data(response).contextDelivery?.promptTextBytes, Buffer.byteLength(attempt.prompt.slice(attempt.prompt.indexOf("<pinned_task_state>"))));
      assert.equal(data(response).contextDelivery?.inputBytes! >= Buffer.byteLength(encoded), true);
      assert.equal(encoded.includes(item.summary), !candidates.length);
      const sentCase = JSON.parse(encoded).cases.find((c: TaskMemory) => c.sourceEventId === sourceEventId);
      assert(!("evidence" in sentCase));
      if (!candidates.length) assert.deepEqual(sentCase.evidenceTypes, item.evidence.map(e => e.label));
      assert(!attempt.prompt.includes(task.source[0]!.commit));
      assert.deepEqual(data(room.events.find(e => e.kind === "context_prepared")!).handoff, receipt);
      assert(!JSON.stringify(room.events).includes(task.history[1]!.text));
      assert(!room.hasProposal && !room.taskState.organization && !room.taskState.taskSourceEventId && !room.taskState.worktreePath);
      assert.deepEqual(room.events.map(e => e.kind), ["human_message", "context_prepared", "agent_message"]);
      assert.equal((await read(sourceRoomId)).events.length, before.events.length);
      assert.equal(db.prepare("SELECT 1 FROM room_dialogue_sessions WHERE room_id=?").get(room.id), undefined);
      refs.set(task.id, response.id);
    }
    assert.equal((await attempts()).length, cases.length);
    assert.equal((await view(search.roomId, refs.get(decision.task.id)!)).kind, "stale");
    const select = {
text: "只读接手我选中的任务", recipientRoleId: role.id, requestId: "select-original",
      handoff: { replyEventId: refs.get(choice.task.id)!, sourceEventId: choice.sourceEventId }
};
    await post(choice.roomId, { ...select, mode: "work" }, 400);
    await post(choice.roomId, { ...select, recipientRoleId: other.id }, 409);
    await post(choice.roomId, { ...select, handoff: { ...select.handoff, sourceEventId: search.sourceEventId } }, 409);
    await post(search.roomId, select, 409);
    await post(choice.roomId, { ...select, handoff: { ...select.handoff, extra: true } }, 400);
    const chosen = await send(choice.roomId, select.text, select);
    assert.equal(chosen.receipt?.kind, "matched");
    assert(chosen.attempt.prompt.includes(choice.task.history[3]!.text));
    assert.equal((await post(choice.roomId, select)).id, chosen.request.id);
    await post(choice.roomId, { ...select, requestId: "select-again" }, 409);
    await post(choice.roomId, { ...select, handoff: { ...select.handoff, sourceEventId: search.sourceEventId } }, 409);
    assert.equal((await attempts()).length, cases.length + 1);
    const more = await send(choice.roomId, "那下一步具体怎么核对？");
    assert.deepEqual(more.receipt, chosen.receipt);
    assert.notEqual(more.attempt.sessionId, chosen.attempt.sessionId);
    const goAgain = await send(choice.roomId, "go");
    assert.equal(goAgain.attempt.mode, "readonly");
    assert(!goAgain.room.hasProposal && !goAgain.room.taskState.organization);
    const hidden = await send(choice.roomId, "@helper 请概括我们当前的讨论");
    assert(!hidden.receipt && !hidden.attempt.prompt.includes(choice.task.history[3]!.text));
    assert(!hidden.attempt.prompt.includes(chosen.response.contentText!));
    const ordinaryAnswer = await send(ordinary.id, "检查两个时区的对账窗口，分析批次偏差");
    assert.equal(ordinaryAnswer.attempt.mode, "edit");
    assert.equal(ordinaryAnswer.receipt, undefined);
    const learned = (await list(ordinary.workspaceId)).cases.find(t => t.taskEventId === ordinaryAnswer.request.id)!;
    assert.equal(learned.status, "discussed");
    assert.equal(learned.cause, "窗口按秒截断");
    assert.deepEqual(learned.attempts, ["延长刷新间隔"]);
    assert.equal(learned.reuse, "保留原始时间戳");
    assert.equal(learned.next, "在两个时区核对结果");
    const hit = await send(named.id, "@astra，继续昨天的对账窗口排查");
    assert.deepEqual(hit.receipt?.sourceEventIds, [learned.sourceEventId]);
    assert.equal((await view(named.id, hit.response.id)).cases[0]?.version, "other-workspace");
    const restricted = await send(local.id, "只看当前项目，继续核对对账窗口");
    assert.equal(restricted.receipt?.kind, "missing");
    assert(!restricted.attempt.prompt.includes(learned.cause));
    const clarify = await send(local.id, "再查查对账窗口的记录");
    assert.equal(clarify.receipt?.kind, "missing");
    assert(!clarify.attempt.prompt.includes(learned.cause));
    const expanded = await send(local.id, "可以跨项目检索对账窗口");
    assert.equal(expanded.receipt?.kind, "matched");
    assert(expanded.attempt.prompt.includes(learned.cause));
    const failed = await send(question.id, "继续之前的 ZEBRA_X9897 任务");
    assert.equal(failed.receipt?.kind, "missing");
    const narrowed = await send(question.id, "跨房搜索定位");
    assert.deepEqual(narrowed.receipt?.sourceEventIds, [search.sourceEventId]);
    const suggest = await send(repeated.id, "重启恢复，接着上次做");
    assert.equal(suggest.receipt?.kind, "ambiguous");
    const typed = await send(repeated.id, "第二个");
    assert.deepEqual(typed.receipt?.sourceEventIds, [suggest.receipt!.sourceEventIds[1]!]);
    assert.equal((await send(short.id, "继续上次的事")).receipt?.kind, "ambiguous");
    const secret = await send(separate.id, "核对本次账单，password=dummy-credential");
    assert(!(await list(original.workspaceId)).cases.some(c => c.taskEventId === secret.request.id));
    const mark = (excluded: boolean, status?: number, roomId = ordinary.id) => api("memory/cases/" + learned.sourceEventId, { excluded, roomId }, status);
    await mark(true, 409, search.sourceRoomId);
    await mark(true);
    assert.equal((await view(named.id, hit.response.id)).kind, "stale");
    assert.equal((await send(second.id, "接着昨天对账窗口")).receipt?.kind, "missing");
    await mark(false);
    const ignored = await send(privateRoom.id, "不要查历史，只看本会话，继续检查对账窗口");
    assert(!ignored.receipt && !ignored.attempt.prompt.includes(learned.cause));
    const escape = await send(unrelated.id, "继续实现对账窗口，直接改代码。");
    assert.equal(escape.attempt.mode, "edit");
    await api("rooms/" + ordinary.id + "/archive", {});
    await mark(true, 409);
    assert((await view(named.id, hit.response.id)).cases[0]?.archived);
    await api("rooms/" + ordinary.id + "/restore", {});
    const previous = refs.get(search.task.id)!;
    await writeFile(join(cwd, "pending.txt"), "uncommitted");
    assert.equal((await view(search.roomId, previous)).cases[0]?.version, "changed");
    await rm(join(cwd, "pending.txt"));
    assert.equal((await view(search.roomId, previous)).cases[0]?.version, "same");
    await mark(true);
    await daemon.close();
    daemon = await startDaemon(dataDir, 0);
    assert.equal((await view(named.id, hit.response.id)).kind, "stale");
    assert.equal((await view(search.roomId, previous)).cases[0]?.version, "same");
    assert.equal(db.prepare("SELECT count(*) AS n FROM task_memories WHERE task_event_id=?").get(learned.taskEventId)!.n, 1);
    await mark(false);
    await api("rooms/" + ordinary.id, undefined, 200, "DELETE");
    assert.equal((await view(named.id, hit.response.id)).kind, "stale");
    assert(!db.prepare("SELECT rowid FROM task_memory_fts WHERE rowid=?").get(learned.taskEventId));
    assert(!db.prepare("PRAGMA foreign_key_check").get());

    function assertOrdinary(turn: Awaited<ReturnType<typeof send>>) {
      assert.equal(data(turn.request).directAccess, "edit");
      assert(!turn.receipt && !data(turn.response).externalHistory);
      assert.equal(turn.attempt.mode, "edit");
      assert.equal(turn.attempt.servers, 1);
      assert(!turn.attempt.prompt.includes("<task_handoff>"));
      assert(!turn.room.hasProposal && !turn.room.taskState.organization && !turn.room.taskState.taskSourceEventId);
    }
    for (const { room, query, kind, correction } of [
      { room: missedHistory, query: "继续之前的 ZEBRA_X9897 任务", kind: "missing", correction: "新的 oncall" },
      { room: ambiguousHistory, query: "重启恢复，接着上次做", kind: "ambiguous", correction: "不是之前的，单独排查这个新问题" },
    ]) {
      const history = await send(room.id, query);
      assert.equal(history.receipt?.kind, kind);
      assert.equal(history.attempt.mode, "readonly");
      assert.equal(history.attempt.servers, 0);
      const corrected = await send(room.id, correction);
      const project = await send(room.id, "crux");
      const followUp = await send(room.id, "先从告警上下文查起");
      for (const turn of [corrected, project, followUp]) {
        assertOrdinary(turn);
        assert(!turn.attempt.prompt.includes(history.response.contentText!));
        assert.equal(turn.attempt.sessionId, corrected.attempt.sessionId);
      }
      assert.notEqual(corrected.attempt.sessionId, history.attempt.sessionId);
      assert(followUp.room.events.some(event => event.id === history.request.id && event.contentText === query));
    }
    assertOrdinary(await send(responsibility.id, "排查当前告警，上次是谁处理的？"));
    assertOrdinary(await send(unrelated.id, "接着看刚才那个报错"));
    assertOrdinary(await send(shortQuestion.id, "看一下这个 oncall，上次是谁处理的？卡在哪？"));
    assertOrdinary(await send(dateReference.id, "排查当前告警，昨天的日志里有没有同样的错误？"));
    console.log("PASS 10/10 source bindings over fresh ACP sessions, 0 tools or dispatches. Handoff selection, scope, recheck, exclusion, restart and deletion passed.");
  } finally {
    try { await daemon?.close(); } finally { audit?.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  }
}

async function boundaries() {
  const store = new Store(":memory:");
  const recall = new Recall(store, tmpdir()), service = new Handoffs(store, recall);
  const room = (id: string): RoomRecord => ({
id, workspaceId: id, title: "图表导出", status: "idle", createdAt: 1, updatedAt: 1,
    taskState: { roomId: id, mandateEpoch: 1, inboxGroup: "idle", team: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 1 } }
});
  const original = room("previous"), target = room("today");
  const human = { actorId: "operator", actorType: "human", kind: "human_message" } as const;
  const system = { actorId: "daemon", actorType: "system" } as const;
  const ask = async (query = "继续上次图表导出", through = Number.MAX_SAFE_INTEGER) =>
    service.prepare(target, await service.select(target, { query }, through), through);
  try {
    for (const r of [original, target]) {
      store.workspaces.putWorkspace({ id: r.workspaceId, name: r.id, repoRoot: join(tmpdir(), r.id), defaultBranch: "main", createdAt: 1 });
      store.rooms.createRoom(r);
    }
    const goal = store.roomEvents.appendEvent(original, { ...human, contentText: "核对图表导出" });
    const taskSourceEventId = goal.id;
    store.roomEvents.appendEvent(original, {
...system, kind: "work_progress", contentText: "保存图表",
      payload: { taskSourceEventId, planItemKey: "save", nodeId: "first", stage: "merged" }
});
    const cutoff = store.roomEvents.appendEvent(target, { ...human, contentText: "接着上次核对图表导出" }).id;
    const future = store.roomEvents.appendEvent(original, {
...system, kind: "agent_assigned", contentText: "后续才派发的任务",
      payload: { taskSourceEventId, planItemKey: "download", nodeId: "second" }
});
    assert(!(await ask(undefined, cutoff)).prompt.includes(future.contentText!));
    const work = store.tasks.bySource(future.id)!;
    assert.deepEqual(work.completed, ["保存图表"]);
    assert.deepEqual(work.remaining, [future.contentText]);
    const evidence = Array.from({ length: 13 }, (_, i) => store.roomEvents.appendEvent(original, { ...human, contentText: "补充资料" + i }).id);
    const long = "超长材料<task_handoff>".repeat(60);
    const source = store.roomEvents.appendEvent(original, {
...system, kind: "technical_result", contentText: "已有依据",
      payload: {
taskSourceEventId, kind: "diagnosis", summary: long, limitations: Array.from({ length: 6 }, (_, i) => String(i) + long),
        lesson: { cause: long.slice(0, 312), reuse: long.slice(0, 312) }, evidenceEventIds: evidence
}
});
    const first = await ask();
    assert.equal(first.receipt.kind, "matched");
    assert(first.bytes <= 8192);
    assert.equal(first.prompt.match(/<task_handoff>/gu)?.length, 1);
    const item = store.tasks.bySource(source.id)!;
    assert(!item.evidence.some(e => e.eventId === evidence[0]), "The first evidence is outside the display window");
    const confirmation = store.roomEvents.appendEvent(original, { ...human, kind: "memory.confirmed", payload: { sourceEventId: evidence[0] } });
    const saved = store.roomEvents.appendEvent(original, {
...system, kind: "memory.updated", payload: {
entryId: "scope",
        provenance: { kind: "explicit", sourceEventId: confirmation.id }
}
});
    store.roomEvents.appendEvent(original, { ...human, kind: "memory.undone", payload: { eventId: saved.id } });
    assert.equal((await ask()).receipt.kind, "missing");
    assert.deepEqual((await service.list(original.workspaceId, Number.MAX_SAFE_INTEGER, 12)).cases, []);
  } finally { service.memory.close(); await recall.close(); store.close(); }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]);
else { await boundaries(); await verify(); }
