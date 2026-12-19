import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { RoleProfile, CommandSpec } from "../../packages/shared/src/index.js";
import type { WorkContextDelivery, WorkAttemptReceipt, WorkContextSource } from "../../packages/shared/src/work-context.js";
import { Store, type RoomRecord, type RoomEvent } from "../../packages/server/src/storage/store.js";
import { addMainlineConstraints, recordMainlineProposal, recordMainlineReview, reviseMainline } from "../../packages/server/src/runtime/mainline-state.js";
import { extractProposalOptions, resolveProposalOption } from "../../packages/shared/src/index.js";
import { prepareWorkContext } from "../../packages/server/src/runtime/work-context.js";
import { startDaemon } from "../../packages/server/src/index.js";

const run = promisify(execFile);
interface Packet {
  sources: WorkContextSource[];
  attempts: WorkAttemptReceipt[];
  throughEventId: number;
  taskSourceEventId?: number;
  requestEventId?: number;
}
interface View extends RoomRecord { events: RoomEvent[]; hasActiveJob: boolean }
interface Trace { sessionId: string; prompt: string; mode: string; cwd: string }
const promptPacket = (text: string): Packet => JSON.parse(/<work_context>\n[^\n]+\n([^\n]+)\n<\/work_context>/u.exec(text)![1]!);
const eventIds = (packet: Packet) => packet.sources.map(source => source.eventId);

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    assert(Date.now() < deadline, "Context integration did not settle");
    await delay(20);
  }
}

async function fixture(root: string) {
  let sessionId = "";
  let cwd = "";
  let mode = "readonly";
  let mcp = "";
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    sessionId = randomUUID();
    cwd = params.cwd;
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    mcp = server.url;
    return { sessionId, modes: { currentModeId: mode, availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
  }).onRequest(methods.agent.session.setMode, ({ params }) => {
    mode = params.modeId;
    return {};
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const prompt = params.prompt.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    await appendFile(join(root, "prompts.jsonl"), JSON.stringify({ sessionId, prompt, cwd, mode } satisfies Trace) + "\n");
    const packet = promptPacket(prompt);
    assert(packet.sources.length > 0);
    if (prompt.endsWith("fail-before-output")) throw new Error("Controlled provider failure before any output");
    const reply = async (text: string) => client.notify(methods.client.session.update, {
      sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
    const call = async (name: string, args: unknown) => {
      const response = await fetch(mcp, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      const body = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
      return body.result;
    };
    if (prompt.endsWith("hold-context")) {
      await reply("Context received; waiting");
      await until(() => readFile(join(root, "release"), "utf8").catch(() => ""), value => !!value);
    }
    if (prompt.endsWith("@astra read-public-source") || prompt.endsWith("hold-context")) {
      const sourceId = JSON.parse(await readFile(join(root, "source.json"), "utf8")) as number;
      const result = await call("get_memory_source", { event_id: sourceId });
      const text = result.content.map(block => block.text).join("");
      if (prompt.endsWith("hold-context")) {
        assert.equal(result.isError, true);
        assert(text.includes("newer than this turn"));
        const found = await call("search_memory", { query: "futureSourceMarker", scope: "workspace", limit: 1 });
        assert.equal(found.isError, undefined);
        assert.deepEqual(JSON.parse(found.content[0]!.text), []);
        const itemId = Number(await readFile(join(root, "future-item"), "utf8"));
        assert.equal((await call("read_memory_section", { item_id: itemId })).isError, true);
      } else {
        assert(!text.includes("private thought"));
        assert(text.includes("Source public answer"));
        const foreignId = Number(await readFile(join(root, "foreign-source"), "utf8"));
        assert.equal((await call("get_memory_source", { event_id: foreignId })).isError, true);
        const found = await call("search_memory", { query: "foreignSourceMarker", scope: "workspace", limit: 10 });
        assert(found.content[0]!.text.includes(String(foreignId)));
        assert.equal((await call("get_memory_source", { event_id: foreignId })).isError, undefined);
      }
    }
    await reply("Context receipt verified");
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

function bindRoom(store: Store, room: RoomRecord, requestEventId: number, sourceEventIds: number[] = []): RoomRecord {
  const updated: RoomRecord = { ...room, taskState: { ...room.taskState, taskSourceEventId: requestEventId,
    organization: { flowVersion: 9, request: "go", phase: "done", nodes: [], revisionCount: 0, sourceEventIds,
      assignment: { goal: "稳定目录主会话续接、双工作树隔离和恢复验证", background: "修复超时并维护原有历史", constraints: [], preferences: "" } } } };
  store.rooms.updateRoom(updated);
  return updated;
}

function verifyMainline(store: Store, room: RoomRecord, roleId: string) {
  const options = extractProposalOptions("方案 A：补监控；方案 B：新建分支")!;
  assert.deepEqual(options.map(o => o.label), ["补监控", "新建分支"]);
  const multiline = extractProposalOptions("A. 补打点\n  - 从 feat/uv 新建分支 feat/fix\n  - 覆盖六项\nB. 全局升级")!;
  assert.equal(multiline[0]?.detail, "补打点\n- 从 feat/uv 新建分支 feat/fix\n- 覆盖六项");
  assert.equal(resolveProposalOption([{id:"B",label:"A: 前端"}, ...options.slice(0, 1)], "A").option?.id, "A");
  const payload = { options: options.map(o => ({ ...o, detail: "x".repeat(16000) })), selectedOptionId: "B" };
  const propose = () => store.roomEvents.appendEvent(room, { kind: "work_proposed", actorType: "agent", actorId: roleId,
    contentText: "长".repeat(1000), payload });
  const first = propose();
  const initial = recordMainlineProposal(undefined, first, payload).mainline;
  assert.equal(initial.proposal?.selectedOptionId, undefined);
  assert(!JSON.stringify(initial).includes("xxxx"));
  const review = { stage: "proposal_review", proposalEventId: first.id, roleId, verdict: "disagree" as const, differences: ["只验证了旧版"] };
  const event = store.roomEvents.appendEvent(room, { kind: "work_audit", actorType: "system", actorId: "daemon", contentText: "复核", payload: review });
  const reviewed = recordMainlineReview(initial, event, review, roleId).mainline;
  assert.equal(reviewed.reviews.length, 1);
  const next = propose();
  const current = recordMainlineProposal(reviewed, next, payload).mainline;
  assert.equal(current.reviews.length, 0);
  room.taskState.mainline = current;
  const { sources } = promptPacket(prepareWorkContext(store, room, {
    throughEventId: next.id, sourceEventIds: [first.id, event.id, next.id],
  }).prompt);
  const old = sources.find(s => s.eventId === first.id)!;
  assert(old.truncated && Buffer.byteLength(old.text) <= 2048 && !old.text.includes("�"));
  assert.equal(old.proposal?.options?.length, 2);
  const historical = sources.find(s => s.eventId === event.id)!.review!;
  assert.equal(historical.roleId, roleId);
  assert.equal(historical.status, "superseded");
  current.constraints = addMainlineConstraints(current, ["暂不推送", "排除 UV"], first.id);
  const revised = addMainlineConstraints(current, ["把排除 UV 改为覆盖 UV"], next.id);
  assert.deepEqual(revised.map(item => item.text), ["暂不推送", "覆盖 UV"]);
  assert.equal(revised[1]?.replaces, first.id);
  const changed = reviseMainline({ ...current, constraints: revised }, "@astra 把目标改为补齐下载验证", next.id);
  assert.equal(changed.goal?.title, "补齐下载验证");
  assert.deepEqual(changed.constraints, revised);
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-context-")));
  const repo = join(root, "repo");
  const data = join(root, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let store: Store | undefined;
  try {
    await mkdir(repo);
    await run("git", ["init", "--initial-branch=main", "--template="], { cwd: repo });
    await run("git", ["config", "user.name", "Harness"], { cwd: repo });
    await run("git", ["config", "user.email", "context@example.invalid"], { cwd: repo });
    await writeFile(join(repo, "source.txt"), "Original worktree");
    await run("git", ["add", "--all"], { cwd: repo });
    await run("git", ["-c", "commit.gpgsign=false", "commit", "-m", "Context baseline"], { cwd: repo });
    daemon = await startDaemon(data, 0);
    async function api<T>(path: string, expected = 200, method = "GET", body?: unknown): Promise<T> {
      const response = await fetch(daemon!.url + "/api" + path, { method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const value = await response.json();
      assert.equal(response.status, expected, JSON.stringify(value));
      return value as T;
    }
    const workspace = await api<{ id: string }>("/workspaces", 201, "POST", { name: "Context fixture", repoRoot: repo });
    const roles = [];
    for (const handle of ["neon", "astra", "worker"]) roles.push(await api<RoleProfile>("/roles", 201, "POST", {
      handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", root],
    }));
    const [neon, astra, worker] = roles as [RoleProfile, RoleProfile, RoleProfile];
    const roomCreated = await api<View>(`/workspaces/${workspace.id}/rooms`, 201, "POST", { title: "Context Mine" });
    const foreign = await api<View>(`/workspaces/${workspace.id}/rooms`, 201, "POST", { title: "Other room" });
    const path = `/rooms/${roomCreated.id}`;
    await api(path, 200, "PATCH", { team: { neonRoleId: neon.id, astraRoleId: astra.id, subagentRoleIds: [worker.id], maxConcurrency: 2 } });
    store = new Store(join(data, "data.sqlite"));
    let room = store.rooms.getRoom(roomCreated.id)!;
    const human = (text: string, payload?: unknown) => store!.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: text, payload });
    const message = (text: string, payload: unknown, roleId = astra.id) => store!.roomEvents.appendEvent(room, { kind: "agent_message", actorType: "agent", actorId: roleId, contentText: text, payload });
    const system = (kind: "test_result" | "decision_requested" | "agent_artifact" | "briefing", text: string, payload: unknown) =>
      store!.roomEvents.appendEvent(room, { kind, actorType: "system", actorId: "daemon", contentText: text, payload });
    verifyMainline(store, foreign, neon.id);
    const independent = store.roomEvents.appendEvent(store.rooms.getRoom(foreign.id)!, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "foreignSourceMarker 双工作树" });
    store.memory.indexMemory({ workspaceId: room.workspaceId, roomId: foreign.id, sourceEventId: independent.id,
      sourceKind: "conclusion", title: "Known foreign source", rawText: independent.contentText! });
    await writeFile(join(root, "foreign-source"), String(independent.id));
    const old = human("必须采用双工作树，stable 的使用不能被开发干扰");
    const archive = human("主会话要能连续工作，每个角色的完整历史可回查");
    for (let i = 0; i < 43; i++) human("Unrelated filler " + i);
    const proposal = message("第三波增加稳定目录和可续接会话，修复仍在产出时的超时", { turnId: "proposal" });
    const go = human("go");
    room = bindRoom(store, store.rooms.getRoom(room.id)!, go.id, [proposal.id]);
    const initial = prepareWorkContext(store, room, { throughEventId: go.id, requestEventId: go.id });
    const initialPacket = promptPacket(initial.prompt);
    assert(eventIds(initialPacket).includes(old.id), "FTS must recover the older double-worktree constraint");
    assert(eventIds(initialPacket).includes(go.id));
    assert(!initial.prompt.includes("foreignSourceMarker"));
    assert(initial.delivery.inputBytes <= 25 * 1024);
    assert(store.roomEvents.recallContext(room.id, go.id, "双工作树").some(event => event.id === old.id));
    assert(!store.roomEvents.contextHistory(room.id, go.id, [independent.id]).some(event => event.id === independent.id));

    const nodeId = randomUUID();
    function reply(turnId: string, stopReason: "timeout" | "end_turn") {
      store!.workers.startWorkerAttempt(room, worker.id, { nodeId, turnId, startedAt: Date.now() });
      store!.workers.finishWorkerAttempt(turnId, stopReason === "timeout" ? "timeout" : "completed", 30);
      return message("Worker public conclusion", { turnId, nodeId, requestEventId: go.id, stopReason,
        activity: { thought: "private thought", tool: ["private command"] } }, worker.id);
    }
    const first = reply("first-timeout", "timeout");
    const second = reply("second-completed", "end_turn");
    const test: CommandSpec = { command: process.execPath, args: ["--version"] };
    const beforeTest = system("test_result", "version one tested", { nodeId, turnId: "second-completed", taskSourceEventId: go.id,
      command: test, code: 0, tree: "before-tree", timedOut: false });
    store.workers.recordWorkerTest("second-completed", { command: test, tree: "before-tree", exitCode: 0, timedOut: false });
    system("agent_artifact", "produced", { nodeId, turnId: "second-completed", taskSourceEventId: go.id, commit: "before-commit" });
    const card = system("decision_requested", "归档后是只读还是自动恢复？", {
      id: "archive-choice", kind: "functional", question: "归档后是只读还是自动恢复？",
      options: [{ id: "read", label: "只读" }, { id: "restore", label: "恢复" }],
    });
    const answer = human("采用只读归档", { cardId: "archive-choice", optionId: "read", text: "采用只读归档" });
    const third = reply("third-completed", "end_turn");
    const afterTest = system("test_result", "version two tested", { nodeId, turnId: "third-completed", taskSourceEventId: go.id,
      command: test, code: 0, tree: "after-tree", timedOut: false });
    store.workers.recordWorkerTest("third-completed", { command: test, tree: "after-tree", exitCode: 0, timedOut: false });
    const oldCut = store.roomEvents.taskAttemptReceipts(room.id, go.id, second.id);
    assert(oldCut.every(receipt => receipt.verification.state === "unknown"), "Mutable worker rows must not reveal future verification");
    const before = store.roomEvents.taskAttemptReceipts(room.id, go.id, card.id);
    assert.equal(before.find(receipt => receipt.replyEventId === first.id)!.verification.state, "unknown");
    assert.equal(before.find(receipt => receipt.replyEventId === second.id)!.verification.eventId, beforeTest.id);
    assert(!before.some(receipt => receipt.replyEventId === third.id));
    const all = store.roomEvents.taskAttemptReceipts(room.id, go.id, afterTest.id);
    assert.deepEqual(all.filter(receipt => receipt.verification.state === "recorded").map(receipt => receipt.verification.tree), ["before-tree", "after-tree"]);
    const beforeDecision = promptPacket(prepareWorkContext(store, room, { throughEventId: card.id, requestEventId: go.id }).prompt);
    assert(!eventIds(beforeDecision).includes(answer.id));
    assert(!JSON.stringify(beforeDecision).includes("采用只读归档"));
    assert(!JSON.stringify(beforeDecision).includes("private thought"));
    const afterDecision = promptPacket(prepareWorkContext(store, room, { throughEventId: afterTest.id, requestEventId: go.id }).prompt);
    assert(eventIds(afterDecision).includes(answer.id));

    const legacyNode = randomUUID();
    store.workers.startWorkerAttempt(room, worker.id, { nodeId: legacyNode, turnId: "legacy", startedAt: Date.now() });
    store.workers.finishWorkerAttempt("legacy", "completed", 3);
    const legacy = message("Legacy reply", { turnId: "legacy", nodeId: legacyNode, requestEventId: go.id, stopReason: "end_turn" }, worker.id);
    const legacyTest = system("test_result", "legacy unique test", { nodeId: legacyNode, taskSourceEventId: go.id, command: test, tree: "legacy-tree", code: 0 });
    store.workers.recordWorkerTest("legacy", { command: test, tree: "legacy-tree", exitCode: 0, timedOut: false });
    assert.equal(store.roomEvents.taskAttemptReceipts(room.id, go.id, legacyTest.id).find(item => item.replyEventId === legacy.id)!.verification.eventId, legacyTest.id);
    const duplicate = system("test_result", "legacy ambiguous test", { nodeId: legacyNode, taskSourceEventId: go.id, command: test, tree: "legacy-tree", code: 0 });
    assert.equal(store.roomEvents.taskAttemptReceipts(room.id, go.id, duplicate.id).find(item => item.replyEventId === legacy.id)!.verification.state, "unknown");
    assert.equal(store.roomEvents.taskAttemptReceipts(foreign.id, go.id, duplicate.id).length, 0);
    const scopedVerification = system("test_result", "Exact accepted contract", { taskSourceEventId: go.id,
      command: test, tree: "contract-tree", acceptanceRevision: 2, code: 0 });
    assert.equal(store.roomEvents.workVerificationEvent(room.id, go.id, "contract-tree", 2, test)?.id, scopedVerification.id);
    assert.equal(store.roomEvents.workVerificationEvent(room.id, go.id, "contract-tree", 1, test), undefined);
    assert.equal(store.roomEvents.workVerificationEvent(room.id, go.id, "contract-tree", 2, test, scopedVerification.id - 1), undefined);
    assert.equal(store.roomEvents.workVerificationEvent(foreign.id, go.id, "contract-tree", 2, test), undefined);
    assert.equal(store.roomEvents.workVerificationEvent(room.id, go.id, "contract-tree", 2, { command: test.command, args: ["other"] }), undefined);

    const malicious = message("Source public answer", { turnId: "source", activity: { thought: "private thought" } });
    await writeFile(join(root, "source.json"), String(malicious.id));
    room = bindRoom(store, room, go.id, [proposal.id, old.id, archive.id]);
    room.taskState.organization!.materialEventIds = [answer.id];
    room.taskState.organization!.engineering = { stage: "communicate", acceptance: ["Match the recorded tree"], acceptanceRevision: 4 };
    store.rooms.updateRoom(room);
    const sessionId = "main-session-stays-bound";
    store.sessions.putRoomRoleSession({ roomId: room.id, roleId: astra.id, acpSessionId: sessionId, cwd: repo,
      profileVersion: astra.profileVersion, routingContext: "astra-routing-v1", sessionStatus: "idle", updatedAt: Date.now() });
    store.close();
    store = undefined;
    await daemon.close();
    daemon = await startDaemon(data, 0);
    const beforeRequest = await api<View>(path);
    const ask = await api<RoomEvent>(path + "/messages", 202, "POST", { text: "@worker hold-context" });
    await until(() => readFile(join(root, "prompts.jsonl"), "utf8").catch(() => ""), text => text.includes("hold-context"));
    await api(path + "/messages", 202, "POST", { text: "@astra read-public-source" });
    const during = await until(() => api<View>(path), value => value.events.some(event => event.kind === "agent_message" &&
      (event.payload as { requestEventId?: number }).requestEventId !== ask.id &&
      event.contentText === "Context receipt verified"));
    assert(during.hasActiveJob, "The held role turn should continue during the side reply");
    store = new Store(join(data, "data.sqlite"));
    const future = store.roomEvents.appendEvent(store.rooms.getRoom(room.id)!, { kind: "human_message", actorType: "human", actorId: "operator",
      contentText: "futureSourceMarker was written after the held prompt started" });
    const futureItem = store.memory.indexMemory({ workspaceId: room.workspaceId, roomId: room.id,
      sourceEventId: future.id, sourceKind: "conclusion", title: "Later memory", rawText: future.contentText! });
    await writeFile(join(root, "future-item"), String(futureItem));
    store.close();
    store = undefined;
    await writeFile(join(root, "source.json"), String(future.id));
    await writeFile(join(root, "release"), "resume");
    const done = await until(() => api<View>(path), value => !value.hasActiveJob);
    const events = done.events.filter(event => event.kind === "agent_message" && (event.payload as { contextDelivery?: WorkContextDelivery }).contextDelivery);
    assert.equal(events.length, 2);
    for (const event of events) {
      const delivery = (event.payload as { contextDelivery: WorkContextDelivery }).contextDelivery;
      assert((delivery.promptTextBytes ?? 0) > delivery.inputBytes);
      assert.equal(delivery.state, "provided");
      assert.equal(delivery.taskSourceEventId, go.id);
      assert.equal(delivery.acceptanceRevision, 4);
      assert(delivery.eventIds.includes(old.id));
      assert(delivery.eventIds.includes(answer.id));
      assert(delivery.throughEventId < event.id);
      if ((event.payload as { requestEventId: number }).requestEventId !== ask.id) {
        assert(delivery.expandedEventIds?.includes(independent.id));
        assert(delivery.expandedEventIds?.includes(malicious.id));
      }
      assert(!delivery.expandedEventIds?.includes(future.id));
      const prepared = done.events.find(entry => entry.kind === "context_prepared" &&
        (entry.payload as { turnId?: string }).turnId === (event.payload as { turnId: string }).turnId)!;
      assert(prepared && prepared.contentText === undefined);
    }
    assert.equal(done.taskState.mandateEpoch, beforeRequest.taskState.mandateEpoch);
    store = new Store(join(data, "data.sqlite"));
    assert.equal(store.sessions.getRoomRoleSession(room.id, astra.id)?.acpSessionId, sessionId);
    assert.equal(await readFile(join(repo, "source.txt"), "utf8"), "Original worktree");
    const traces = (await readFile(join(root, "prompts.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line) as Trace);
    assert.equal(new Set(traces.map(trace => trace.sessionId)).size, 2);
    for (const trace of traces) {
      const packet = promptPacket(trace.prompt);
      assert(packet.sources.some(source => source.eventId === old.id));
      assert(packet.attempts.some(receipt => receipt.turnId === "first-timeout" && receipt.verification.state === "unknown"));
      assert(!trace.prompt.includes("private thought"));
    }
    const failure = await api<RoomEvent>(path + "/messages", 202, "POST", { text: "@astra fail-before-output" });
    const failed = await until(() => api<View>(path), value => !value.hasActiveJob);
    const unknown = failed.events.findLast(event => event.kind === "agent_message" && event.actorId === astra.id)!;
    assert.equal((unknown.payload as {requestEventId: number}).requestEventId, failure.id);
    const unknownDelivery = (unknown.payload as { contextDelivery: WorkContextDelivery }).contextDelivery;
    assert.equal(unknownDelivery.state, "unconfirmed");
    assert(failed.events.some(event => event.kind === "context_prepared" &&
      (event.payload as { turnId: string }).turnId === (unknown.payload as { turnId: string }).turnId));
    console.log("V9 context passed: bounded FTS recall, room/cutoff isolation, per-turn test binding, ambiguous legacy downgrade, real ACP cold/parallel direct turns and persisted delivery receipts.");
  } finally {
    store?.close();
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!);
else await verify();
