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
import { conversationApproval, delegationIntent, extractProposalOptions, parseWorkIntent, requestsReadOnly,
  type RoomProposal, type RoleProfile, type RoomEvent, type RoomRecord } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store } from "../../packages/server/src/storage/store.js";
import { turnTools } from "./fixtures/engineering.js";

const run = promisify(execFile);
type View = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[] };
interface Scene { reviewer: string }

function promptRoomId(prompt: string) {
  const line = prompt.split("\n").find(item => item.startsWith('{"version":1,"roomId":'));
  return line ? (JSON.parse(line) as { roomId: string }).roomId : "default";
}

function promptPinned(prompt: string) {
  const body = prompt.split("<pinned_task_state>\n")[1]?.split("\n</pinned_task_state>")[0];
  return body ? JSON.parse(body) as { mainline?: { proposal?: { eventId: number; version: number } } } : {};
}

interface ContextProposal { eventId: number; version?: number; status?: string }
interface ContextSource { eventId: number; kind: string; proposal?: ContextProposal; references?: { sourceEventIds?: number[] } }
interface PromptContext { requestEventId?: number; sources?: ContextSource[] }

function promptContext(prompt: string): PromptContext {
  const line = prompt.split("\n").find(item => item.startsWith('{"version":1,"roomId":'));
  return line ? JSON.parse(line) as PromptContext : {};
}

function promptProposalSources(prompt: string): ContextSource[] {
  return (promptContext(prompt).sources ?? []).filter(source => source.kind === "work_proposed" && source.proposal);
}

function assertNoMainline(prompt: string) {
  assert.equal(promptPinned(prompt).mainline, undefined, "non-lead direct turns must not receive pinned mainline");
}

function promptRequestId(prompt: string) {
  const line = prompt.split("\n").find(item => item.startsWith('{"version":1,"roomId":'));
  return line ? (JSON.parse(line) as { requestEventId: number }).requestEventId : 0;
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, message: string): Promise<T> {
  const end = Date.now() + 50_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    assert(Date.now() < end, message);
    await delay(25);
  }
}

async function fixture(handle: string, root: string) {
  let endpoint = "";
  let sessionId = "";
  let currentMode = "edit";
  const proposalsBySession = new Map<string, ContextProposal>();
  const modes = () => ({ currentModeId: currentMode, availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] });
  async function rejectedTool(name: string, args: object) {
    const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    assert.equal(response.status, 200);
    const body = await response.json() as { result?: { isError?: boolean }; error?: unknown };
    assert(!body.error && body.result?.isError === true, JSON.stringify(body));
  }
  function proposalFromContext(prompt: string, status: "open" | "accepted", version: number) {
    const source = promptProposalSources(prompt).find(({ eventId, proposal }) =>
      proposal?.eventId === eventId && proposal.status === status && proposal.version === version);
    assert(source?.proposal, `review context must include ${status} proposal v${version}`);
    const proposal = source.proposal as ContextProposal & { version: number; status: string };
    assert.equal(proposal.eventId, source.eventId);
    assert.equal(proposal.version, version);
    assert.equal(proposal.status, status);
    proposalsBySession.set(sessionId, proposal);
    return proposal;
  }
  function proposalForFollowUp(prompt: string) {
    if (promptProposalSources(prompt).length) return proposalFromContext(prompt, "open", 1);
    const cached = proposalsBySession.get(sessionId);
    assert(cached, "incremental review context must reuse the proposal cached for this session");
    assert.equal(cached.version, 1);
    assert.equal(cached.status, "open");
    return cached as ContextProposal & { version: number; status: string };
  }
  function oldProposalFromContext(prompt: string) {
    const sources = promptContext(prompt).sources ?? [];
    const current = sources.find(({ eventId, kind, proposal }) => kind === "work_proposed" && proposal?.eventId === eventId && proposal.status === "open");
    assert(current, "review context must still include the current proposal");
    const referenced = new Set(sources.flatMap(source => source.references?.sourceEventIds ?? []));
    const old = sources.find(({ eventId, kind, proposal }) =>
      kind === "work_proposed" && proposal?.eventId === eventId && referenced.has(eventId) && eventId !== current.eventId);
    assert(old, "late review must carry its explicitly referenced proposal source");
    return old.proposal!;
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
    let reply = handle + " reply";
    const roomId = promptRoomId(prompt);
    if (handle === "neon" && prompt.endsWith("MAKE_PROPOSAL")) {
      const summary = await readFile(join(root, `proposal-summary-${roomId}`), "utf8");
      const selectedOptionId = (await readFile(join(root, `proposal-selected-${roomId}`), "utf8").catch(() => "")).trim();
      await call("propose_work", { summary, goal: summary.includes("Conditional Feature") ? "Conditional Feature" : "UV 离线下载",
        worktree: "main", sourceEventIds: [], constraints:["仅修改本地项目"], ...(selectedOptionId && { selectedOptionId }) });
      if (summary === "取消提案") return {stopReason: "cancelled"};
      reply = "方案已记录。";
    } else if (handle === "neon" && prompt.endsWith("DOC_QUESTION")) {
      reply = "要我把这段整理成文档吗？";
    } else if (handle === "neon" && prompt.endsWith("LONG_ANSWER")) {
      reply = await readFile(join(root, `proposal-summary-${roomId}`), "utf8");
    } else if (handle === "neon" && prompt.endsWith("REVIEW_PROPOSAL")) {
      const proposalEventId = Number(await readFile(join(root, `proposal-id-${roomId}`), "utf8"));
      await call("report", { summary: "旧版复核保留为意见", proposalReview: {
        proposalEventId, verdict: "disagree", differences: ["旧链路可能漏数"], impact: "需要核对过滤条件",
      } });
      reply = "已保留为版本意见。";
    } else if (handle === "neon" && prompt.endsWith("SIDE_CHAT")) {
      reply = "旁聊独立回答。";
    } else if (handle === "neon" && prompt.includes("conditional work request")) {
      assert.equal(currentMode, "readonly");
      assert(tools.includes("report") && !tools.includes("explore") && !tools.includes("propose_work") && !tools.includes("begin_engineering"));
      if (await readFile(join(root, `condition-error-${roomId}`), "utf8").catch(() => "")) {
        await rejectedTool("report", { summary: "empty condition report" });
        await writeFile(join(root, `condition-error-rejected-${roomId}`), "1");
        throw new Error("fixture condition validation error");
      }
      const proposal = promptPinned(prompt).mainline?.proposal;
      assert(proposal, "Neon conditional check needs the bound proposal");
      const evidence = Number(await readFile(join(root, `evidence-id-${roomId}`), "utf8"));
      await call("report", { summary: "Neon premises verified", conditionCheck: {
        requestEventId: promptRequestId(prompt), proposalEventId: proposal.eventId, proposalVersion: proposal.version,
        satisfied: true, evidenceEventIds: [evidence], detail: "Neon checked the evidence without auto-work",
      } });
      reply = "Neon condition verified.";
    } else if (handle === "reviewer" && prompt.includes("Complete the operator's original request using these investigation results.")) {
      assertNoMainline(prompt);
      assert.equal(currentMode, "readonly");
      assert(tools.includes("report") && !tools.includes("explore") && !tools.includes("propose_work") && !tools.includes("begin_engineering"));
      assert(prompt.includes("Investigation evidence for review."), "follow-up must include the real explore result");
      await rejectedTool("report", { summary: "empty review follow-up" });
      const proposal = proposalForFollowUp(prompt);
      await call("report", { summary: "Independent review after investigation", proposalReview: {
        proposalEventId: proposal.eventId, verdict: "disagree", differences: ["scope needs narrowing"],
      } });
      reply = "Review recorded after investigation.";
    } else if (handle === "reviewer" && prompt.endsWith("INVESTIGATE_REVIEW")) {
      assertNoMainline(prompt);
      assert.equal(currentMode, "readonly");
      assert(!tools.includes("explore") && !tools.includes("report") && !tools.includes("propose_work") && !tools.includes("begin_engineering"));
      reply = "Investigation evidence for review.";
    } else if (handle === "reviewer" && prompt.endsWith("REVIEW_AFTER_EXPLORE")) {
      assertNoMainline(prompt);
      assert.equal(currentMode, "readonly");
      assert(tools.includes("explore") && tools.includes("report") && !tools.includes("propose_work") && !tools.includes("begin_engineering"));
      const proposal = proposalFromContext(prompt, "open", 1);
      await rejectedTool("report", { summary: "empty review report" });
      await rejectedTool("report", { summary: "generic report", kind: "diagnosis" });
      await rejectedTool("report", { summary: "wrong report branch", conditionCheck: {
        requestEventId: promptRequestId(prompt), proposalEventId: proposal.eventId, proposalVersion: proposal.version,
        satisfied: true, detail: "wrong branch",
      } });
      const scene = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
      await call("explore", { tasks: [{ roleId: scene.reviewer, task: "INVESTIGATE_REVIEW" }] });
      reply = "Review investigation started.";
    } else if (handle === "reviewer" && prompt.endsWith("REVIEW_OLD_PROPOSAL")) {
      assertNoMainline(prompt);
      assert.equal(currentMode, "readonly");
      assert(tools.includes("explore") && tools.includes("report") && !tools.includes("propose_work") && !tools.includes("begin_engineering"));
      const proposal = oldProposalFromContext(prompt);
      await call("report", { summary: "Late opinion kept as history", proposalReview: {
        proposalEventId: proposal.eventId, verdict: "uncertain", differences: ["old scope remains incomplete"],
      } });
      reply = "Late opinion retained.";
    } else if (handle === "reviewer" && prompt.endsWith("REVIEW_ACCEPTED")) {
      assertNoMainline(prompt);
      assert.equal(currentMode, "readonly");
      assert(tools.includes("explore") && tools.includes("report") && !tools.includes("propose_work") && !tools.includes("begin_engineering"));
      const proposal = proposalFromContext(prompt, "accepted", 1);
      await call("report", { summary: "Accepted proposal reviewed", proposalReview: {
        proposalEventId: proposal.eventId, verdict: "disagree", differences: ["accepted scope still needs a check"],
      } });
      reply = "Accepted proposal reviewed.";
    } else if (handle === "astra" && prompt.includes("conditional work request")) {
      const mode = await readFile(join(root, `condition-mode-${roomId}`), "utf8").catch(() => "plain");
      if (mode === "plain") {
        reply = "只说明前提，未提交结构化回执。";
      } else {
        if (mode === "hold") {
          await writeFile(join(root, `condition-started-${roomId}`), "started");
          while (!(await readFile(join(root, `condition-release-${roomId}`), "utf8").catch(() => ""))) await delay(25);
        }
        const proposal = promptPinned(prompt).mainline?.proposal;
        assert(proposal, "conditional check needs the bound proposal version");
        const requestEventId = promptRequestId(prompt);
        let evidence = Number(await readFile(join(root, `evidence-id-${roomId}`), "utf8").catch(() => "0"));
        if (mode === "live") {
          const store = new Store(join(root, "state", "data.sqlite"));
          try {
            const current = store.rooms.getRoom(roomId)!;
            evidence = store.roomEvents.appendEvent(current, { kind: "test_result", actorType: "system", actorId: "daemon",
              contentText: "ROW 和 TTP 本轮支持证据", payload: { code: 0, requestEventId } }).id;
          } finally { store.close(); }
        }
        const version = mode === "old" ? proposal.version + 1 : proposal.version;
        await call("report", { summary: mode === "fail" ? "前提不满足" : mode === "old" ? "旧版核对" : "前提均满足",
          conditionCheck: { requestEventId, proposalEventId: proposal.eventId, proposalVersion: version,
            satisfied: mode !== "fail", ...(mode === "files" || mode === "missing" ? {
              fileChecks: ["ROW enabled", mode === "missing" ? "TTP missing" : "TTP enabled"].map(contains => ({ path: "main.txt", contains })),
            } : { evidenceEventIds: [evidence] }),
            detail: mode === "old" ? "核对的是旧版本" : mode === "fail" ? "TTP 缺少支持证据" : "ROW 和 TTP 都有支持证据" } });
        if (mode === "after") {
          await writeFile(join(root, `condition-reported-${roomId}`), "reported");
          while (!(await readFile(join(root, `condition-release-${roomId}`), "utf8").catch(() => ""))) await delay(25);
        }
        if (mode === "cancel") {
          await client.notify(methods.client.session.update, { sessionId, update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "条件核对通过。" },
          } });
          return { stopReason: "cancelled" };
        }
        if (mode === "error") throw new Error("fixture provider failure after condition receipt");
        reply = mode === "pass" ? "条件核对通过。" : "条件核对未通过。";
      }
    } else if (handle === "astra" && tools.includes("begin_engineering")) {
      const stageFile = join(root, `astra-stage-${roomId}`);
      const promptFile = join(root, `astra-prompt-${roomId}`);
      await writeFile(promptFile, prompt);
      const stage = await readFile(stageFile, "utf8").catch(() => "");
      const scene = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
      if (!stage) {
        await writeFile(stageFile, "duplicate");
        const summary = await readFile(join(root, `proposal-summary-${roomId}`), "utf8");
        await call("propose_work", { summary });
        reply = "同版方案不应再次提案。";
      } else {
        await writeFile(stageFile, "begin");
        const assignedReviewer = /"fromRoleId":"[^"]+","workerRoleIds":\[[^\]]*\],"reviewerRoleId":"([^"]+)"/u.exec(prompt)?.[1];
        await call("begin_engineering", { acceptance: ["实现已授权的当前范围"], reviewerRoleId: assignedReviewer ?? scene.reviewer });
        reply = "已开始实施。";
      }
    } else if (handle === "astra" && tools.includes("assign_workers")) {
      if (await readFile(join(root, `astra-hold-${roomId}`), "utf8").catch(() => "")) {
        await writeFile(join(root, `astra-hold-started-${roomId}`), "started");
        while (!(await readFile(join(root, `astra-hold-release-${roomId}`), "utf8").catch(() => ""))) await delay(25);
      }
      reply = "等待下一批派工。";
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply },
      } });
      return { stopReason: "cancelled" };
    }
    await client.notify(methods.client.session.update, { sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply },
    } });
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verifyShared() {
  const long = "背景说明。".repeat(400) + "\n\n| 方向 | 内容 | 影响 |\n| --- | --- | --- |\n" +
    "| **方案 A：先补打点** | 先补 UV 6 个指标与 15 处打点 | 只影响本期 |\n" +
    "| **方案 B：另做升级** | 全局升级 | 后续单独 MR |\n\n步骤：\n1. 检查\n2. 修复";
  const options = extractProposalOptions(long);
  assert.deepEqual(options?.map(option => option.id), ["A", "B"]);
  assert(options?.[0]?.detail?.includes("先补 UV 6 个指标"));
  assert.equal(extractProposalOptions("1. 检查\n2. 修复"), undefined, "ordinary numbered steps are not options");
  assert.equal(conversationApproval("去吧"), true);
  assert.equal(conversationApproval("去"), false);
  assert.equal(conversationApproval("按刚才定的方案干吧"), true);
  assert.equal(conversationApproval("按这个方案执行，暂不推送，先别提 MR"), true);
  assert.equal(conversationApproval("你觉得按这个方案执行怎么样？"), false);
  assert.equal(parseWorkIntent("去吧，先确认一下 ROW 和 TTP 两边的元数据是否都支持这两个字段，没问题就改了").kind, "conditional");
  assert.equal(parseWorkIntent("补充个问题，这个是啥？", { hasActiveWork:true }).kind, "consult");
  assert.equal(parseWorkIntent("哦对了，顺手把监控打点修了，本分支先保证可用，升级后续单独做", { hasActiveWork:true }).kind, "revise");
  assert.equal(parseWorkIntent("就按 Neon 的 A 方案搞一下，B 后面再说", { proposal: { options } }).optionId, "A");
  assert.equal(conversationApproval("去干吧"), true);
  assert.equal(conversationApproval("按本版做"), true);
  assert.equal(conversationApproval("按这版执行，暂不推送"), true);
  assert.equal(conversationApproval("先给我方案，别动代码"), false);
  assert.equal(requestsReadOnly("先给我方案，别动代码"), true);
  assert.equal(parseWorkIntent('"去吧"').quoteOnly, true);
  assert.equal(parseWorkIntent("> 去吧").quoteOnly, true);
  assert.equal(parseWorkIntent("按已给出的明确选项").kind, "consult");
  assert.equal(parseWorkIntent("顺手看一下吗", { hasActiveWork: true }).kind, "consult");
  assert.equal(parseWorkIntent("另外有个问题", { hasActiveWork: true }).kind, "consult");
  assert.equal(parseWorkIntent("顺手把监控打点修了", { hasActiveWork: true }).kind, "revise");
  for (const text of ["按 A 做，不要修改代码和文件", "只读审计", "按 A 做，先别改", "按 A 做，禁止修改代码", "按 A 做，不允许修改任何文件", "按 A 做，不能改代码"]) {
    assert.equal(parseWorkIntent(text, { proposal: { options } }).kind, "readonly", text);
  }
  assert.equal(parseWorkIntent("按修订版处理").kind, "authorize");
  assert.equal(parseWorkIntent("没问题就改").kind, "conditional");
  assert.equal(parseWorkIntent("先停，不要撤回方案").cancelProposal, false);
  assert.equal(parseWorkIntent("先停，原来那版方案不用了").cancelProposal, true);
  const limited = parseWorkIntent("@astra，按 A 做，升级后面单独提 MR，先别推送", { roleHandle: "astra", proposal: { options } });
  assert.equal(limited.kind, "authorize");
  assert.equal(limited.optionId, "A");
  assert.deepEqual(limited.constraints, ["升级后面单独提 MR", "先别推送"]);
  assert.equal(parseWorkIntent("给刚才的任务补上这组日志", { hasActiveWork: true }).kind, "supplement");
  const delegated = delegationIntent("@astra 派 reviewer 做，完成后交你审", [
    { id: "reviewer", handle: "reviewer", displayName: "reviewer" },
    { id: "astra", handle: "astra", displayName: "astra" },
  ], { id: "astra", handle: "astra", displayName: "astra" });
  assert.deepEqual(delegated?.delegation.workerRoleIds, ["reviewer"]);
  assert.equal(delegated?.delegation.reviewerRoleId, "astra");
  const conditional = parseWorkIntent("去吧，先查 ROW 和 TTP，两个字段都支持再改");
  assert.equal(conditional.kind, "conditional");
  assert(conditional.conditional?.premises[0]?.includes("ROW"));
  const selected = parseWorkIntent("按 A 做，暂不推送", { proposal: { eventId: 7, version: 2, options } });
  assert.equal(selected.kind, "authorize");
  assert.equal(selected.optionId, "A");
  assert.deepEqual(selected.constraints, ["暂不推送"]);
  assert.equal(parseWorkIntent("按方案 A 做", { proposal: { eventId: 7, version: 2, options } }).optionId, "A");
  // UV 场景回放：逐字摘录自 docs/vision/PRODUCT-BLUEPRINT.md「回放我的原话」表（N19/N27/N67 原话摘录，仅验证解析结果）。
  assert.equal(parseWorkIntent("现在可以了吗？").kind, "consult"); // N19
  assert.equal(parseWorkIntent("把uv新指标也覆盖到，去把").kind, "consult"); // N27 无活动委托
  assert.equal(parseWorkIntent("把uv新指标也覆盖到，去把", { hasActiveWork: true }).kind, "revise"); // N27 有活动工作
  assert.equal(parseWorkIntent("okk了，现在回归主线，看一下是否还有其他问题？", { hasActiveWork: true }).kind, "consult"); // N67 有活动工作
}

async function verifyBackend() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-collab-")));
  const repo = join(root, "repo");
  const data = join(root, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Harness");
    await git("config", "user.email", "collab@example.invalid");
    await writeFile(join(repo, "main.txt"), "ROW enabled\nTTP enabled\n");
    await git("add", "--all");
    await git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    const summary = "背景说明。".repeat(400) + "\n\n| 方向 | 内容 | 影响 |\n| --- | --- | --- |\n" +
      "| **方案 A：先补打点** | 先补 UV 6 个指标与 15 处打点 | 只影响本期 |\n" +
      "| **方案 B：另做升级** | 全局升级 | 后续单独 MR |";
    daemon = await startDaemon(data, 0);
    async function api<T>(path: string, expected = 200, method = "GET", body?: unknown): Promise<T> {
      const response = await fetch(daemon!.url + "/api" + path, { method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const value = await response.json();
      assert.equal(response.status, expected, JSON.stringify(value));
      return value as T;
    }
    const ws = await api<{ id: string }>("/workspaces", 201, "POST", { name: "Collab", repoRoot: repo });
    const roles: Record<string, RoleProfile> = {};
    for (const handle of ["neon", "astra", "reviewer"]) roles[handle] = await api<RoleProfile>("/roles", 201, "POST", {
      handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", handle, root],
    });
    await writeFile(join(root, "scene.json"), JSON.stringify({ reviewer: roles.reviewer!.id } satisfies Scene));
    const room = await api<View>(`/workspaces/${ws.id}/rooms`, 201, "POST", { title: "P0 collaboration" });
    const path = "/rooms/" + room.id;
    const view = () => api<View>(path);
    const settle = (message: string) => until(view, current => !current.hasActiveJob, message);
    const roomView = (id: string) => api<View>("/rooms/" + id);
    const settleRoom = (id: string, message: string) => until(() => roomView(id), current => !current.hasActiveJob, message);
    const appendEvidence = async (roomId: string, proposalEventId: number) => {
      const db = new Store(join(data, "data.sqlite"));
      try {
        const event = db.roomEvents.appendEvent(db.rooms.getRoom(roomId)!, { kind: "test_result", actorType: "system", actorId: "daemon",
          contentText: "ROW 和 TTP 支持证据", payload: { code: 0, taskSourceEventId: proposalEventId } });
        await writeFile(join(root, `evidence-id-${roomId}`), String(event.id));
        return event.id;
      } finally { db.close(); }
    };
    const makeRoom = async (title: string, text: string) => {
      const created = await api<View>(`/workspaces/${ws.id}/rooms`, 201, "POST", { title });
      await writeFile(join(root, `proposal-summary-${created.id}`), text);
      await api("/rooms/" + created.id, 200, "PATCH", { team: { neonRoleId: roles.neon!.id, astraRoleId: roles.astra!.id,
        subagentRoleIds: [roles.reviewer!.id], maxConcurrency: 2 } });
      return created;
    };
    await writeFile(join(root, `proposal-summary-${room.id}`), summary);
    await api(path, 200, "PATCH", { team: { neonRoleId: roles.neon!.id, astraRoleId: roles.astra!.id,
      subagentRoleIds: [roles.reviewer!.id], maxConcurrency: 2 } });
    await api(path + "/messages", 202, "POST", { text: "@neon MAKE_PROPOSAL" });
    const proposed = await settle("proposal did not settle");
    const proposalEvent = proposed.events.find(event => event.kind === "work_proposed");
    assert(proposalEvent);
    await writeFile(join(root, `proposal-id-${room.id}`), String(proposalEvent.id));
    const first = await api<{ proposal: RoomProposal }>(path + "/proposal");
    assert.equal(first.proposal.eventId, proposalEvent.id);
    assert.equal(first.proposal.version, 1);
    assert.equal(first.proposal.goal, "UV 离线下载");
    assert.deepEqual(first.proposal.options?.map(option => option.id), ["A", "B"]);
    assert(proposed.taskState.mainline?.goal?.title === "UV 离线下载");
    assert.equal(proposed.taskState.mainline?.proposal?.status, "open");
    const revision = proposed.taskState.mainline!.revision;
    const beforeSide = proposed.taskState.mainline;

    await api(path + "/messages", 202, "POST", { text: "@neon SIDE_CHAT" });
    const side = await settle("side chat did not settle");
    assert.deepEqual(side.taskState.mainline?.proposal, beforeSide?.proposal);
    assert.equal(side.taskState.mainline?.goal?.title, beforeSide?.goal?.title);
    assert.equal(side.taskState.mainline?.authorization, undefined);

    await api(path + "/messages", 202, "POST", { text: "@astra 先给我方案，别动代码" });
    const readonly = await settle("readonly chat did not settle");
    assert.equal(readonly.taskState.organization, undefined);
    assert.equal(readonly.taskState.mainline?.authorization, undefined);

    await writeFile(join(root, `condition-mode-${room.id}`), "pass");
    await appendEvidence(room.id, proposalEvent.id);
    await api(path + "/messages", 202, "POST", { text: "@astra 去吧，先查 ROW 和 TTP，两个字段都支持再改" });
    const conditional = await settle("conditional check did not settle");
    assert.equal(conditional.taskState.organization, undefined);
    assert.equal(conditional.taskState.mainline?.pendingConditional?.status, "blocked",
      "multiple proposal options must not auto-start a conditional request");
    assert(conditional.taskState.mainline?.pendingConditional?.premises[0]?.includes("ROW"));
    assert(conditional.events.some(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; satisfied?: boolean }).stage === "condition_check" &&
      (event.payload as { satisfied?: boolean }).satisfied === true));
    assert(!conditional.events.some(event => event.kind === "work_progress" &&
      (event.payload as { stage?: string }).stage === "conditional_authorized"));
    assert.equal(conditional.events.filter(event => event.kind === "work_proposed").length, 1);

    await daemon.close();
    daemon = await startDaemon(data, 0);
    const restarted = await api<View>(path);
    assert.equal(restarted.taskState.mainline?.proposal?.eventId, proposalEvent.id);
    assert.equal(restarted.taskState.mainline?.pendingConditional?.status, "blocked");
    const second = await api<{ proposal: RoomProposal }>(path + "/proposal");
    assert.equal(second.proposal.eventId, proposalEvent.id);
    assert.equal(second.proposal.version, first.proposal.version);

    await api(path + "/messages", 409, "POST", { text: "@astra 按 A 做", proposalRef: { eventId: proposalEvent.id, version: 99 } });
    const order = { text:"@astra 按 A 做，暂不推送", requestId:"choose-a",
      proposalRef: { eventId: proposalEvent.id, version: first.proposal.version, selectedOptionId:"A" } };
    const conflicting = { ...order, proposalRef:{ ...order.proposalRef, selectedOptionId:"B" } };
    await api(path + "/messages", 409, "POST", conflicting);
    const orderEvent = await api<RoomEvent>(path + "/messages", 202, "POST", order);
    assert.equal((await api<RoomEvent>(path + "/messages", 202, "POST", order)).id,orderEvent.id);
    await api(path + "/messages", 409, "POST", conflicting);
    const active = await until(view, current => current.taskState.organization?.engineering?.stage === "implement" && !current.hasActiveJob,
      "authorized work did not reach implementation");
    const organization = active.taskState.organization!;
    assert.equal(organization.selectedOptionId, "A");
    assert(organization.operatorConstraints?.includes("暂不推送"));
    assert(organization.request.includes("先补 UV 6 个指标与 15 处打点"));
    assert(organization.request.includes("暂不推送"));
    assert.equal(active.taskState.mainline?.authorization?.status, "active");
    assert.equal(active.taskState.mainline?.authorization?.selectedOptionId, "A");
    assert.equal(active.taskState.mainline?.proposal?.status, "accepted");
    assert.equal(active.taskState.mainline?.pendingConditional?.status, "superseded");
    const astraPrompt = await readFile(join(root, `astra-prompt-${room.id}`), "utf8");
    assert(astraPrompt.includes("先补 UV 6 个指标与 15 处打点"));
    assert(astraPrompt.includes("暂不推送"));
    assert(astraPrompt.includes('"id":"A"'));
    assert.equal(active.events.filter(event => event.kind === "work_proposed").length, 1,
      "same-scope re-proposal must not create a second proposal");
    assert(active.events.some(event => event.kind === "agent_message" && event.contentText?.includes("同版方案不应再次提案")));

    await api(path + "/messages", 202, "POST", { text: "@neon REVIEW_PROPOSAL" });
    const reviewed = await settle("proposal review did not settle");
    assert.equal(reviewed.taskState.mainline?.proposal?.eventId, proposalEvent.id);
    const review = reviewed.taskState.mainline?.reviews.find(item => item.verdict === "disagree");
    assert(review && review.differences.includes("旧链路可能漏数"));
    assert(reviewed.taskState.organization?.materialEventIds?.includes(review.eventId));
    assert(reviewed.events.some(event => event.kind === "work_audit" && (event.payload as { stage?: string }).stage === "proposal_review"));
    assert.equal(reviewed.taskState.mainline?.authorization?.status, "active");
    assert(revision > 0);

    const conditionalText = "@astra 去吧，先查 ROW 和 TTP，两个字段都支持再改";
    // 模型只返回长答复、没有调用 propose_work 时，仍能从原件绑定明确选项。
    const plainOptions = await makeRoom("Neon 选项", summary);
    const messages = "/rooms/" + plainOptions.id + "/messages";
    await api(messages, 202, "POST", { text:"@neon LONG_ANSWER" });
    const offered = await settleRoom(plainOptions.id,"Neon did not finish");
    const candidate = offered.taskState.mainline?.proposal;
    assert.deepEqual(candidate?.options?.map(o => o.id), ["A","B"]);
    assert(!offered.taskState.mainline?.authorization);
    assert(!offered.events.some(e => e.kind === "work_proposed"));
    await api(messages, 409, "POST", { text:"@astra 去吧" });
    await api(messages, 202, "POST", { text:"@astra 就按 Neon 的 A 方案搞一下，B 后面再说" });
    const selected = await settleRoom(plainOptions.id,"Astra did not receive the chosen option");
    assert.equal(selected.taskState.organization?.conversationPlanEventId,candidate!.eventId);
    assert.equal(selected.taskState.organization?.selectedOptionId,"A");
    assert(selected.taskState.organization?.request.includes("先补 UV 6 个指标与 15 处打点"));
    assert(selected.taskState.organization?.operatorConstraints?.includes("B 后面再说"));
    const prepare = async (title: string, text: string, selectedOption?: string) => {
      const created = await makeRoom(title, text);
      const roomPath = "/rooms/" + created.id;
      if (selectedOption) await writeFile(join(root, `proposal-selected-${created.id}`), selectedOption);
      await api(roomPath + "/messages", 202, "POST", { text: "@neon MAKE_PROPOSAL" });
      const settled = await settleRoom(created.id, title + " proposal did not settle");
      const event = settled.events.find(item => item.kind === "work_proposed");
      assert(event, title + " proposal missing");
      await writeFile(join(root, `proposal-id-${created.id}`), String(event.id));
      return { room: created, path: roomPath, event, settled };
    };

    const passed = await prepare("Conditional pass", "Conditional Feature: 只做本地方案");
    await writeFile(join(root, `condition-mode-${passed.room.id}`), "files");
    const test = { command: process.execPath, args: ["--version"] };
    const conditionalRequest = await api<RoomEvent>(passed.path + "/messages", 202, "POST", {
      text: conditionalText, mode: "work", test,
      proposal: { eventId: passed.event.id, branch: "main", head: (await git("rev-parse", "HEAD")).stdout.trim(), newBranch: "feat/manual" },
    });
    const autoStarted = await until(() => roomView(passed.room.id), current =>
      current.taskState.organization?.engineering?.stage === "implement" && !current.hasActiveJob,
      "satisfied conditional did not auto-start");
    assert.equal(autoStarted.taskState.organization?.target?.defaultBranch, "feat/manual");
    assert.deepEqual(autoStarted.taskState.test, test);
    assert.equal(autoStarted.taskState.taskSourceEventId, conditionalRequest.id,
      "conditional auto-start must reuse the original explicit authorization event");
    assert.equal(autoStarted.taskState.mainline?.authorization?.requestEventId, conditionalRequest.id);
    assert.equal(autoStarted.taskState.mainline?.authorization?.status, "active");
    assert(autoStarted.events.some(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; satisfied?: boolean; proposalVersion?: number }).stage === "condition_check" &&
      (event.payload as { satisfied?: boolean }).satisfied === true &&
      (event.payload as { proposalVersion?: number }).proposalVersion === 1));
    assert(autoStarted.events.some(event => event.kind === "work_progress" &&
      (event.payload as { stage?: string; requestEventId?: number }).stage === "conditional_authorized" &&
      (event.payload as { requestEventId?: number }).requestEventId === conditionalRequest.id));
    assert.equal(autoStarted.events.filter(event => event.kind === "work_proposed").length, 1);
    assert((await readFile(join(root, `astra-prompt-${passed.room.id}`), "utf8")).includes("Conditional Feature"));

    // 同一条授权在不同时间点中止。先断言场景确实走到预期节点，再核对没有任何派工。
    for (const scenario of ["fail", "plain", "old", "hold", "after", "turnStop", "cancel", "error", "unrelated", "head", "missing"]) {
      const { room, path, event, settled } = await prepare("Conditional " + scenario, "Conditional Feature: 只做本地方案");
      const mode = scenario === "head" ? "hold" : scenario === "turnStop" ? "after" : scenario === "unrelated" ? "pass" : scenario;
      if (scenario === "unrelated") {
        const human = settled.events.find(e => e.kind === "human_message")!;
        await writeFile(join(root, "evidence-id-" + room.id), String(human.id));
      } else if (!["plain", "missing"].includes(mode)) await appendEvidence(room.id, event.id);
      await writeFile(join(root, "condition-mode-" + room.id), mode);
      await api(path + "/messages", 202, "POST", { text: conditionalText });
      if (mode === "hold" || mode === "after") {
        const marker = mode === "hold" ? "condition-started-" : "condition-reported-";
        await until(() => readFile(join(root, marker + room.id), "utf8").catch(() => ""), Boolean, scenario);
        if (scenario === "head") await git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "change baseline");
        else if (scenario === "turnStop") {
          const { liveTurns } = await api<{ liveTurns: { turnId: string }[] }>(path);
          await api(path + "/turns/" + liveTurns[0]!.turnId + "/stop", 200, "POST", {});
        } else await api(path + "/messages", 202, "POST", { text: "@astra 先停" });
        await writeFile(join(root, "condition-release-" + room.id), "release");
      }
      const result = await until(() => roomView(room.id), v =>
        !v.hasActiveJob && v.taskState.mainline?.pendingConditional?.status !== "pending", scenario);
      const check = result.taskState.mainline?.pendingConditional;
      assert.equal(check?.status, scenario === "old" ? "superseded" : "blocked", scenario);
      assert.equal(result.taskState.organization, undefined, scenario);
      assert(!result.events.some(e => e.kind === "agent_assigned" ||
        e.kind === "work_progress" && (e.payload as { stage: string }).stage === "conditional_authorized"), scenario);
      const audit = result.events.find(e => e.kind === "work_audit" && (e.payload as { stage: string }).stage === "condition_check");
      if (["plain", "hold", "unrelated", "missing"].includes(scenario)) assert(!audit, scenario);
      else assert.equal((audit?.payload as { satisfied?: boolean })?.satisfied, scenario !== "fail", scenario);
    }

    const withdrawn = await prepare("Withdrawn proposal", "Withdraw Feature: 只做本地方案");
    await api(withdrawn.path + "/messages", 202, "POST", { text: "@astra 先停，原来那版方案不用了" });
    const withdrawnResult = await settleRoom(withdrawn.room.id, "withdrawn proposal did not settle");
    assert.equal(withdrawnResult.taskState.mainline?.proposal?.status, "withdrawn");
    assert.deepEqual(await api<{ proposal?: RoomProposal }>(withdrawn.path + "/proposal"), {},
      "withdrawn mainline proposal must not fall back to the old event");

    const live = await prepare("Conditional live evidence", "Conditional Feature Live: 只做本地方案");
    await writeFile(join(root, `condition-mode-${live.room.id}`), "live");
    const liveRequest = await api<RoomEvent>(live.path + "/messages", 202, "POST", { text: conditionalText });
    const liveResult = await until(() => roomView(live.room.id), current =>
      current.taskState.organization?.engineering?.stage === "implement" && !current.hasActiveJob,
      "current-turn evidence did not release conditional work");
    const liveAudit = liveResult.events.find(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string }).stage === "condition_check")!;
    assert((liveAudit.payload as { evidenceEventIds: number[] }).evidenceEventIds[0]! > liveRequest.id);

    const cancelledProposal = await makeRoom("Cancelled proposal", "取消提案");
    await api("/rooms/" + cancelledProposal.id + "/messages", 202, "POST", { text: "@neon MAKE_PROPOSAL" });
    const closed = await settleRoom(cancelledProposal.id, "cancelled proposal");
    assert(!closed.taskState.mainline?.proposal && !closed.events.some(e => e.kind === "work_proposed"));
    const splitSummary = "背景说明。".repeat(400) + "\n\n| 方案 | 内容 | 目标 |\n| --- | --- | --- |\n" +
      "| **方案 A：先补打点** | 先补 UV 6 个指标与 15 处打点 | 留在 main 补打点 |\n" +
      "| **方案 B：另做升级** | 全局升级 | 新建分支 feat/global 做全局升级 |";
    const scoped = await prepare("Scoped option", splitSummary);
    await api(scoped.path + "/messages", 202, "POST", { text: "@astra 按 A 做，升级后面单独提 MR，先别推送" });
    const scopedResult = await until(() => roomView(scoped.room.id), current =>
      current.taskState.organization?.engineering?.stage === "implement" && !current.hasActiveJob,
      "scoped option did not start");
    assert.equal(scopedResult.taskState.organization?.selectedOptionId, "A");
    assert.equal(scopedResult.taskState.organization?.target?.defaultBranch, "main");
    assert(scopedResult.taskState.organization?.request.includes("先补 UV 6 个指标"));
    assert(!scopedResult.taskState.organization?.request.includes("全局升级"));
    assert(!scopedResult.taskState.organization?.request.includes("feat/global"));
    assert(scopedResult.taskState.organization?.operatorConstraints?.includes("升级后面单独提 MR"));
    assert(scopedResult.taskState.organization?.operatorConstraints?.includes("先别推送"));
    assert(scopedResult.taskState.organization?.operatorConstraints?.includes("仅修改本地项目"));
    assert.equal((await git("branch", "--list", "feat/global")).stdout.trim(), "");

    const modelChoice = await prepare("Model suggestion", splitSummary, "B");
    assert.equal(modelChoice.settled.taskState.mainline?.proposal?.selectedOptionId, undefined);
    assert.equal((modelChoice.event.payload as { selectedOptionId?: string }).selectedOptionId, "B");
    await api(modelChoice.path + "/messages", 409, "POST", { text: "@astra 去吧" });
    const modelChoiceResult = await settleRoom(modelChoice.room.id, "model suggestion unexpectedly started");
    assert.equal(modelChoiceResult.taskState.organization, undefined);

    const refConflict = await prepare("Reference conflict", splitSummary);
    await api(refConflict.path + "/messages", 409, "POST", { text: "执行", mode: "work", proposalRef:{eventId:refConflict.event.id} });
    await api(refConflict.path + "/messages", 409, "POST", { text: conditionalText, mode:"queue" });
    const refProposal = await api<{ proposal: RoomProposal }>(refConflict.path + "/proposal");
    const base = refProposal.proposal.branches[0]!;
    await api(refConflict.path + "/messages", 409, "POST", { text: "@astra 按 A 做", mode: "work",
      proposalRef: { eventId: refConflict.event.id, version: 1, selectedOptionId: "A" },
      proposal: { eventId: refConflict.event.id, version: 1, selectedOptionId: "B", branch: base.branch, head: base.head } });
    await api(refConflict.path + "/messages", 409, "POST", { text: "@astra 按 A 做", mode: "work",
      proposalRef: { eventId: refConflict.event.id, version: 1, selectedOptionId: "A" },
      proposal: { eventId: refConflict.event.id, version: 2, selectedOptionId: "A", branch: base.branch, head: base.head } });
    assert.equal((await settleRoom(refConflict.room.id, "reference conflict started work")).taskState.organization, undefined);

    const supplementRequest = { text: "给刚才的任务补上这组日志", requestId: "supplement-retry" };
    const supplementOne = await api<RoomEvent>(passed.path + "/messages", 202, "POST", supplementRequest);
    const supplementTwo = await api<RoomEvent>(passed.path + "/messages", 202, "POST", supplementRequest);
    assert.equal(supplementTwo.id, supplementOne.id);
    const supplemented = await settleRoom(passed.room.id, "supplement retry did not settle");
    assert(supplemented.taskState.organization?.materialEventIds?.includes(supplementOne.id));

    const steerRoom = await prepare("Steer retry", summary);
    await writeFile(join(root, `astra-hold-${steerRoom.room.id}`), "hold");
    await api(steerRoom.path + "/messages", 202, "POST", { text: "@astra 按 A 做" });
    await until(() => readFile(join(root, `astra-hold-started-${steerRoom.room.id}`), "utf8").catch(() => ""), Boolean,
      "steer room did not reach implementation");
    const steerRequest = { text: "顺手把监控打点修了，本分支先保证可用", requestId: "steer-retry" };
    const steerOne = await api<RoomEvent>(steerRoom.path + "/messages", 202, "POST", steerRequest);
    const steerTwo = await api<RoomEvent>(steerRoom.path + "/messages", 202, "POST", steerRequest);
    assert.equal(steerTwo.id, steerOne.id);
    await writeFile(join(root, `astra-hold-release-${steerRoom.room.id}`), "release");
    const steered = await settleRoom(steerRoom.room.id, "steer retry did not settle");
    assert(steered.taskState.mainline?.constraints.some(item => item.text.includes("顺手把监控打点修了")));
    assert(steered.taskState.organization?.operatorConstraints?.some(item => item.includes("顺手把监控打点修了")));

    const docRoom = await prepare("Neon document follow-up", summary);
    await api(docRoom.path + "/messages", 202, "POST", { text: "@neon DOC_QUESTION" });
    await settleRoom(docRoom.room.id, "Neon document question did not settle");
    await api(docRoom.path + "/messages", 202, "POST", { text: "去吧" });
    const docResult = await settleRoom(docRoom.room.id, "document follow-up did not settle");
    assert.equal(docResult.taskState.organization, undefined);
    assert(!docResult.events.some(event => event.kind === "work_progress" &&
      (event.payload as { stage?: string }).stage === "conditional_authorized"));
    assert(docResult.events.some(event => event.kind === "agent_message" && event.actorId === roles.neon!.id));

    const delegatedRoom = await makeRoom("Delegated review", "Delegation Feature");
    await api("/rooms/" + delegatedRoom.id, 200, "PATCH", { team: { neonRoleId: roles.neon!.id, astraRoleId: roles.astra!.id,
      subagentRoleIds: [roles.reviewer!.id, roles.astra!.id], maxConcurrency: 2 } });
    await writeFile(join(root, `astra-stage-${delegatedRoom.id}`), "begin");
    await api("/rooms/" + delegatedRoom.id + "/messages", 202, "POST", { text: "@astra 派 reviewer 做，完成后交你审" });
    const delegated = await settleRoom(delegatedRoom.id, "delegation did not settle");
    assert.deepEqual(delegated.taskState.organization?.delegation?.workerRoleIds, [roles.reviewer!.id]);
    assert.equal(delegated.taskState.organization?.delegation?.reviewerRoleId, roles.astra!.id);

    const neonConditional = await makeRoom("Neon conditional", "Neon Conditional Feature");
    await writeFile(join(root, `condition-mode-${neonConditional.id}`), "files");
    await api("/rooms/" + neonConditional.id + "/messages", 202, "POST", { text: "@neon MAKE_PROPOSAL" });
    const neonProposed = await settleRoom(neonConditional.id, "Neon conditional proposal did not settle");
    const neonProposal = neonProposed.events.find(event => event.kind === "work_proposed");
    assert(neonProposal);
    assert.equal(neonProposed.taskState.mainline?.proposal?.version, 1);
    await appendEvidence(neonConditional.id, neonProposal.id);
    const neonMessages = "/rooms/" + neonConditional.id + "/messages";
    await api(neonMessages, 202, "POST", { text: "@neon 去吧，先查 ROW 和 TTP，两个字段都支持再改" });
    const neonChecked = await settleRoom(neonConditional.id, "Neon conditional check did not settle");
    assert.equal(neonChecked.taskState.mainline?.pendingConditional?.status, "blocked");
    assert.equal(neonChecked.taskState.organization, undefined);
    assert(neonChecked.events.some(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; satisfied?: boolean }).stage === "condition_check" &&
      (event.payload as { satisfied?: boolean }).satisfied === true));
    assert(!neonChecked.events.some(event => event.kind === "work_progress" &&
      (event.payload as { stage?: string }).stage === "conditional_authorized"));
    assert.equal(neonChecked.taskState.mainline?.proposal?.status, "open");
    await api(neonMessages, 202, "POST", { text: "@astra 去吧，先查 ROW 和 TTP，两个字段都支持再改" });
    const astraApproved = await until(() => roomView(neonConditional.id), current =>
      current.taskState.organization?.engineering?.stage === "implement" && !current.hasActiveJob,
      "Astra did not auto-start after Neon verify-only check");
    assert.equal(astraApproved.taskState.mainline?.authorization?.status, "active");
    assert.equal(astraApproved.taskState.mainline?.proposal?.status, "accepted");
    assert.equal(astraApproved.taskState.mainline?.proposal?.version, 1);
    await api(neonMessages, 202, "POST", { text: "@reviewer 只读复核 REVIEW_ACCEPTED" });
    const acceptedReview = await settleRoom(neonConditional.id, "accepted proposal review did not settle");
    assert.equal(acceptedReview.taskState.mainline?.proposal?.status, "accepted");
    assert.equal(acceptedReview.taskState.mainline?.proposal?.version, 1);
    assert(acceptedReview.taskState.mainline?.reviews.some(review =>
      review.proposalEventId === neonProposal.id && review.roleId === roles.reviewer!.id));

    const conditionError = await makeRoom("Neon condition error", "Conditional Error Feature");
    await writeFile(join(root, `condition-error-${conditionError.id}`), "1");
    await api("/rooms/" + conditionError.id + "/messages", 202, "POST", { text: "@neon MAKE_PROPOSAL" });
    await settleRoom(conditionError.id, "Neon error proposal did not settle");
    await api("/rooms/" + conditionError.id + "/messages", 202, "POST", { text: "@neon 去吧，先查 ROW 和 TTP，两个字段都支持再改" });
    const errored = await settleRoom(conditionError.id, "Neon condition error did not settle");
    assert.equal(errored.taskState.mainline?.pendingConditional?.status, "blocked");
    assert.equal(errored.taskState.organization, undefined);
    assert.equal(await readFile(join(root, `condition-error-rejected-${conditionError.id}`), "utf8"), "1");
    assert.equal(errored.events.filter(event => event.kind === "paused").length, 1,
      "condition check failure must emit exactly one pause");

    const reviewRoom = await makeRoom("Review after explore", "Review Feature");
    await api("/rooms/" + reviewRoom.id + "/messages", 202, "POST", { text: "@neon MAKE_PROPOSAL" });
    const reviewProposed = await settleRoom(reviewRoom.id, "review proposal did not settle");
    const reviewProposal = reviewProposed.events.find(event => event.kind === "work_proposed");
    assert(reviewProposal);
    assert.equal(reviewProposed.taskState.mainline?.proposal?.status, "open");
    assert.equal(reviewProposed.taskState.mainline?.proposal?.version, 1);
    await api("/rooms/" + reviewRoom.id + "/messages", 202, "POST", { text: "@reviewer 只读复核 REVIEW_AFTER_EXPLORE" });
    const reviewDone = await settleRoom(reviewRoom.id, "review after explore did not settle");
    assert.equal(reviewDone.taskState.organization, undefined);
    assert.equal(reviewDone.taskState.mainline?.authorization, undefined);
    assert.equal(reviewDone.taskState.mainline?.proposal?.version, 1);
    assert(reviewDone.events.some(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; proposalEventId?: number; verdict?: string }).stage === "proposal_review" &&
      (event.payload as { proposalEventId?: number }).proposalEventId === reviewProposal.id &&
      (event.payload as { verdict?: string }).verdict === "disagree"));
    assert(reviewDone.taskState.mainline?.reviews.some(review =>
      review.proposalEventId === reviewProposal.id && review.roleId === roles.reviewer!.id));
    assert(!reviewDone.events.some(event => event.kind === "work_proposed" && event.actorId === roles.reviewer!.id));

    const oldRoom = await makeRoom("Late review history", "Old Proposal");
    await api("/rooms/" + oldRoom.id + "/messages", 202, "POST", { text: "@neon MAKE_PROPOSAL" });
    const oldSettled = await settleRoom(oldRoom.id, "old proposal did not settle");
    const oldProposal = oldSettled.events.find(event => event.kind === "work_proposed");
    assert(oldProposal);
    assert.equal(oldSettled.taskState.mainline?.proposal?.version, 1);
    await writeFile(join(root, `proposal-summary-${oldRoom.id}`), "New Proposal");
    await api("/rooms/" + oldRoom.id + "/messages", 202, "POST", { text: "@neon MAKE_PROPOSAL" });
    const newSettled = await settleRoom(oldRoom.id, "new proposal did not settle");
    const newProposal = newSettled.events.filter(event => event.kind === "work_proposed").at(-1);
    assert(newProposal && newProposal.id !== oldProposal.id);
    assert.equal(newSettled.taskState.mainline?.proposal?.version, (oldSettled.taskState.mainline?.proposal?.version ?? 0) + 1);
    await api("/rooms/" + oldRoom.id + "/messages", 202, "POST", {
      text: "@reviewer 只读复核 REVIEW_OLD_PROPOSAL",
      sourceEventIds: [oldProposal.id],
    });
    const late = await settleRoom(oldRoom.id, "late proposal opinion did not settle");
    assert.equal(late.taskState.mainline?.proposal?.eventId, newProposal.id);
    assert.equal(late.taskState.mainline?.proposal?.version, newSettled.taskState.mainline?.proposal?.version);
    assert(late.events.some(event => event.kind === "work_audit" &&
      (event.payload as { stage?: string; proposalEventId?: number }).stage === "proposal_review" &&
      (event.payload as { proposalEventId?: number }).proposalEventId === oldProposal.id));
    assert(!late.taskState.mainline?.reviews.some(review => review.proposalEventId === oldProposal.id));
    assert.equal(late.taskState.organization, undefined);
    assert.equal(late.taskState.mainline?.authorization, undefined);

    console.log("PASS P0 collaboration: markdown options, proposalRef, constraints, conditional lifecycle, evidence, target scoping, retries, delegation and proposalReview");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else {
  await verifyShared();
  await verifyBackend();
}
