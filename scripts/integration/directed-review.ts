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
import type { RoleProfile, RoomEvent, RoomRecord } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { turnTools } from "./fixtures/engineering.js";

const run = promisify(execFile);
type View = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[] };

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
    return { ok: true, output: result.stdout.trim() };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    return { ok: false, output: (failure.stdout ?? failure.stderr ?? "").trim() };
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
      await call("report", { summary: "旧链路可能漏数", proposalReview: {
        proposalEventId, verdict: "disagree", differences: ["旧链路可能漏数"], evidenceEventIds: [evidence], impact: "会影响下载结果",
      } });
      reply = "已登记复核意见。";
    } else if (handle === "astra" && prompt.includes("directed read-only review")) {
      assert.equal(currentMode, "readonly");
      assert(tools.includes("report") && !tools.includes("explore") && !tools.includes("propose_work") &&
        !tools.includes("begin_engineering") && !tools.includes("submit_audit"));
      const reviewEventId = Number(await readFile(join(root, `review-id-${roomId}`), "utf8"));
      const evidence = Number(await readFile(join(root, `evidence-id-${roomId}`), "utf8"));
      const mode = (await readFile(join(root, `review-mode-${roomId}`), "utf8").catch(() => "adopt")).trim();
      const samplePath = (await readFile(join(root, `sample-path-${roomId}`), "utf8")).trim();
      const sample = await sampleCheck(samplePath);
      if (mode === "insufficient") {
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
        if (mode === "stop-after-report" || mode === "revise-after-report") {
          await writeFile(join(root, `review-reported-${roomId}`), "1");
          while (!(await readFile(join(root, `review-release-${roomId}`), "utf8").catch(() => ""))) await delay(25);
        }
      }
      reply = "定向复核已完成。";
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
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Harness");
    await git("config", "user.email", "review@example.invalid");
    await writeFile(join(repo, "main.txt"), "ROW enabled\nTTP enabled\n");
    await git("add", "--all");
    await git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    daemon = await startDaemon(data, 0);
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
    const prepareRoom = async (title: string, sample: string) => {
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

    const valid = await prepareRoom("Valid adopt", "other_column\nvalue\n");
    await writeFile(join(root, `review-mode-${valid.room.id}`), "adopt");
    const first = await api<RoomEvent>(valid.path + "/messages", 202, "POST", requestFor(valid, "review-adopt"));
    const duplicate = await api<RoomEvent>(valid.path + "/messages", 202, "POST", requestFor(valid, "review-adopt"));
    assert.equal(duplicate.id, first.id, "same request must return the original event");
    const adopted = await until(() => view(valid.room.id), current =>
      current.taskState.mainline?.reviews.find(item => item.eventId === valid.review.eventId)?.resolution?.verdict === "adopt",
    "adopt resolution did not settle");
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
    await addMaterial(insufficient.room.id, insufficient.path, "@neon 补充样本文件", "other_column\nvalue\n");
    await writeFile(join(root, `review-mode-${insufficient.room.id}`), "adopt");
    await api(insufficient.path + "/messages", 202, "POST", requestFor(insufficient, "review-insufficient-2"));
    const rechecked = await until(() => view(insufficient.room.id), current =>
      current.taskState.mainline?.reviews.find(item => item.eventId === insufficient.review.eventId)?.resolution?.verdict === "adopt",
    "manual recheck after new material did not settle");
    const recheckedReview = rechecked.taskState.mainline!.reviews.find(item => item.eventId === insufficient.review.eventId)!;
    assert.equal(recheckedReview.status, "adopted");
    const recheckedEvents = rechecked.events.filter(event => event.kind === "work_audit" &&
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
    } finally {
      await writeFile(reviseRelease, "1").catch(() => {});
    }

    console.log("PASS directed review: adopt, reject, insufficient, stop/revise late write, cross-room, duplicate request and normal-turn rejection");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
