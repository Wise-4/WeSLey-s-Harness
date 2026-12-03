import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { findRoleMentions, type LiveTurn, type RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const fixtureFlag = "--coordination-acp-fixture";
const colloquial = "@astra 可以，你指挥 @sol 去搞吧，可以一次搞多点需求\n1. 检查导出空表的问题。\n2. 汇总结果。";
const rsi = "@astra 你负责持续发现本 harness 产品的问题和code审计，指挥@sol 去落地实现";
const independent = "@astra @sol 各自独立检查导出空表，先各自给结果。";
const leaderDone = "Astra finished the coordination prompt";
const initial = "Fixture.\n";
const implemented = "Sol implemented the assigned fix.\n";
const prohibition = "禁止推送或合并。";

type RoomView = RoomRecord & { events: RoomEvent[]; liveTurns: LiveTurn[]; sessions: Array<{ roleId: string }>; pendingApprovals: unknown[] };
type FixtureRoom = { url: string; astra: string; target: string; delivery: boolean; request?: string; direct?: boolean };

async function until<T>(label: string, check: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await delay(25);
  }
  throw new Error("Timed out waiting for " + label);
}

async function fixture(handle: string, control: string): Promise<void> {
  const sessionId = randomUUID();
  let mode = "edit";
  let mcpUrl: string | undefined;
  let cwd: string;
  const waitGate = (name: string) => until(name, () => existsSync(join(control, name)) ? true : undefined);
  const peer = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion,
      agentCapabilities: { mcpCapabilities: { http: true } },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      const mcp = params.mcpServers.find((server) => server.name === "myharness-mcp");
      assert(mcp && "url" in mcp);
      mcpUrl = mcp.url;
      cwd = params.cwd;
      return {
        sessionId,
        modes: {
          currentModeId: mode,
          availableModes: [{ id: "readonly", name: "Read-only" }, { id: "edit", name: "Edit" }],
        },
      };
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => {
      assert.equal(params.sessionId, sessionId);
      mode = params.modeId;
      return {};
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      assert.equal(params.sessionId, sessionId);
      const prompt = params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
      const emit = (text: string) => client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });

      if (prompt.includes(independent)) {
        assert.equal(mode, "readonly");
        await emit(handle + " started independently.");
        await waitGate("release-parallel");
      } else if (handle === "astra" && !existsSync(join(control, "queue-ack"))) {
        assert.equal(mode, "readonly");
        await emit("Astra started coordinating. ");
        await waitGate("queue-handoff");
        assert(mcpUrl);
        const { target, delivery } = JSON.parse(await readFile(join(control, "room.json"), "utf8")) as FixtureRoom;
        const response = await fetch(mcpUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "propose_handoff", arguments: {
              target_handle: target, task_summary: delivery ? "Implement the assigned sample.txt fix" : "Review the listed items in read-only mode",
            } },
          }),
          signal: AbortSignal.timeout(5000),
        });
        const result = await response.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
        assert(response.ok && result.result && !result.result.isError, JSON.stringify(result));
        const queued = JSON.parse(result.result.content?.[0]?.text ?? "{}") as { queued?: boolean; handoffId?: number };
        assert(queued.queued && queued.handoffId);
        await writeFile(join(control, "queue-ack"), String(queued.handoffId));
        await waitGate("release-astra");
        await emit(leaderDone + (delivery ? "\n可放权。" : ""));
      } else {
        const { url, astra, delivery, direct, request } = JSON.parse(await readFile(join(control, "room.json"), "utf8")) as FixtureRoom;
        const received = await fetch(url, { signal: AbortSignal.timeout(5000) }).then((response) => response.json()) as RoomView;
        if (handle === "sol") {
          assert(direct || received.events.some(({ kind, actorId, contentText }) =>
            kind === "agent_message" && actorId === astra && contentText?.includes(leaderDone)),
            "Sol's ACP prompt started before Astra's completion was recorded");
          assert.equal(mode, delivery ? "edit" : "readonly");
          if (delivery) {
            if (!direct) {
              assert(received.taskState.activePlanVersion > 0 && !received.taskState.pendingPlan);
              assert(received.events.some(({ kind }) => kind === "plan_adopted"));
              if (request?.includes(prohibition)) assert(prompt.includes(prohibition));
            }
            assert(received.taskState.worktreePath);
            assert.equal(await realpath(cwd), await realpath(received.taskState.worktreePath));
            assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), initial);
            await writeFile(join(cwd, "sample.txt"), implemented);
            await emit(implemented);
          } else {
            await emit("Sol reviewed the assigned items.");
          }
        } else if (delivery && received.status === "auditing") {
          assert.equal(mode, "readonly");
          assert(received.taskState.worktreePath);
          assert.notEqual(await realpath(cwd), await realpath(received.taskState.worktreePath));
          assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), implemented);
          assert(!received.events.some(({ kind }) => kind === "commit_created"));
          await emit("AUDIT_PASS");
        } else {
          assert.equal(mode, "readonly");
          if (delivery) {
            assert(received.taskState.finalCommitSha);
            assert(received.events.some(({ kind, contentText }) => kind === "commit_created" &&
              contentText === received.taskState.finalCommitSha));
          }
          await emit(delivery ? "Astra summarized the audited commit." : "Astra summarized Sol's review.");
        }
      }
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await peer.closed;
}

async function verify(): Promise<void> {
  const run = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), "myharness-coordination-routing-"));
  const repo = join(root, "repo");
  const state = join(root, "state");
  const gitIn = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
  const git = (...args: string[]) => gitIn(repo, ...args);
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(repo, "sample.txt"), initial);
    await git("add", "--all");
    await git("-c", "user.name=myHarness fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-m", "Fixture base");
    const head = await git("rev-parse", "HEAD");
    daemon = await startDaemon(state, 0);
    let base = daemon.url;
    async function request<T>(path: string, body?: unknown, status = 200): Promise<T> {
      const signal = AbortSignal.timeout(5000);
      const response = await fetch(base + path, body === undefined ? { signal } : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
      });
      const result = await response.text();
      assert.equal(response.status, status, `${path}: ${result}`);
      return JSON.parse(result) as T;
    }
    const workspace = await request<WorkspaceRecord>("/api/workspaces", { name: "Coordination fixture", repoRoot: repo }, 201);
    const register = (handle: string, actor = handle) => request<RoleProfile>("/api/roles", {
      handle, displayName: handle, rolePrompt: "Coordination regression fixture",
      acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag, actor, root],
    }, 201);
    const [astra, sol] = await Promise.all([register("astra"), register("sol"), register("observer")]);
    const newRoom = (title: string) => request<RoomRecord>(`/api/workspaces/${workspace.id}/rooms`, { title }, 201);
    const roomPath = (roomId: string) => "/api/rooms/" + roomId;
    const get = (roomId: string) => request<RoomView>(roomPath(roomId) + "?diff=0");
    const waitRoom = (roomId: string, label: string, match: (room: RoomView) => boolean, delivery = false) => until(label, async () => {
      const room = await get(roomId);
      assert(!["paused", "needs_check"].includes(room.status) &&
        (room.status !== "awaiting_approval" || !!room.taskState.pendingPlan && delivery) &&
        (delivery || !["coding", "auditing"].includes(room.status)),
        `${label}: ${room.status} ${room.taskState.pauseReason ?? ""}`);
      return match(room) ? room : undefined;
    });

    async function assertCommit(settled: RoomView, writer: RoleProfile, auditor: RoleProfile): Promise<void> {
      const { worktreePath, finalCommitSha, writerRoleId, auditRoleId } = settled.taskState;
      assert(worktreePath && finalCommitSha);
      assert.equal(writerRoleId, writer.id);
      assert.equal(auditRoleId, auditor.id);
      assert.deepEqual(settled.pendingApprovals, []);
      const audit = settled.events.find(({ kind }) => kind === "audit_verdict");
      const commits = settled.events.filter(({ kind }) => kind === "commit_created");
      assert(audit && commits.length === 1 && audit.seq < commits[0]!.seq);
      assert.equal(audit.actorId, auditor.id);
      assert.equal((audit.payload as { pass: boolean }).pass, true);
      assert.equal(await readFile(join(worktreePath, "sample.txt"), "utf8"), implemented);
      assert.equal(await gitIn(worktreePath, "rev-parse", "HEAD"), finalCommitSha);
      assert.equal(await gitIn(worktreePath, "rev-parse", "HEAD^"), head);
      assert.equal(await gitIn(worktreePath, "status", "--porcelain"), "");
    }

    async function verifySerial({ title, input = { text: colloquial }, lead = astra, target = sol,
      resume, delivery = false, approval = "manual", restartPending = false }: {
      title: string; input?: { text: string } & Record<string, unknown>; lead?: RoleProfile; target?: RoleProfile;
      resume?: "stop" | "restart"; delivery?: boolean; approval?: "manual" | "reply" | "automatic" | "invalidate"; restartPending?: boolean;
    }): Promise<void> {
      for (const gate of ["queue-handoff", "queue-ack", "release-astra"]) {
        await rm(join(root, gate), { force: true });
      }
      const serial = await newRoom(title);
      const path = roomPath(serial.id);
      const writeFixtureRoom = () => writeFile(join(root, "room.json"), JSON.stringify({
        url: base + path, astra: lead.id, target: target.handle, delivery, request: input.text,
      } satisfies FixtureRoom));
      await writeFixtureRoom();
      await request(path + "/messages", input, 202);
      const waitLeader = () => waitRoom(serial.id, title + " · Astra's initial prompt", (room) =>
        room.liveTurns.some(({ roleId, text }) => roleId === lead.id && text.includes("started coordinating")));
      let before = await waitLeader();
      assert.deepEqual(before.liveTurns.map(({ roleId }) => roleId), [lead.id]);
      if (resume) {
        const previous = before.taskState.mandateEpoch;
        const stopped = await request<RoomRecord>(path + "/stop", {});
        assert.equal(stopped.status, "paused");
        assert(stopped.taskState.mandateEpoch > previous);
        if (resume === "restart") {
          await daemon!.close();
          daemon = await startDaemon(state, 0);
          base = daemon.url;
          const recovered = await get(serial.id);
          assert.equal(recovered.status, "paused");
          assert.equal(recovered.taskState.worktreePath, undefined);
          assert.equal(recovered.liveTurns.length, 0);
          await writeFixtureRoom();
        }
        await request(path + "/messages", { text: "继续" }, 202);
        before = await waitLeader();
        assert(before.taskState.mandateEpoch > stopped.taskState.mandateEpoch);
      }
      const epoch = before.taskState.mandateEpoch;
      assert.deepEqual(before.liveTurns.map(({ roleId }) => roleId), [lead.id]);
      assert.deepEqual(before.sessions.map(({ roleId }) => roleId), [lead.id]);
      await writeFile(join(root, "queue-handoff"), "");
      const queued = await waitRoom(serial.id, "real MCP queue", (room) => existsSync(join(root, "queue-ack")) &&
        room.events.some(({ kind, mandateEpoch }) => kind === "handoff_queued" && mandateEpoch === epoch));
      const handoffId = Number(await readFile(join(root, "queue-ack"), "utf8"));
      const handoff = queued.events.find(({ id }) => id === handoffId);
      assert.equal(handoff?.actorId, lead.id);
      assert.equal(handoff?.kind, "handoff_queued");
      assert.equal((handoff?.payload as { targetRoleId?: string }).targetRoleId, target.id);
      assert.deepEqual(queued.liveTurns.map(({ roleId }) => roleId), [lead.id]);
      assert.deepEqual(queued.sessions.map(({ roleId }) => roleId), [lead.id]);
      assert(!queued.events.some(({ kind, mandateEpoch }) => kind === "agent_message" && mandateEpoch === epoch));

      await writeFile(join(root, "release-astra"), "");
      if (delivery && approval !== "automatic") {
        const draft = await waitRoom(serial.id, title + " · proposed plan", (room) => room.status === "awaiting_approval" &&
          !!room.taskState.pendingPlan && !room.liveTurns.length, true);
        const pending = draft.taskState.pendingPlan!;
        assert.equal(pending.epoch, draft.taskState.mandateEpoch);
        assert.equal(pending.request, input.text);
        assert.equal(pending.coordinatorRoleId, lead.id);
        assert.equal(pending.writerRoleId, target.id);
        assert.equal(pending.auditRoleId, lead.id);
        assert.match(pending.summary, /Implement the assigned sample\.txt fix/);
        assert(draft.events.some(({ id }) => id === pending.sourceEventId));
        assert(draft.events.some(({ kind }) => kind === "plan_proposed"));
        assert.deepEqual(draft.pendingApprovals, []);
        assert.equal(draft.taskState.worktreePath, undefined);
        assert.equal(draft.taskState.activeWriterRoleId, undefined);
        assert(!draft.events.some(({ kind }) => kind === "plan_adopted" || kind === "test_result" || kind === "commit_created"));
        assert(!draft.sessions.some(({ roleId }) => roleId === target.id));
        if (restartPending) {
          await daemon!.close();
          daemon = await startDaemon(state, 0);
          base = daemon.url;
          await writeFixtureRoom();
          const recovered = await get(serial.id);
          assert.equal(recovered.taskState.pendingPlan?.sourceEventId, pending.sourceEventId);
          assert.equal(recovered.taskState.worktreePath, undefined);
          assert.deepEqual(recovered.liveTurns, []);
        }
        await request(path + "/messages", { text: "继续", intent: "continue" }, 409);
        if (approval === "invalidate") {
          const stopped = await request<RoomRecord>(path + "/stop", {});
          assert.equal(stopped.status, "paused");
          assert.equal(stopped.taskState.pendingPlan, undefined);
          assert(stopped.taskState.mandateEpoch > pending.epoch);
          await request(path + "/plans/adopt", { sourceEventId: pending.sourceEventId }, 409);
          const invalidated = await get(serial.id);
          assert(!invalidated.events.some(({ kind }) => kind === "plan_adopted" || kind === "commit_created"));
          assert.equal(invalidated.taskState.worktreePath, undefined);
          return;
        }
        if (approval === "reply") await request(path + "/messages", { text: "可放权，但不许 `git merge` 进 main" }, 202);
        else await request(path + "/plans/adopt", { sourceEventId: pending.sourceEventId }, 202);
      }
      const settled = await waitRoom(serial.id, title + " · finish", (room) => room.status === "idle", delivery);
      assert.deepEqual(settled.events.filter(({ kind, payload }) => kind === "agent_message" &&
        (payload as { stopReason?: string } | undefined)?.stopReason === "end_turn")
        .map(({ actorId }) => actorId), delivery ? [lead.id, target.id, lead.id, lead.id] : [lead.id, target.id, lead.id]);
      if (delivery) {
        assert.equal(settled.taskState.pendingPlan, undefined);
        assert.equal(settled.taskState.activePlanVersion, 1);
        assert.equal(settled.taskState.planApproval, approval === "manual" ? "confirm" : "delegated");
        if (input.text.includes(prohibition)) assert(settled.taskState.activePlanSummary.includes(prohibition));
        if (approval === "reply") assert(settled.taskState.activePlanSummary.includes("但不许 `git merge` 进 main"));
        const proposed = settled.events.filter(({ kind }) => kind === "plan_proposed");
        const adopted = settled.events.filter(({ kind }) => kind === "plan_adopted");
        const writer = settled.events.find(({ kind, actorId }) => kind === "agent_message" && actorId === target.id);
        assert(proposed.length === 1 && adopted.length === 1 && writer);
        assert(proposed[0]!.seq < adopted[0]!.seq && adopted[0]!.seq < writer.seq);
        assert.equal(adopted[0]!.actorType, approval === "manual" ? "human" : "system");
        await assertCommit(settled, target, lead);
      } else {
        assert(!settled.events.some(({ kind }) => kind === "direct_start" || kind === "commit_created"));
        assert.equal(settled.taskState.worktreePath, undefined);
        assert.equal(settled.taskState.writerRoleId, undefined);
      }
    }

    await verifySerial({ title: "Colloquial read-only delegation" });
    await verifySerial({ title: "Resume colloquial delegation", resume: "stop", input: {
      text: colloquial + "\n3. 可以参考 @observer 的旧记录。",
    } });
    await verifySerial({ title: "Default RSI waits for plan adoption", delivery: true, input: { text: rsi + "。" + prohibition } });
    await verifySerial({ title: "Operator delegates an existing draft", delivery: true, approval: "reply", input: { text: rsi + "。" + prohibition } });
    await verifySerial({ title: "Inline RSI autonomy", delivery: true, approval: "automatic", input: { text: rsi + "。可放权。" + prohibition } });
    await verifySerial({ title: "Inline full-process autonomy", delivery: true, approval: "automatic", input: { text: rsi + "。全程无需我的允许。" + prohibition } });
    await verifySerial({ title: "Negated autonomy still waits", delivery: true, input: { text: rsi + "。不可放权。" + prohibition } });
    await verifySerial({ title: "Stopped draft cannot be adopted", delivery: true, approval: "invalidate", input: { text: rsi } });
    await verifySerial({ title: "Pending confirmation survives restart", delivery: true, restartPending: true, input: { text: rsi } });
    await verifySerial({ title: "Structured plan delegation", delivery: true, approval: "automatic", input: {
      text: "处理 fixture 并给出审计结论。" + prohibition, intent: "coordinate", coordinatorHandle: "astra", targetHandles: ["sol"],
      roleHandle: "sol", auditHandle: "astra", planApproval: "delegated",
    } });
    await verifySerial({ title: "Explicit RSI delivery survives restart", delivery: true, resume: "restart", input: {
      text: "处理 fixture 并给出审计结论", intent: "coordinate", coordinatorHandle: "astra", targetHandles: ["sol"],
      roleHandle: "sol", auditHandle: "astra",
    } });

    const direct = await newRoom("Explicit direct start has no proposal gate");
    await writeFile(join(root, "queue-ack"), "direct");
    await writeFile(join(root, "room.json"), JSON.stringify({
      url: base + roomPath(direct.id), astra: astra.id, target: sol.handle, delivery: true, direct: true,
    } satisfies FixtureRoom));
    await request(roomPath(direct.id) + "/messages", {
      text: "@sol 修复 sample.txt", intent: "start", roleHandle: sol.handle, auditHandle: astra.handle,
    }, 202);
    const directDone = await waitRoom(direct.id, "direct local commit", (room) => room.status === "idle", true);
    assert(directDone.events.some(({ kind }) => kind === "direct_start"));
    assert(!directDone.events.some(({ kind }) => kind === "plan_proposed" || kind === "plan_adopted"));
    await assertCommit(directDone, sol, astra);
    for (const restriction of ["考虑", "不要"]) {
      await verifySerial({ title: "No write when " + restriction, input: {
        text: `@astra 你指挥 @sol 先调查。${restriction}安排 @sol 改、@astra 查。`,
      } });
    }

    const [lead, target] = await Promise.all([register("指挥官", "astra"), register("执行者", "sol")]);
    const quoted = ["\x60\x60\x60text", "@代码-1", "\x60\x60\x60", "\x60@行内_代码\x60", "me@company.test 中文@邮箱.test"].join("\n");
    const unicode = "可以，@指挥官 好的，交给 @执行者 做。\n" + quoted;
    assert.deepEqual(findRoleMentions(unicode).map(({ handle }) => handle), ["指挥官", "执行者"]);
    await verifySerial({ title: "Chinese handles skip quoted mentions", lead, target, input: { text: unicode } });
    await verifySerial({ title: "Explicit read-only coordination", lead, target, input: {
      text: "只读检查导出逻辑", intent: "coordinate", coordinatorHandle: lead.handle, targetHandles: [target.handle],
    } });
    const rejected = await newRoom("Ambiguous explicit coordination");
    await request(roomPath(rejected.id) + "/messages", {
      text: "检查导出逻辑", intent: "coordinate", coordinatorHandle: lead.handle, targetHandles: [target.handle],
      roleHandle: target.handle, auditHandle: target.handle,
    }, 400);
    assert.deepEqual((await get(rejected.id)).events, []);

    const parallel = await newRoom("Explicit independent investigation");
    await request(roomPath(parallel.id) + "/messages", { text: independent }, 202);
    const both = await waitRoom(parallel.id, "parallel ACP prompts", (room) =>
      room.liveTurns.filter(({ text }) => text.includes("started independently")).length === 2);
    assert.deepEqual(both.liveTurns.map(({ roleId }) => roleId).sort(), [astra.id, sol.id].sort());
    assert(!both.events.some(({ kind }) => kind === "agent_message" || kind === "handoff_queued"));
    await writeFile(join(root, "release-parallel"), "");
    const independentDone = await waitRoom(parallel.id, "both independent responses", (room) => room.status === "idle");
    assert.deepEqual(independentDone.events.filter(({ kind }) => kind === "agent_message").map(({ actorId }) => actorId).sort(),
      [astra.id, sol.id].sort());
    assert.equal(await git("rev-parse", "HEAD"), head);
    assert.equal(await git("status", "--porcelain"), "");
    assert.equal(await readFile(join(repo, "sample.txt"), "utf8"), initial);
    console.log("Coordination routing: manual and delegated RSI plans gated the writer, Stop invalidated an unapproved draft, recovery preserved pending consent, and explicit start still committed without a draft. Read-only and conditional requests did not write; independent prompts overlapped.");
  } finally {
    try {
      await daemon?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

if (process.argv[2] === fixtureFlag) {
  const [, , , handle, control] = process.argv;
  assert(handle && control);
  await fixture(handle, control);
} else {
  await verify();
}
