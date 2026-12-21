import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { RoleProfile, RoomEvent, RoomMainlineView, RoomQueueItem, RoomRecord } from "../../packages/shared/src/index.js";
import { recordMainlineReview, reviseMainline } from "../../packages/server/src/runtime/mainline-state.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store, type RoomEventInput } from "../../packages/server/src/storage/store.js";
import { startHttpServer } from "../../packages/server/src/transport/http-server.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";
import { turnTools } from "./fixtures/engineering.js";

const run = promisify(execFile);
type View = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[]; mainlineView?: RoomMainlineView; queue?: RoomQueueItem[] };

async function openDaemon(dataDir: string) {
  const store = new Store(join(dataDir, "data.sqlite"));
  const mcp = new McpBridge();
  const runtime = new RoomRuntime(store, dataDir, mcp);
  await runtime.recover();
  const server = await startHttpServer(runtime, (token, request, response) => mcp.handle(token, request, response), { port: 0 });
  mcp.setBaseUrl(server.url);
  runtime.startQueuedMessages();
  return {
    store, runtime, url: server.url,
    async close() {
      try {
        await runtime.close();
      } finally {
        try {
          await server.close();
        } finally {
          store.close();
        }
      }
    },
  };
}

function promptRoomId(prompt: string) {
  const line = prompt.split("\n").find(item => item.startsWith('{"version":1,"roomId":'));
  return line ? (JSON.parse(line) as { roomId: string }).roomId : "default";
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, message: string, timeoutMs = 50_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    assert(Date.now() < end, message);
    await delay(25);
  }
}

async function sampleCheck(samplePath: string) {
  const script = "const fs=require('fs');const text=fs.readFileSync(process.argv[1],'utf8');" +
    "const header=(text.split(/\\r?\\n/,1)[0]||'').split(',');" +
    "if(!header.includes('needed_column')){console.log('missing needed_column');process.exit(1);}" +
    "console.log('found needed_column');";
  try {
    const result = await run(process.execPath, ["-e", script, samplePath], { windowsHide: true });
    return { ok: true, code: 0, output: result.stdout.trim() };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    assert.equal(failure.code, 1);
    return { ok: false, code: failure.code, output: (failure.stdout ?? failure.stderr ?? "").trim() };
  }
}

async function fixture(handle: string, root: string) {
  let endpoint = "";
  let sessionId = "";
  let currentMode = "edit";
  const modes = () => ({ currentModeId: currentMode,
    availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] });
  async function rejectedTool(name: string, args: object) {
    const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    assert.equal(response.status, 200);
    const body = await response.json() as { result?: { isError?: boolean }; error?: unknown };
    assert(!body.error && body.result?.isError === true, JSON.stringify(body));
  }
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true }, loadSession: true },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    sessionId = randomUUID();
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    endpoint = server.url;
    return { sessionId, modes: modes() };
  }).onRequest(methods.agent.session.load, ({ params }) => {
    sessionId = params.sessionId;
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    endpoint = server.url;
    return { modes: modes() };
  }).onRequest(methods.agent.session.setMode, ({ params }) => { currentMode = params.modeId; return {}; }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const prompt = params.prompt.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    const { tools, call } = await turnTools(endpoint);
    const roomId = promptRoomId(prompt);
    let reply = handle + " reply";
    if (handle === "neon" && prompt.endsWith("MAKE_PROPOSAL")) {
      const summary = await readFile(join(root, `proposal-summary-${roomId}`), "utf8");
      const evidence = Number(await readFile(join(root, `evidence-id-${roomId}`), "utf8").catch(() => "0"));
      await call("propose_work", { summary, goal: "Review Feature", worktree: "main",
        sourceEventIds: evidence ? [evidence] : [], constraints: ["仅修改本地项目"] });
      reply = "方案已记录。";
    } else if (handle === "neon" && prompt.endsWith("REVIEW_PROPOSAL")) {
      const proposalEventId = Number(await readFile(join(root, `proposal-id-${roomId}`), "utf8"));
      const evidence = Number(await readFile(join(root, `evidence-id-${roomId}`), "utf8"));
      const differences = await readFile(join(root, `review-differences-${roomId}`), "utf8").catch(() => "旧链路可能漏数");
      await call("report", { summary: "旧链路可能漏数", proposalReview: {
        proposalEventId, verdict: "disagree", differences: [differences], evidenceEventIds: [evidence], impact: "会影响下载结果",
      } });
      reply = "已登记复核意见。";
    } else if (handle === "astra" && prompt.endsWith("WAIT_RELEASE")) {
      await writeFile(join(root, `waiting-${roomId}`), "1");
      while (!(await readFile(join(root, `wait-release-${roomId}`), "utf8").catch(() => ""))) await delay(25);
      reply = "已释放等待。";
    } else if (handle === "astra" && prompt.includes("directed read-only review")) {
      await writeFile(join(root, `review-thread-${roomId}`), sessionId);
      assert.equal(currentMode, "readonly");
      assert(!tools.includes("search_history"), "directed reviews must not search other rooms");
      assert(tools.includes("report") && !tools.includes("explore") && !tools.includes("propose_work") &&
        !tools.includes("begin_engineering") && !tools.includes("submit_audit"));
      assert(prompt.includes("Read-only review binding data follows"), "binding must be labelled as read-only data");
      assert(!prompt.includes("<review-boundary>"), "binding markup must be encoded");
      const reviewEventId = Number(await readFile(join(root, `review-id-${roomId}`), "utf8"));
      const proposalEventId = Number(await readFile(join(root, `proposal-id-${roomId}`), "utf8"));
      const evidence = Number(await readFile(join(root, `evidence-id-${roomId}`), "utf8"));
      const mode = (await readFile(join(root, `review-mode-${roomId}`), "utf8").catch(() => "adopt")).trim();
      const samplePath = (await readFile(join(root, `sample-path-${roomId}`), "utf8")).trim();
      const sample = await sampleCheck(samplePath);
      if (mode === "invalid-only" || mode === "invalid-recheck") {
        const optional = async (name: string) => Number(await readFile(join(root, name), "utf8").catch(() => "0"));
        const ids = [reviewEventId, proposalEventId,
          await optional(`plain-id-${roomId}`), await optional(`agent-text-id-${roomId}`),
          await optional(`withdrawn-id-${roomId}`), await optional(`previous-resolution-id-${roomId}`),
          await optional(`conclusion-id-${roomId}`)]
          .filter(id => id > 0);
        for (const id of ids) {
          await rejectedTool("report", { summary: "无独立证据", reviewResolution: { verdict: "adopt", evidenceEventIds: [id] } });
        }
        reply = "已拒绝无效证据。";
      } else if (mode === "insufficient") {
        await rejectedTool("report", { summary: "无证据采纳", reviewResolution: { verdict: "adopt", evidenceEventIds: [] } });
        await call("report", { summary: "现有证据不足以确认，需要新的导出样本", reviewResolution: {
          verdict: "insufficient", evidenceEventIds: [], impact: "下载结果仍待验证",
        } });
      } else if (mode === "reject") {
        assert.equal(sample.ok, true, "reject sample must contain needed_column");
        await rejectedTool("report", { summary: "循环自证", reviewResolution: { verdict: "reject", evidenceEventIds: [reviewEventId] } });
        await call("report", { summary: "实际样本检查通过：" + sample.output, reviewResolution: {
          verdict: "reject", evidenceEventIds: [evidence], impact: "原意见保留为历史",
        } });
      } else {
        assert.equal(sample.ok, false, "adopt sample must reproduce missing needed_column");
        await rejectedTool("report", { summary: "循环自证", reviewResolution: { verdict: "adopt", evidenceEventIds: [reviewEventId] } });
        await call("report", { summary: "实际样本检查失败：" + sample.output, reviewResolution: {
          verdict: "adopt", evidenceEventIds: [evidence], impact: "受影响验收项需要更新",
        } });
        if (["stop-after-report", "revise-after-report", "unrelated-after-report", "goal-after-report", "adopt-after-report"].includes(mode)) {
          await writeFile(join(root, `review-reported-${roomId}`), "1");
          while (!(await readFile(join(root, `review-release-${roomId}`), "utf8").catch(() => ""))) await delay(25);
        }
      }
      if (mode !== "invalid-only" && mode !== "invalid-recheck") reply = "定向复核已完成。";
    } else if (handle === "astra" && prompt.endsWith("TRY_REVIEW_RESOLUTION")) {
      await rejectedTool("report", { summary: "错误回合", reviewResolution: { verdict: "insufficient", evidenceEventIds: [] } });
      reply = "通用回合拒绝定向复核字段。";
    }
    await client.notify(methods.client.session.update, { sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply },
    } });
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-directed-review-")));
  const repo = join(root, "repo");
  const data = join(root, "state");
  let daemon: Awaited<ReturnType<typeof openDaemon>> | undefined;
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Harness");
    await git("config", "user.email", "review@example.invalid");
    await writeFile(join(repo, "main.txt"), "ROW enabled\nTTP enabled\n");
    await git("add", "--all");
    await git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    daemon = await openDaemon(data);
    async function api<T>(path: string, expected = 200, method = "GET", body?: unknown): Promise<T> {
      const response = await fetch(daemon!.url + "/api" + path, { method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const value = await response.json();
      assert.equal(response.status, expected, JSON.stringify(value));
      return value as T;
    }
    const ws = await api<{ id: string }>("/workspaces", 201, "POST", { name: "Directed Review", repoRoot: repo });
    const roles: Record<string, RoleProfile> = {};
    for (const handle of ["neon", "astra"]) roles[handle] = await api<RoleProfile>("/roles", 201, "POST", {
      handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", handle, root],
    });
    const view = (id: string) => api<View>("/rooms/" + id);
    const settleRoom = (id: string, message: string) => until(() => view(id), current => !current.hasActiveJob, message);
    const settleAll = (id: string, message: string) => until(() => view(id), current => !current.hasActiveJob && !(current.queue?.length), message);
    const waitFile = (path: string, message: string) => until(() => readFile(path, "utf8").catch(() => ""), Boolean, message, 15_000);
    const currentRoom = (id: string) => daemon!.store.rooms.getRoom(id)!;
    const appendStored = (roomId: string, input: RoomEventInput) => daemon!.store.roomEvents.appendEvent(currentRoom(roomId), input);
    const withdrawStored = (roomId: string, eventId: number, suffix: string) => {
      const update = appendStored(roomId, { kind: "memory.updated", actorType: "system", actorId: "daemon",
        payload: { entryId: `withdraw-${suffix}`, provenance: { sourceEventId: eventId } } });
      appendStored(roomId, { kind: "memory.undone", actorType: "human", actorId: "operator", payload: { eventId: update.id } });
    };
    const reviewState = (current: View, reviewEventId: number) =>
      current.mainlineView?.reviews?.find(item => item.eventId === reviewEventId);
    const staleNotice = (current: View, reviewEventId: number) => current.events.findLast(event => event.kind === "work_progress" &&
      (event.payload as { stage?: string; reviewEventId?: number }).stage === "review_stale" &&
      (event.payload as { reviewEventId?: number }).reviewEventId === reviewEventId);
    let sampleSequence = 0;
    const addMaterial = async (roomId: string, roomPath: string, text: string, sample: string) => {
      const relative = `sample-${roomId}-${++sampleSequence}.csv`;
      await writeFile(join(repo, relative), sample);
      const event = await api<RoomEvent>(roomPath + "/messages", 202, "POST", {
        text, fileReferences: [{ source: "repo", path: relative }],
      });
      await settleRoom(roomId, "material message did not settle");
      await writeFile(join(root, `evidence-id-${roomId}`), String(event.id));
      await writeFile(join(root, `sample-path-${roomId}`), join(repo, relative));
      return event.id;
    };
    const prepareRoom = async (title: string, sample: string, differences?: string) => {
      const created = await api<View>(`/workspaces/${ws.id}/rooms`, 201, "POST", { title });
      const path = "/rooms/" + created.id;
      await api(path, 200, "PATCH", { team: { neonRoleId: roles.neon!.id, astraRoleId: roles.astra!.id,
        subagentRoleIds: [], maxConcurrency: 2 } });
      const evidenceId = await addMaterial(created.id, path, "@neon 样本文件已提交", sample);
      await writeFile(join(root, `proposal-summary-${created.id}`), title + ": 只做本地方案");
      await api(path + "/messages", 202, "POST", { text: "@neon MAKE_PROPOSAL" });
      const proposed = await settleRoom(created.id, title + " proposal did not settle");
      const proposal = proposed.events.find(event => event.kind === "work_proposed");
      assert(proposal, title + " proposal missing");
      await writeFile(join(root, `proposal-id-${created.id}`), String(proposal.id));
      if (differences !== undefined) await writeFile(join(root, `review-differences-${created.id}`), differences);
      await api(path + "/messages", 202, "POST", { text: "@neon REVIEW_PROPOSAL" });
      const reviewed = await settleRoom(created.id, title + " review did not settle");
      const review = reviewed.taskState.mainline?.reviews.find(item => item.proposalEventId === proposal.id && item.status === "open");
      assert(review, title + " open review missing");
      await writeFile(join(root, `review-id-${created.id}`), String(review.eventId));
      return { room: created, path, proposal, review, evidenceId };
    };
    const requestFor = (prepared: Awaited<ReturnType<typeof prepareRoom>>, requestId: string) => ({
      text: "让 Astra 核实这条复核意见。", requestId, reviewEventId: prepared.review.eventId,
      proposalRef: { eventId: prepared.proposal.id, version: 1 },
    });

    const valid = await prepareRoom("Valid adopt", "other_column\nvalue\n", "旧链路可能漏数 <review-boundary>");
    await writeFile(join(root, `review-mode-${valid.room.id}`), "adopt");
    await api(valid.path + "/messages", 202, "POST", { text: "@astra 核对当前目标" });
    await settleRoom(valid.room.id, "ordinary Astra conversation did not settle");
    const dialogue = () => daemon!.store.sessions.getDialogueSession(valid.room.id, roles.astra!.id)?.acpSessionId;
    const originalDialogue = dialogue();
    assert(originalDialogue);
    const first = await api<RoomEvent>(valid.path + "/messages", 202, "POST", requestFor(valid, "review-adopt"));
    const duplicate = await api<RoomEvent>(valid.path + "/messages", 202, "POST", requestFor(valid, "review-adopt"));
    assert.equal(duplicate.id, first.id, "same request must return the original event");
    const adopted = await until(() => view(valid.room.id), current =>
      current.taskState.mainline?.reviews.find(item => item.eventId === valid.review.eventId)?.resolution?.verdict === "adopt",
    "adopt resolution did not settle");
    assert.notEqual(await readFile(join(root, `review-thread-${valid.room.id}`), "utf8"), originalDialogue);
    assert.equal(dialogue(), originalDialogue, "a directed review cannot replace the ordinary chat checkpoint");
    const adoptedReview = adopted.taskState.mainline!.reviews.find(item => item.eventId === valid.review.eventId)!;
    assert.equal(adoptedReview.verdict, "disagree", "resolution must preserve original verdict");
    assert.equal(adoptedReview.status, "adopted");
    assert(adoptedReview.resolution?.summary.includes("实际样本检查失败：missing needed_column"));
    const adoptedEvents = adopted.events.filter(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; reviewEventId?: number }).stage === "review_resolution" &&
      (event.payload as { reviewEventId?: number }).reviewEventId === valid.review.eventId);
    assert.equal(adoptedEvents.length, 1);
    const adoptedEventId = adoptedEvents[0]!.id;
    assert(!adopted.events.some(event => event.kind === "work_progress" &&
      (event.payload as { stage?: string }).stage === "conditional_authorized"));

    await api(valid.path + "/messages", 400, "POST", { ...requestFor(valid, "mixed"), mode: "work" });
    await api(valid.path + "/messages", 202, "POST", { text: "@astra TRY_REVIEW_RESOLUTION" });
    const normal = await settleRoom(valid.room.id, "normal report rejection did not settle");
    assert.equal(dialogue(), originalDialogue);
    assert(normal.events.some(event => event.kind === "agent_message" && event.actorId === roles.astra!.id &&
      event.contentText?.includes("通用回合拒绝定向复核字段")), "normal turn must receive the MCP rejection and finish");
    const normalResolutions = normal.events.filter(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; reviewEventId?: number }).stage === "review_resolution" &&
      (event.payload as { reviewEventId?: number }).reviewEventId === valid.review.eventId);
    assert.deepEqual(normalResolutions.map(event => event.id), [adoptedEventId]);

    const rejected = await prepareRoom("Reject", "needed_column\nvalue\n");
    await writeFile(join(root, `review-mode-${rejected.room.id}`), "reject");
    await api(rejected.path + "/messages", 202, "POST", requestFor(rejected, "review-reject"));
    const rejectedView = await until(() => view(rejected.room.id), current =>
      current.taskState.mainline?.reviews.find(item => item.eventId === rejected.review.eventId)?.resolution?.verdict === "reject",
    "reject resolution did not settle");
    const rejectedReview = rejectedView.taskState.mainline!.reviews.find(item => item.eventId === rejected.review.eventId)!;
    assert.equal(rejectedReview.status, "rejected");
    assert(rejectedReview.resolution?.summary.includes("实际样本检查通过：found needed_column"));

    const insufficient = await prepareRoom("Insufficient", "unknown\n");
    await writeFile(join(root, `review-mode-${insufficient.room.id}`), "insufficient");
    await api(insufficient.path + "/messages", 202, "POST", requestFor(insufficient, "review-insufficient"));
    const insufficientView = await until(() => view(insufficient.room.id), current =>
      current.taskState.mainline?.reviews.find(item => item.eventId === insufficient.review.eventId)?.resolution?.verdict === "insufficient",
    "insufficient resolution did not settle");
    const openReview = insufficientView.taskState.mainline!.reviews.find(item => item.eventId === insufficient.review.eventId)!;
    assert.equal(openReview.status, "open", "insufficient evidence must leave the review open");
    assert.equal(openReview.resolution?.evidenceEventIds.length, 0);
    const firstResolutionId = openReview.resolution!.eventId;
    assert(!reviewState(insufficientView, insufficient.review.eventId)?.canRecheck, "insufficient without new material must not recheck");
    appendStored(insufficient.room.id, { kind: "human_message", actorType: "human", actorId: "operator",
      contentText: "只是补充说明", payload: { mode: "supplement" } });
    appendStored(insufficient.room.id, { kind: "human_message", actorType: "human", actorId: "operator",
      contentText: "自引原意见", payload: { sourceEventIds: [insufficient.review.eventId] } });
    appendStored(insufficient.room.id, { kind: "human_message", actorType: "human", actorId: "operator",
      contentText: "仅转引旧样本", payload: { sourceEventIds: [insufficient.evidenceId] } });
    appendStored(insufficient.room.id, { kind: "agent_message", actorType: "agent", actorId: roles.neon!.id,
      contentText: "未验证的代理文本", payload: { requestEventId: insufficient.review.eventId } });
    const afterInvalid = await view(insufficient.room.id);
    assert(!reviewState(afterInvalid, insufficient.review.eventId)?.canRecheck,
      "unverified text, self-reference or old-evidence transclusion must not enable recheck");
    await api(insufficient.path + "/messages", 409, "POST", requestFor(insufficient, "review-insufficient-no-material"));
    const validMaterialId = await addMaterial(insufficient.room.id, insufficient.path, "@neon 补充样本文件", "other_column\nvalue\n");
    assert.equal(reviewState(await view(insufficient.room.id), insufficient.review.eventId)?.canRecheck, true,
      "real file material must enable recheck");
    const withdrawnPath = `withdrawn-${insufficient.room.id}.csv`;
    await writeFile(join(repo, withdrawnPath), "other_column\nvalue\n");
    daemon!.store.transaction(() => {
      for (let index = 0; index < 32; index++) {
        const withdrawn = appendStored(insufficient.room.id, { kind: "human_message", actorType: "human", actorId: "operator",
          contentText: `已撤回材料 ${index}`, payload: { fileReferences: [{ source: "repo", path: withdrawnPath }] } });
        withdrawStored(insufficient.room.id, withdrawn.id, `insufficient-${index}`);
      }
    });
    assert.equal(reviewState(await view(insufficient.room.id), insufficient.review.eventId)?.canRecheck, true,
      "32 withdrawn items must not hide earlier valid material");
    const longIds = daemon!.store.transaction(() => Array.from({ length: 80 }, (_, index) => appendStored(insufficient.room.id, {
      kind: "human_message", actorType: "human", actorId: "operator",
      contentText: `长房上下文 ${index} ` + "长上下文".repeat(240), payload: { mode: "supplement" },
    }).id));
    const longRoom = currentRoom(insufficient.room.id);
    const longMainline = longRoom.taskState.mainline!;
    daemon!.store.rooms.updateRoom({ ...longRoom, taskState: { ...longRoom.taskState,
      mainline: {
        ...longMainline,
        reviews: longMainline.reviews.map(review => review.eventId === insufficient.review.eventId
          ? { ...review, evidenceEventIds: longIds.slice(0, 60) } : review),
        constraints: [...longMainline.constraints, ...longIds.slice(60, 70).map((sourceEventId, index) => ({
          id: `long-${index}`, text: `长房约束 ${index}`, sourceEventId, kind: "constraint" as const,
          status: "active" as const, createdAt: Date.now(),
        }))],
      },
      organization: { nodes: [], request: "长房上下文", revisionCount: 0, phase: "done", materialEventIds: longIds },
    }});
    assert.equal(reviewState(await view(insufficient.room.id), insufficient.review.eventId)?.canRecheck, true,
      "long context must preserve recheckable material");
    const beforeReload = daemon!;
    daemon = undefined;
    await beforeReload.close();
    daemon = await openDaemon(data);
    assert.equal(reviewState(await view(insufficient.room.id), insufficient.review.eventId)?.canRecheck, true,
      "cold reload must preserve recheckable material");
    await writeFile(join(root, `review-mode-${insufficient.room.id}`), "adopt");
    await api(insufficient.path + "/messages", 202, "POST", requestFor(insufficient, "review-insufficient-2"));
    const rechecked = await until(() => view(insufficient.room.id), current =>
      current.taskState.mainline?.reviews.find(item => item.eventId === insufficient.review.eventId)?.resolution?.verdict === "adopt",
    "manual recheck after new material did not settle");
    const recheckedReview = rechecked.taskState.mainline!.reviews.find(item => item.eventId === insufficient.review.eventId)!;
    assert.equal(recheckedReview.status, "adopted");
    assert(recheckedReview.resolution?.evidenceEventIds.includes(validMaterialId),
      "recheck must cite the valid new material from the long context");
    // 两次核实相隔超过一页，沿游标读取原结论，核对历史未被覆盖。
    const history = [...rechecked.events];
    while (history.length && history[0]!.id > firstResolutionId) {
      const before = history[0]!.id;
      const older = await api<{ events: RoomEvent[] }>(insufficient.path + "/events?beforeId=" + before + "&limit=100");
      assert(older.events.length && older.events.at(-1)!.id < before, "history cursor did not move");
      history.unshift(...older.events);
    }
    const recheckedEvents = history.filter(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; reviewEventId?: number }).stage === "review_resolution" &&
      (event.payload as { reviewEventId?: number }).reviewEventId === insufficient.review.eventId);
    assert.equal(recheckedEvents.length, 2, "old insufficient conclusion must stay in history");
    assert(recheckedEvents.some(event => event.id === firstResolutionId &&
      (event.payload as { verdict?: string }).verdict === "insufficient"));
    const latestResolution = recheckedEvents.at(-1)!;
    assert.equal((latestResolution.payload as { verdict?: string }).verdict, "adopt");
    assert.equal((latestResolution.payload as { previousResolutionEventId?: number }).previousResolutionEventId, firstResolutionId);

    const other = await prepareRoom("Cross room target", "needed_column\nvalue\n");
    await api(other.path + "/messages", 409, "POST", { text: "让 Astra 核实这条复核意见。", requestId: "cross-room",
      reviewEventId: valid.review.eventId, proposalRef: { eventId: other.proposal.id, version: 1 } });

    const stopped = await prepareRoom("Stop after report", "other_column\nvalue\n");
    const stopRelease = join(root, `review-release-${stopped.room.id}`);
    try {
      await writeFile(join(root, `review-mode-${stopped.room.id}`), "stop-after-report");
      await api(stopped.path + "/messages", 202, "POST", requestFor(stopped, "review-stop"));
      await until(() => readFile(join(root, `review-reported-${stopped.room.id}`), "utf8").catch(() => ""), Boolean,
        "review did not reach report pause", 15_000);
      await api(stopped.path + "/messages", 409, "POST", requestFor(stopped, "review-stop-other"));
      await api(stopped.path + "/messages", 202, "POST", { text: "@astra 先停" });
      await writeFile(stopRelease, "1");
      const stoppedView = await settleRoom(stopped.room.id, "stopped review did not settle");
      const stoppedReview = stoppedView.taskState.mainline?.reviews.find(item => item.eventId === stopped.review.eventId);
      assert.equal(stoppedReview?.status, "open");
      assert.equal(stoppedReview?.resolution, undefined);
      assert(!stoppedView.events.some(event => event.kind === "work_audit" &&
        (event.payload as { stage?: string; reviewEventId?: number }).stage === "review_resolution" &&
        (event.payload as { reviewEventId?: number }).reviewEventId === stopped.review.eventId));
      const stoppedNotice = staleNotice(stoppedView, stopped.review.eventId);
      assert(stoppedNotice && (stoppedNotice.payload as { reason?: string }).reason, "stop must expose a stale reason");
    } finally {
      await writeFile(stopRelease, "1").catch(() => {});
    }

    const revised = await prepareRoom("Revise after report", "other_column\nvalue\n");
    const reviseRelease = join(root, `review-release-${revised.room.id}`);
    try {
      await writeFile(join(root, `review-mode-${revised.room.id}`), "revise-after-report");
      await api(revised.path + "/messages", 202, "POST", requestFor(revised, "review-revise"));
      await until(() => readFile(join(root, `review-reported-${revised.room.id}`), "utf8").catch(() => ""), Boolean,
        "review did not reach revision pause", 15_000);
      await writeFile(join(root, `proposal-summary-${revised.room.id}`), "Second proposal: 只做本地方案");
      await api(revised.path + "/messages", 202, "POST", { text: "@neon MAKE_PROPOSAL" });
      await until(() => view(revised.room.id), current => current.taskState.mainline?.proposal?.version === 2,
        "revised proposal did not settle", 15_000);
      await writeFile(reviseRelease, "1");
      const revisedView = await settleRoom(revised.room.id, "revised review did not settle");
      assert.equal(revisedView.taskState.mainline?.proposal?.version, 2);
      assert(!revisedView.events.some(event => event.kind === "work_audit" &&
        (event.payload as { stage?: string; reviewEventId?: number }).stage === "review_resolution" &&
        (event.payload as { reviewEventId?: number }).reviewEventId === revised.review.eventId));
      const revisedNotice = staleNotice(revisedView, revised.review.eventId);
      assert(revisedNotice && (revisedNotice.payload as { reason?: string }).reason, "proposal revision must expose a stale reason");
    } finally {
      await writeFile(reviseRelease, "1").catch(() => {});
    }

    const invalid = await prepareRoom("Invalid evidence", "other_column\nvalue\n");
    const plainId = appendStored(invalid.room.id, { kind: "human_message", actorType: "human", actorId: "operator",
      contentText: "普通用户文本", payload: { mode: "supplement" } }).id;
    const agentTextId = appendStored(invalid.room.id, { kind: "agent_message", actorType: "agent", actorId: roles.neon!.id,
      contentText: "普通代理文本", payload: { requestEventId: invalid.review.eventId } }).id;
    const oldConclusionId = appendStored(invalid.room.id, { kind: "technical_result", actorType: "system", actorId: "daemon",
      contentText: "旧技术结论", payload: { taskSourceEventId: invalid.proposal.id, evidenceEventIds: [invalid.evidenceId] } }).id;
    const invalidRoom = currentRoom(invalid.room.id);
    daemon!.store.rooms.updateRoom({ ...invalidRoom, taskState: { ...invalidRoom.taskState,
      mainline: { ...invalidRoom.taskState.mainline!,
        reviews: invalidRoom.taskState.mainline!.reviews.map(review => review.eventId === invalid.review.eventId
          ? { ...review, evidenceEventIds: [...review.evidenceEventIds, plainId, agentTextId, oldConclusionId] } : review) },
    }});
    await writeFile(join(root, `plain-id-${invalid.room.id}`), String(plainId));
    await writeFile(join(root, `agent-text-id-${invalid.room.id}`), String(agentTextId));
    await writeFile(join(root, `conclusion-id-${invalid.room.id}`), String(oldConclusionId));
    await writeFile(join(root, `review-mode-${invalid.room.id}`), "invalid-only");
    await api(invalid.path + "/messages", 202, "POST", requestFor(invalid, "review-invalid-only"));
    const invalidView = await settleRoom(invalid.room.id, "invalid evidence turn did not settle");
    assert.equal(invalidView.taskState.mainline?.reviews.find(item => item.eventId === invalid.review.eventId)?.resolution, undefined,
      "plain text, opinions and proposals must not resolve a review");
    assert(!invalidView.events.some(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; reviewEventId?: number }).stage === "review_resolution" &&
      (event.payload as { reviewEventId?: number }).reviewEventId === invalid.review.eventId));

    const withdrawnRoom = await prepareRoom("Withdrawn material", "unknown\n");
    await writeFile(join(root, `review-mode-${withdrawnRoom.room.id}`), "insufficient");
    await api(withdrawnRoom.path + "/messages", 202, "POST", requestFor(withdrawnRoom, "review-withdrawn-1"));
    const withdrawnInsufficient = await until(() => view(withdrawnRoom.room.id), current =>
      current.taskState.mainline?.reviews.find(item => item.eventId === withdrawnRoom.review.eventId)?.resolution?.verdict === "insufficient",
    "withdrawn fixture insufficient resolution did not settle");
    const withdrawnResolutionId = withdrawnInsufficient.taskState.mainline!.reviews
      .find(item => item.eventId === withdrawnRoom.review.eventId)!.resolution!.eventId;
    const withdrawnMaterialId = await addMaterial(withdrawnRoom.room.id, withdrawnRoom.path, "@neon 待撤回材料", "other_column\nvalue\n");
    assert.equal(reviewState(await view(withdrawnRoom.room.id), withdrawnRoom.review.eventId)?.canRecheck, true);
    withdrawStored(withdrawnRoom.room.id, withdrawnMaterialId, "withdrawn-room");
    assert.equal(reviewState(await view(withdrawnRoom.room.id), withdrawnRoom.review.eventId)?.canRecheck, false,
      "withdrawn material must not enable recheck");
    await api(withdrawnRoom.path + "/messages", 409, "POST", requestFor(withdrawnRoom, "review-withdrawn-no-material"));
    const secondMaterialId = await addMaterial(withdrawnRoom.room.id, withdrawnRoom.path, "@neon 补充新材料", "other_column\nvalue\n");
    const plainMaterialId = appendStored(withdrawnRoom.room.id, { kind: "human_message", actorType: "human", actorId: "operator",
      contentText: "普通说明", payload: { mode: "supplement" } }).id;
    await writeFile(join(root, `plain-id-${withdrawnRoom.room.id}`), String(plainMaterialId));
    await writeFile(join(root, `withdrawn-id-${withdrawnRoom.room.id}`), String(withdrawnMaterialId));
    await writeFile(join(root, `previous-resolution-id-${withdrawnRoom.room.id}`), String(withdrawnResolutionId));
    await writeFile(join(root, `review-mode-${withdrawnRoom.room.id}`), "invalid-recheck");
    await api(withdrawnRoom.path + "/messages", 202, "POST", requestFor(withdrawnRoom, "review-withdrawn-invalid"));
    await settleRoom(withdrawnRoom.room.id, "invalid recheck did not settle");
    const invalidRecheckResolutions = daemon!.store.roomEvents.listRoomEventsByKind(withdrawnRoom.room.id, "work_audit")
      .filter(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; reviewEventId?: number }).stage === "review_resolution" &&
      (event.payload as { reviewEventId?: number }).reviewEventId === withdrawnRoom.review.eventId)
      .sort((left, right) => left.id - right.id);
    assert.equal(invalidRecheckResolutions.length, 1, "invalid recheck must not write another resolution");
    assert.equal(invalidRecheckResolutions[0]!.id, withdrawnResolutionId);
    await writeFile(join(root, `review-mode-${withdrawnRoom.room.id}`), "adopt");
    const queuedRecheckRelease = join(root, `wait-release-${withdrawnRoom.room.id}`);
    await api(withdrawnRoom.path + "/messages", 202, "POST", { text: "@astra WAIT_RELEASE" });
    await waitFile(join(root, `waiting-${withdrawnRoom.room.id}`), "waiting job did not start");
    const queuedRecheck = await api<{ queued: true }>(withdrawnRoom.path + "/messages", 202, "POST",
      requestFor(withdrawnRoom, "review-withdrawn-queued"));
    assert.equal(queuedRecheck.queued, true);
    withdrawStored(withdrawnRoom.room.id, secondMaterialId, "queued-rebind");
    const queuedSamplePath = `sample-${withdrawnRoom.room.id}-${++sampleSequence}.csv`;
    await writeFile(join(repo, queuedSamplePath), "other_column\nvalue\n");
    const verification = await sampleCheck(join(repo, queuedSamplePath));
    assert.equal(verification.output, "missing needed_column");
    const queuedTestId = appendStored(withdrawnRoom.room.id, { kind: "test_result", actorType: "system", actorId: "daemon",
      contentText: verification.output, payload: { code: verification.code } }).id;
    appendStored(withdrawnRoom.room.id, { kind: "human_message", actorType: "human", actorId: "operator",
      contentText: "@neon 排队验证原件", payload: { sourceEventIds: [queuedTestId] } });
    await writeFile(join(root, `evidence-id-${withdrawnRoom.room.id}`), String(queuedTestId));
    await writeFile(join(root, `sample-path-${withdrawnRoom.room.id}`), join(repo, queuedSamplePath));
    await writeFile(queuedRecheckRelease, "1");
    const adoptedAfterWithdraw = await settleAll(withdrawnRoom.room.id, "queued recheck did not settle");
    const queuedReview = adoptedAfterWithdraw.taskState.mainline?.reviews.find(item => item.eventId === withdrawnRoom.review.eventId);
    assert.equal(queuedReview?.resolution?.verdict, "adopt");
    assert(queuedReview?.resolution?.evidenceEventIds.includes(queuedTestId), "queued recheck must rebind to new original");
    assert(!queuedReview?.resolution?.evidenceEventIds.includes(secondMaterialId), "withdrawn queued material must not be dispatched");

    const queued = await prepareRoom("Queued review", "other_column\nvalue\n");
    const queuedRelease = join(root, `review-release-${queued.room.id}`);
    const waitRelease = join(root, `wait-release-${queued.room.id}`);
    await writeFile(join(root, `review-mode-${queued.room.id}`), "adopt-after-report");
    await api(queued.path + "/messages", 202, "POST", { text: "@astra WAIT_RELEASE" });
    await waitFile(join(root, `waiting-${queued.room.id}`), "waiting job did not start");
    const queuedResult = await api<{ queued: true }>(queued.path + "/messages", 202, "POST", requestFor(queued, "review-queued"));
    assert.equal(queuedResult.queued, true);
    assert.equal(reviewState(await view(queued.room.id), queued.review.eventId)?.checking, true,
      "queued review must project checking");
    await writeFile(waitRelease, "1");
    await waitFile(join(root, `review-reported-${queued.room.id}`), "queued review did not start");
    assert.equal(reviewState(await view(queued.room.id), queued.review.eventId)?.checking, true,
      "in-flight review must project checking");
    await writeFile(queuedRelease, "1");
    const queuedSettled = await settleAll(queued.room.id, "queued review did not settle");
    assert.equal(queuedSettled.taskState.mainline?.reviews.find(item => item.eventId === queued.review.eventId)?.resolution?.verdict, "adopt");
    assert.notEqual(reviewState(queuedSettled, queued.review.eventId)?.checking, true,
      "completed review must clear checking");

    const unrelated = await prepareRoom("Unrelated review", "other_column\nvalue\n");
    const unrelatedRelease = join(root, `review-release-${unrelated.room.id}`);
    await writeFile(join(root, `review-mode-${unrelated.room.id}`), "unrelated-after-report");
    await api(unrelated.path + "/messages", 202, "POST", requestFor(unrelated, "review-unrelated"));
    await waitFile(join(root, `review-reported-${unrelated.room.id}`), "review did not reach unrelated pause");
    const beforeUnrelated = currentRoom(unrelated.room.id);
    const unrelatedPayload = { stage: "proposal_review" as const, proposalEventId: unrelated.proposal.id, proposalVersion: 1,
      verdict: "uncertain" as const, differences: ["无关新意见"], evidenceEventIds: [], roleId: roles.neon!.id };
    const unrelatedEvent = daemon!.store.roomEvents.appendEvent(beforeUnrelated, { kind: "work_audit", actorType: "agent",
      actorId: roles.neon!.id, contentText: "无关新意见", payload: unrelatedPayload });
    const { mainline: withUnrelated } = recordMainlineReview(beforeUnrelated.taskState.mainline, unrelatedEvent,
      unrelatedPayload, roles.neon!.id);
    daemon!.store.rooms.updateRoom({ ...beforeUnrelated, taskState: { ...beforeUnrelated.taskState, mainline: withUnrelated } });
    assert(withUnrelated.revision > (beforeUnrelated.taskState.mainline?.revision ?? 0));
    await writeFile(unrelatedRelease, "1");
    const unrelatedSettled = await settleRoom(unrelated.room.id, "unrelated review did not settle");
    const unrelatedOriginal = unrelatedSettled.taskState.mainline?.reviews.find(item => item.eventId === unrelated.review.eventId);
    assert.equal(unrelatedOriginal?.status, "adopted", "unrelated review must not drop the valid late receipt");
    assert.equal(unrelatedOriginal?.resolution?.verdict, "adopt");
    assert(unrelatedSettled.taskState.mainline?.reviews.some(item => item.eventId === unrelatedEvent.id));
    assert(!staleNotice(unrelatedSettled, unrelated.review.eventId), "unrelated opinion must not mark the binding stale");

    const goalRoom = await prepareRoom("Goal change after report", "other_column\nvalue\n");
    const goalRelease = join(root, `review-release-${goalRoom.room.id}`);
    await writeFile(join(root, `review-mode-${goalRoom.room.id}`), "goal-after-report");
    await api(goalRoom.path + "/messages", 202, "POST", requestFor(goalRoom, "review-goal"));
    await waitFile(join(root, `review-reported-${goalRoom.room.id}`), "review did not reach goal pause");
    const beforeGoal = currentRoom(goalRoom.room.id);
    const goalEvent = daemon!.store.roomEvents.appendEvent(beforeGoal, { kind: "human_message", actorType: "human", actorId: "operator",
      contentText: "把目标改为仅核对样本", payload: {} });
    let goalMainline = reviseMainline(beforeGoal.taskState.mainline, goalEvent.contentText!, goalEvent.id);
    const constraintEvent = daemon!.store.roomEvents.appendEvent(beforeGoal, { kind: "human_message", actorType: "human", actorId: "operator",
      contentText: "不要修改文档", payload: {} });
    goalMainline = reviseMainline(goalMainline, constraintEvent.contentText!, constraintEvent.id);
    daemon!.store.rooms.updateRoom({ ...beforeGoal, taskState: { ...beforeGoal.taskState, mainline: goalMainline } });
    await writeFile(goalRelease, "1");
    const goalSettled = await settleRoom(goalRoom.room.id, "goal change review did not settle");
    assert(!goalSettled.events.some(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; reviewEventId?: number }).stage === "review_resolution" &&
      (event.payload as { reviewEventId?: number }).reviewEventId === goalRoom.review.eventId),
    "goal or constraint change must not write back");
    assert(staleNotice(goalSettled, goalRoom.review.eventId), "goal or constraint change must expose stale reason");

    console.log("PASS directed review: evidence, projection, long context, withdrawal, revision, stop, unrelated review and normal-turn rejection");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
