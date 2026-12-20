import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { RoleProfile, RoomActivityUpdate, WsEnvelope } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";
import { taskRequest, turnTools } from "./fixtures/engineering.js";
import { configureTestRoom, installShortTaskTeam, runTaskPeer } from "./short-task-peer.js";

const fixtureFlag = "--room-notifications-acp";
const git = promisify(execFile);
type Activity = WsEnvelope<RoomActivityUpdate>;

async function fixture(handle: string) {
  if (handle === "writer") return runTaskPeer(async cwd => {
    await writeFile(join(cwd, "sample.txt"), "delivered\n");
    return "Fixture complete";
  });
  const sessionId = randomUUID();
  let endpoint = "";
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      const server = params.mcpServers[0];
      endpoint = server && "url" in server ? server.url : "";
      return { sessionId, modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }] } };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const text = params.prompt.map((part) => part.type === "text" ? part.text : "").join("\n");
      const packet = JSON.parse(text.split("\n").find(line => line.startsWith('{"version":1,"roomId":'))!) as { requestEventId: number };
      const request = taskRequest(text);
      if (request.includes("NOTIFICATION_FAILURE")) {
        throw new Error("Fixture room failed");
      }
      const { tools, call } = await turnTools(endpoint);
      if (request.includes("NOTIFICATION_PROPOSAL")) {
        assert(tools.includes("propose_work"));
        await call("propose_work", { goal: "确认范围", summary: "对照两次导出", worktree: "main",
          sourceEventIds: [], constraints: ["本地验证"] });
      } else if (request.includes("NOTIFICATION_DECISION")) {
        assert(tools.includes("escalate_functional"), "Decision fixture must run as the engineering lead");
        await call("escalate_functional", { question: "Which option?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] });
      } else if (tools.includes("begin_engineering")) {
        assert(tools.includes("report"), "Engineering diagnosis requires report");
        await call("report", {
          kind: "diagnosis", summary: "Fixture diagnosis", evidenceEventIds: [packet.requestEventId],
          limitations: ["Fixture notification scenario only"],
        });
      }
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: request.includes("NOTIFICATION_CHOICES")
          ? "方案 A：补监控；方案 B：新建分支" : "Fixture complete" },
      } });
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function until<T>(label: string, read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(20);
  }
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-notifications-")));
  const sockets: WebSocket[] = [];
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  async function api<T>(path: string, expected: number, method = "GET", body?: object): Promise<T> {
    const response = await fetch(daemon!.url + "/api" + path, {
      method, signal: AbortSignal.timeout(8000),
      ...(body && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
    const raw = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${raw}`);
    return JSON.parse(raw) as T;
  }
  async function workspace(name: string) {
    const repoRoot = join(root, name);
    await mkdir(repoRoot);
    await git("git", ["init", "--initial-branch=main", "--template="], { cwd: repoRoot });
    await writeFile(join(repoRoot, "sample.txt"), "original\n");
    await git("git", ["add", "sample.txt"], { cwd: repoRoot });
    await git("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "-m", "Initial"], { cwd: repoRoot });
    return api<WorkspaceRecord>("/workspaces", 201, "POST", { name, repoRoot });
  }
  async function subscribe(query: Record<string, string>) {
    const url = new URL("/ws", daemon!.url);
    url.protocol = "ws:";
    url.search = new URLSearchParams(query).toString();
    const socket = new WebSocket(url);
    sockets.push(socket);
    const frames: Activity[] = [];
    socket.addEventListener("message", ({ data }) => frames.push(JSON.parse(String(data)) as Activity));
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    return { socket, frames };
  }
  const roomPath = (room: RoomRecord) => `/rooms/${room.id}`;
  const send = (room: RoomRecord, text: string) => api(roomPath(room) + "/messages", 202, "POST",
    { text, ...(!text.startsWith("@") && { mode: "work" }) });
  const notices = (frames: Activity[], room: RoomRecord) => frames.filter(({ roomId, payload }) => roomId === room.id && payload.notice);
  const waitNotice = (frames: Activity[], room: RoomRecord, kind: NonNullable<RoomActivityUpdate["notice"]>) =>
    until(kind, () => notices(frames, room).find(({ payload }) => payload.notice === kind));
  try {
    daemon = await startDaemon(join(root, "state"), 0);
    const [primary, other] = await Promise.all([workspace("primary"), workspace("other")]);
    const createRoom = (space: WorkspaceRecord, title: string) =>
      api<RoomRecord>(`/workspaces/${space.id}/rooms`, 201, "POST", { title });
    const front = await createRoom(primary, "Front");
    const background = await createRoom(primary, "Background");
    const crossWorkspace = await createRoom(other, "Cross workspace");
    const register = (handle: string) => api<RoleProfile>("/roles", 201, "POST", {
      handle, displayName: handle, rolePrompt: "Notification test fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag, handle],
    });
    const writer = await register("writer");
    const dispatcher = await register("dispatcher");
    const team = await installShortTaskTeam(daemon.url, writer.id);
    for (const room of [front, background]) await configureTestRoom(daemon.url, room.id, { ...team, astraRoleId: dispatcher.id });
    await configureTestRoom(daemon.url, crossWorkspace.id, team);

    await send(front, "Finish a task before the subscription");
    const deadline = Date.now() + 8000;
    while (!(await api<RoomRecord>(roomPath(front) + "?diff=0", 200)).taskState.organization?.briefing) {
      assert(Date.now() < deadline, "Timed out waiting for the preexisting briefing");
      await delay(20);
    }
    const all = await subscribe({ workspaceActivity: "all" });
    const scoped = await subscribe({ workspaceId: primary.id });
    const frontStream = await subscribe({ roomId: front.id });

    await send(background, "NOTIFICATION_DECISION");
    const approval = await waitNotice(all.frames, background, "approval");
    assert.equal(approval.type, "workspace.room_activity");
    assert.equal(approval.payload.workspaceId, primary.id);
    assert.equal(approval.payload.title, background.title);
    assert.equal(approval.payload.status, "awaiting_approval");
    assert(approval.payload.lastActivityId);
    assert.deepEqual(await waitNotice(scoped.frames, background, "approval"), approval);
    assert.equal(notices(all.frames, front).length, 0);
    assert(frontStream.frames.every(({ roomId }) => roomId === front.id));

    await send(crossWorkspace, "Write the fixture");
    const delivery = await waitNotice(all.frames, crossWorkspace, "delivery");
    const crossFrames = all.frames.filter(({ roomId }) => roomId === crossWorkspace.id);
    const delivered = await api<{ events: RoomEvent[] }>(roomPath(crossWorkspace) + "?diff=0", 200);
    const commit = delivered.events.find(({ kind }) => kind === "commit_created");
    const briefing = delivered.events.find(({ kind }) => kind === "briefing");
    assert.equal(delivery.payload.workspaceId, other.id);
    assert.equal(delivery.payload.inboxGroup, "merge");
    assert(commit && briefing);
    assert.equal((commit.payload as { audience: string }).audience, "progress");
    assert(!crossFrames.some(({ payload }) => payload.lastActivityId === commit.id));
    assert.equal(delivery.payload.lastActivityId, briefing.id);
    assert.equal(notices(all.frames, crossWorkspace).length, 1);
    assert(!scoped.frames.some(({ roomId }) => roomId === crossWorkspace.id));

    all.socket.close();
    await once(all.socket, "close", { signal: AbortSignal.timeout(5000) });
    const reconnected = await subscribe({ workspaceActivity: "all" });
    await send(front, "NOTIFICATION_FAILURE");
    const failure = await waitNotice(reconnected.frames, front, "failure");
    assert.equal(failure.payload.status, "paused");
    assert.deepEqual(reconnected.frames.filter(({ payload }) => payload.notice), [failure]);

    await api(roomPath(front) + "/dismiss-notice", 200, "POST", {});
    await api(roomPath(front) + "/stop", 200, "POST");
    await api(roomPath(front) + "/task/reset", 200, "POST", {});
    await send(front, "Finish another task");
    const complete = await waitNotice(reconnected.frames, front, "completed");
    assert.deepEqual(notices(reconnected.frames, front), [failure, complete]);
    await send(front, "@dispatcher Direct reply");
    const reply = await waitNotice(reconnected.frames, front, "reply");
    await send(front, "@dispatcher NOTIFICATION_FAILURE");
    const replyFailure = await waitNotice(reconnected.frames, front, "reply_failed");
    assert.deepEqual(notices(reconnected.frames, front), [failure, complete, reply, replyFailure]);
    assert(reconnected.frames.some(({ payload }) => payload.status === "paused" && payload.lastActivityId && !payload.notice));
    console.log("Room notifications: all-workspace and scoped WS, approval, one delivery, failure, completion, reconnect and manual Stop passed");
  } finally {
    for (const socket of sockets) socket.close();
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixtureFlag) await fixture(process.argv[3]!);
else await verify();
