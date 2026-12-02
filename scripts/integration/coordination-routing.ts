import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const independent = "@astra @sol 各自独立检查导出空表，先各自给结果。";
const leaderDone = "Astra finished the coordination prompt";

type RoomView = RoomRecord & { events: RoomEvent[]; liveTurns: LiveTurn[]; sessions: Array<{ roleId: string }> };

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
      assert.equal(mode, "readonly", "This fixture authorizes no write turn");
      const prompt = params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
      const emit = (text: string) => client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });

      if (prompt.includes(independent)) {
        await emit(handle + " started independently.");
        await waitGate("release-parallel");
      } else if (handle === "astra" && !existsSync(join(control, "queue-ack"))) {
        await emit("Astra started coordinating. ");
        await waitGate("queue-handoff");
        assert(mcpUrl);
        const { target } = JSON.parse(await readFile(join(control, "room.json"), "utf8")) as { target: string };
        const response = await fetch(mcpUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "propose_handoff", arguments: { target_handle: target, task_summary: "Review the listed items in read-only mode" } },
          }),
          signal: AbortSignal.timeout(5000),
        });
        const result = await response.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
        assert(response.ok && result.result && !result.result.isError, JSON.stringify(result));
        const queued = JSON.parse(result.result.content?.[0]?.text ?? "{}") as { queued?: boolean; handoffId?: number };
        assert(queued.queued && queued.handoffId);
        await writeFile(join(control, "queue-ack"), String(queued.handoffId));
        await waitGate("release-astra");
        await emit(leaderDone);
      } else if (handle === "sol") {
        const { url, astra } = JSON.parse(await readFile(join(control, "room.json"), "utf8")) as { url: string; astra: string };
        const received = await fetch(url, { signal: AbortSignal.timeout(5000) }).then((response) => response.json()) as RoomView;
        assert(received.events.some(({ kind, actorId, contentText }) =>
          kind === "agent_message" && actorId === astra && contentText?.includes(leaderDone)),
          "Sol's ACP prompt started before Astra's completion was recorded");
        await emit("Sol reviewed the assigned items.");
      } else {
        await emit("Astra summarized Sol's review.");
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
  const git = async (...args: string[]) => (await run("git", args, { cwd: repo, windowsHide: true })).stdout.trimEnd();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(repo, "sample.txt"), "Fixture.\n");
    await git("add", "--all");
    await git("-c", "user.name=myHarness fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-m", "Fixture base");
    const head = await git("rev-parse", "HEAD");
    daemon = await startDaemon(join(root, "state"), 0);
    const base = daemon.url;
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
    const waitRoom = (roomId: string, label: string, match: (room: RoomView) => boolean) => until(label, async () => {
      const room = await get(roomId);
      assert(!["paused", "needs_check", "awaiting_approval", "coding", "auditing"].includes(room.status),
        `${label}: ${room.status} ${room.taskState.pauseReason ?? ""}`);
      return match(room) ? room : undefined;
    });

    async function verifySerial(
      resume: boolean, lead = astra, target = sol,
      input: { text: string } & Record<string, unknown> = { text: colloquial },
    ): Promise<void> {
      for (const gate of ["queue-handoff", "queue-ack", "release-astra"]) {
        await rm(join(root, gate), { force: true });
      }
      const serial = await newRoom(resume ? "Resume colloquial delegation" : "Colloquial turn delegation");
      const path = roomPath(serial.id);
      await writeFile(join(root, "room.json"), JSON.stringify({ url: base + path, astra: lead.id, target: target.handle }));
      await request(path + "/messages", resume ? { ...input, text: input.text + "\n3. 可以参考 @observer 的旧记录。" } : input, 202);
      const waitLeader = () => waitRoom(serial.id, "Astra's initial prompt", (room) =>
        room.liveTurns.some(({ roleId, text }) => roleId === lead.id && text.includes("started coordinating")));
      let before = await waitLeader();
      assert.deepEqual(before.liveTurns.map(({ roleId }) => roleId), [lead.id]);
      if (resume) {
        const previous = before.taskState.mandateEpoch;
        const stopped = await request<RoomRecord>(path + "/stop", {});
        assert.equal(stopped.status, "paused");
        assert(stopped.taskState.mandateEpoch > previous);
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
      const settled = await waitRoom(serial.id, "delegated Sol review and Astra summary", (room) => room.status === "idle");
      assert.deepEqual(settled.events.filter(({ kind, mandateEpoch }) => kind === "agent_message" && mandateEpoch === epoch)
        .map(({ actorId }) => actorId), [lead.id, target.id, lead.id]);
      assert(!settled.events.some(({ kind }) => kind === "direct_start" || kind === "commit_created"));
      assert.equal(settled.taskState.worktreePath, undefined);
      assert.equal(settled.taskState.writerRoleId, undefined);
    }

    await verifySerial(false);
    await verifySerial(true);

    const [lead, target] = await Promise.all([register("指挥官", "astra"), register("执行者", "sol")]);
    const quoted = ["\x60\x60\x60text", "@代码-1", "\x60\x60\x60", "\x60@行内_代码\x60", "me@company.test 中文@邮箱.test"].join("\n");
    const unicode = "可以，@指挥官 好的，交给 @执行者 做。\n" + quoted;
    assert.deepEqual(findRoleMentions(unicode).map(({ handle }) => handle), ["指挥官", "执行者"]);
    await verifySerial(false, lead, target, { text: unicode });
    await verifySerial(false, lead, target, {
      text: "只读检查导出逻辑", intent: "coordinate", coordinatorHandle: lead.handle, targetHandles: [target.handle],
    });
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
    console.log("Coordination routing: colloquial, Chinese, and explicit coordination wait for a real MCP handoff and ACP completion. Stop/Continue preserves the serial route, and explicit independent prompts overlap.");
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
