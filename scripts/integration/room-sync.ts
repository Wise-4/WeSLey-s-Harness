import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { RoomActivityUpdate, RoomFileSearch, RoomMainlineView, RoomMainline, RoomStateChanged, RoomSync, WorkspaceRoomsChanged, WsEnvelope } from "../../packages/shared/src/index.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store, type RoomEvent, type RoomEventInput, type RoomRecord, type WorkspaceRecord } from "../../packages/server/src/storage/store.js";
import { startHttpServer } from "../../packages/server/src/transport/http-server.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";

const git = promisify(execFile);

type WsServerClient = {
  readyState: number;
  listenerCount(event: string): number;
  terminate(): void;
};
type WsPrototype = {
  send(this: WsServerClient, data: string | Buffer, ...args: unknown[]): void;
  terminate(this: WsServerClient): void;
};
const serverWs = createRequire(new URL("../../packages/server/package.json", import.meta.url))("ws") as {
  WebSocket: { OPEN: number; prototype: WsPrototype };
};

type Daemon = Awaited<ReturnType<typeof openDaemon>>;
type RoomDetail = RoomRecord & {
  events: RoomEvent[];
  sync: RoomSync;
  streamSeq: number;
  liveTurns: unknown[];
  queue: unknown[];
  hasProposal: boolean;
  mainlineView?: RoomMainlineView;
  stateRevision?: number;
};
type SyncInitial = RoomStateChanged & { sync?: RoomSync; events?: RoomEvent[]; hasMoreEvents?: boolean; streamSeq?: number };

async function openDaemon(stateDir: string) {
  const store = new Store(join(stateDir, "data.sqlite"));
  const mcp = new McpBridge();
  const runtime = new RoomRuntime(store, stateDir, mcp);
  await runtime.recover();
  const server = await startHttpServer(runtime, (token, request, response) => mcp.handle(token, request, response), { port: 0 });
  mcp.setBaseUrl(server.url);
  runtime.startQueuedMessages();
  return {
    store, runtime, server, url: server.url,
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

async function gitRepo(path: string) {
  await mkdir(path);
  await git("git", ["init", "--initial-branch=main", "--template="], { cwd: path, windowsHide: true });
  await writeFile(join(path, "README.md"), "room sync fixture\n");
  await git("git", ["add", "README.md"], { cwd: path, windowsHide: true });
  await git("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-m", "Initial"], { cwd: path, windowsHide: true });
}

async function api<T>(daemon: Daemon, path: string, expected = 200, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(daemon.url + "/api" + path, {
    method, signal: AbortSignal.timeout(8000),
    ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${path}: ${text}`);
  return JSON.parse(text) as T;
}

function rawStatus(base: URL, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, base), { method: "GET", headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end();
  });
}

function upgradeStatus(base: URL, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, base), {
      method: "GET",
      headers: {
        Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"), ...headers,
      },
    }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      resolve(101);
    });
    request.on("error", reject);
    request.end();
  });
}

function rawUpgrade(base: URL, path: string): Promise<{ status: number; extra: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let destroy: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: { status: number; extra: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(error);
    };
    timer = setTimeout(() => {
      destroy?.();
      fail(new Error("Timed out waiting for websocket upgrade"));
    }, 5000);
    timer.unref();
    const request = httpRequest(new URL(path, base), {
      method: "GET",
      headers: {
        Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
      },
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => finish({ status: response.statusCode ?? 0, extra: body }));
    });
    request.on("upgrade", (response, socket, head) => {
      destroy = () => socket.destroy();
      const chunks: Buffer[] = [];
      if (head.length) chunks.push(head);
      socket.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      socket.on("error", () => {});
      socket.on("close", () => finish({ status: response.statusCode ?? 0, extra: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", error => fail(error));
    request.end();
  });
}

async function subscribe(daemon: Daemon, query: Record<string, string>, sockets: WebSocket[]) {
  const url = new URL("/ws", daemon.url);
  url.protocol = "ws:";
  url.search = new URLSearchParams(query).toString();
  const socket = new WebSocket(url);
  sockets.push(socket);
  const frames: WsEnvelope[] = [];
  socket.addEventListener("message", ({ data }) => frames.push(JSON.parse(String(data)) as WsEnvelope));
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  return { socket, frames };
}

async function closeSocket(socket: WebSocket) {
  if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) return;
  socket.close();
  await once(socket, "close", { signal: AbortSignal.timeout(3000) }).catch(() => {});
}

async function waitFrame<T extends WsEnvelope>(frames: T[], predicate: (frame: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = frames.find(predicate);
    if (found) return found;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(20);
  }
}

async function waitFrameCount<T extends WsEnvelope>(frames: T[], predicate: (frame: T) => boolean, count: number, label: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const matches = frames.filter(predicate);
    if (matches.length >= count) return matches[count - 1]!;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(20);
  }
}

async function waitUntil(label: string, condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(20);
  }
}

function emit(runtime: RoomRuntime, roomId: string, type: WsEnvelope["type"], payload: unknown) {
  runtime["core"].emit(roomId, type, payload);
}

function append(daemon: Daemon, roomId: string, kind: RoomEventInput["kind"], contentText?: string, payload?: unknown): RoomEvent {
  const room = daemon.store.rooms.getRoom(roomId)!;
  const actorType = kind === "human_message" ? "human" : kind === "agent_message" ? "agent" : "system";
  const actorId = actorType === "human" ? "operator" : actorType === "agent" ? "fixture-agent" : "daemon";
  const event = daemon.store.roomEvents.appendEvent(room, { kind, actorType, actorId, contentText, payload });
  emit(daemon.runtime, roomId, "event.appended", event);
  return event;
}

function directoryFrame(frame: WsEnvelope, roomId: string, action?: WorkspaceRoomsChanged["action"]) {
  if (frame.type !== "workspace.rooms_changed") return false;
  const payload = frame.payload as WorkspaceRoomsChanged;
  return payload.roomId === roomId && (!action || payload.action === action);
}

function activityFrame(frame: WsEnvelope, roomId: string, notice?: NonNullable<RoomActivityUpdate["notice"]>) {
  if (frame.type !== "workspace.room_activity" || frame.roomId !== roomId) return false;
  const payload = frame.payload as RoomActivityUpdate;
  return !notice || payload.notice === notice;
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "straw-room-sync-")));
  const primaryRepo = join(root, "primary-repo");
  const otherRepo = join(root, "other-repo");
  const stateDir = join(root, "state");
  const sockets: WebSocket[] = [];
  let daemon: Daemon | undefined;
  try {
    await Promise.all([gitRepo(primaryRepo), gitRepo(otherRepo)]);
    daemon = await openDaemon(stateDir);
    const primary = await api<WorkspaceRecord>(daemon, "/workspaces", 201, "POST", { name: "Primary", repoRoot: primaryRepo });
    const other = await api<WorkspaceRecord>(daemon, "/workspaces", 201, "POST", { name: "Other", repoRoot: otherRepo });
    const createRoom = (workspaceId: string, title: string) =>
      api<RoomRecord>(daemon!, `/workspaces/${workspaceId}/rooms`, 201, "POST", { title });

    const roomA = await createRoom(primary.id, "主线房间");
    assert.equal(roomA.stateRevision, 0);
    const stored = daemon.store.rooms.getRoom(roomA.id)!;
    const now = Date.now();
    const mainline: RoomMainline = {
      revision: 2,
      goal: { title: "原始目标", sourceEventId: 1, createdAt: now },
      constraints: [{ id: "c1", text: "只改房间同步", sourceEventId: 1, kind: "constraint", status: "active", createdAt: now }],
      proposal: { eventId: 1, version: 1, title: "待确认方案", status: "open", createdAt: now, options: [{ id: "A", label: "方案 A" }] },
      reviews: [{ eventId: 2, proposalEventId: 1, roleId: "reviewer", verdict: "disagree", differences: ["补齐边界"],
        evidenceEventIds: [], status: "open", createdAt: now }],
      updatedAt: now,
    };
    const organization: NonNullable<RoomRecord["taskState"]["organization"]> = {
      request: "主线测试", revisionCount: 0, phase: "decision", nodes: [],
      decision: { kind: "functional", id: "d1", question: "继续吗？", options: [] },
    };
    daemon.store.rooms.updateRoom({ ...stored, taskState: { ...stored.taskState, mainline, organization, inboxGroup: "decision" } });
    const expectedMainline: RoomMainlineView = {
      goal: "待确认方案", stage: "decision", constraints: ["只改房间同步"], needsDecision: true, openReviewCount: 1,
    };
    const listed = await api<RoomRecord[]>(daemon, `/workspaces/${primary.id}/rooms?archive=all`);
    const listedA = listed.find(room => room.id === roomA.id)!;
    const detailA = await api<RoomDetail>(daemon, `/rooms/${roomA.id}?includeDiff=false`);
    const mainlineSocket = await subscribe(daemon, { roomId: roomA.id }, sockets);
    const mainlineInitial = await waitFrame(mainlineSocket.frames, frame => frame.type === "room.state_changed" && frame.seq === 0,
      "mainline initial frame");
    assert.deepEqual(listedA.mainlineView, expectedMainline);
    assert.deepEqual(detailA.mainlineView, expectedMainline);
    assert.deepEqual((mainlineInitial.payload as RoomStateChanged).mainlineView, expectedMainline);
    assert.equal(listedA.stateRevision, 1);
    assert.equal(detailA.stateRevision, 1);
    assert.equal((mainlineInitial.payload as RoomStateChanged).stateRevision, 1);
    await closeSocket(mainlineSocket.socket);

    const roomB = await createRoom(primary.id, "同步房间 B");
    assert.equal(roomB.stateRevision, 0);
    const crossRoomEvent = append(daemon, roomB.id, "human_message", "同工作区别房间正文");

    assert.equal(await rawStatus(new URL(daemon.url), "/api/workspaces", { Origin: "http://example.invalid" }), 403);
    assert.equal(await rawStatus(new URL(daemon.url), "/api/workspaces", { Host: "example.invalid" }), 403);
    const roomWsPath = "/ws?roomId=" + encodeURIComponent(roomA.id);
    assert.equal(await upgradeStatus(new URL(daemon.url), roomWsPath, { Host: "example.invalid" }), 403);
    assert.equal(await upgradeStatus(new URL(daemon.url), roomWsPath, { Origin: "http://example.invalid" }), 403);
    assert.equal(await upgradeStatus(new URL(daemon.url), roomWsPath + "&afterEventId=0"), 400);
    assert.equal(await upgradeStatus(new URL(daemon.url), roomWsPath + "&afterEventId=0&stateRevision=-1"), 400);

    const all = await subscribe(daemon, { workspaceActivity: "all" }, sockets);
    const primarySub = await subscribe(daemon, { workspaceId: primary.id }, sockets);
    const otherSub = await subscribe(daemon, { workspaceId: other.id }, sockets);
    const roomSub = await subscribe(daemon, { roomId: roomA.id }, sockets);
    const directoryRoom = await createRoom(primary.id, "目录测试");
    await waitFrame(all.frames, frame => directoryFrame(frame, directoryRoom.id, "created"), "created directory frame");
    await waitFrame(primarySub.frames, frame => directoryFrame(frame, directoryRoom.id, "created"), "scoped created directory frame");
    assert.equal(otherSub.frames.some(frame => directoryFrame(frame, directoryRoom.id)), false);
    assert.equal(roomSub.frames.some(frame => directoryFrame(frame, directoryRoom.id)), false);

    const renamed = await api<RoomRecord>(daemon, `/rooms/${directoryRoom.id}`, 200, "PATCH", { title: "目录测试改名" });
    assert.equal(renamed.stateRevision, 1);
    await waitFrame(all.frames, frame => directoryFrame(frame, directoryRoom.id, "updated"), "renamed directory frame");
    const beforeSameTitle = all.frames.filter(frame => directoryFrame(frame, directoryRoom.id)).length;
    const sameTitle = await api<RoomRecord>(daemon, `/rooms/${directoryRoom.id}`, 200, "PATCH", { title: "目录测试改名" });
    assert.equal(sameTitle.stateRevision, 2);
    await delay(80);
    assert.equal(all.frames.filter(frame => directoryFrame(frame, directoryRoom.id)).length, beforeSameTitle,
      "non-directory updates must not broadcast workspace.rooms_changed");
    const archived = await api<RoomRecord>(daemon, `/rooms/${directoryRoom.id}/archive`, 200, "POST");
    assert.notEqual(archived.archivedAt ?? null, null);
    const restored = await api<RoomRecord>(daemon, `/rooms/${directoryRoom.id}/restore`, 200, "POST");
    assert.equal(restored.archivedAt ?? null, null);
    await waitFrameCount(all.frames, frame => directoryFrame(frame, directoryRoom.id, "updated"), 3, "archive/restore directory frames");
    await waitFrameCount(primarySub.frames, frame => directoryFrame(frame, directoryRoom.id, "updated"), 3, "scoped archive/restore frames");
    await api(daemon, `/rooms/${directoryRoom.id}`, 200, "DELETE");
    await waitFrame(all.frames, frame => directoryFrame(frame, directoryRoom.id, "deleted"), "deleted directory frame");
    await waitFrame(primarySub.frames, frame => directoryFrame(frame, directoryRoom.id, "deleted"), "scoped deleted directory frame");

    daemon.runtime.broadcast("operator.state_changed", { operatorId: "local", revision: 1 });
    const operatorFrame = await waitFrame(all.frames, frame => frame.type === "operator.state_changed", "operator state frame");
    assert.deepEqual(operatorFrame.payload, { operatorId: "local", revision: 1 });
    await delay(80);
    assert.equal(primarySub.frames.some(frame => frame.type === "operator.state_changed"), false);
    assert.equal(otherSub.frames.some(frame => frame.type === "operator.state_changed"), false);
    assert.equal(roomSub.frames.some(frame => frame.type === "operator.state_changed"), false);

    const first = append(daemon, roomA.id, "human_message", "第一条正文");
    const second = append(daemon, roomA.id, "agent_message", "第二条正文", { sideDiscussion: true, stopReason: "end_turn" });
    const baseline = await api<RoomDetail>(daemon, `/rooms/${roomA.id}?includeDiff=false`);
    assert.equal(baseline.sync.mode, "snapshot");
    assert.deepEqual(baseline.events.map(event => event.id), [first.id, second.id]);
    const oldClient = await subscribe(daemon, { roomId: roomA.id }, sockets);
    const oldInitial = await waitFrame(oldClient.frames, frame => frame.type === "room.state_changed" && frame.seq === 0,
      "old client initial frame");
    assert.equal((oldInitial.payload as SyncInitial).sync, undefined);
    assert.equal((oldInitial.payload as RoomStateChanged).stateRevision, baseline.stateRevision);
    assert.deepEqual((oldInitial.payload as RoomStateChanged).mainlineView, expectedMainline);
    await closeSocket(oldClient.socket);

    const cursor = { afterEventId: second.id, stateRevision: baseline.stateRevision! };
    const live = await subscribe(daemon, { roomId: roomA.id, afterEventId: String(cursor.afterEventId), stateRevision: String(cursor.stateRevision) }, sockets);
    const liveInitial = await waitFrame(live.frames, frame => frame.type === "room.state_changed" && frame.seq === 0, "cursor initial frame");
    assert.equal((liveInitial.payload as SyncInitial).sync?.mode, "incremental");
    assert.deepEqual((liveInitial.payload as SyncInitial).events, []);
    await closeSocket(live.socket);
    const single = append(daemon, roomA.id, "agent_message", "断线单条正文", { sideDiscussion: true, stopReason: "end_turn" });
    const delta = await api<RoomDetail>(daemon,
      `/rooms/${roomA.id}?includeDiff=false&afterEventId=${cursor.afterEventId}&stateRevision=${cursor.stateRevision}`);
    assert.equal(delta.sync.mode, "incremental");
    assert.deepEqual(delta.events.map(event => event.id), [single.id]);
    assert.equal(delta.events[0]!.contentText, "断线单条正文");
    assert.equal(delta.stateRevision, cursor.stateRevision);
    assert(Array.isArray(delta.liveTurns) && Array.isArray(delta.queue));
    const reconnected = await subscribe(daemon,
      { roomId: roomA.id, afterEventId: String(cursor.afterEventId), stateRevision: String(cursor.stateRevision) }, sockets);
    const reconnectedInitial = await waitFrame(reconnected.frames, frame => frame.type === "room.state_changed" && frame.seq === 0,
      "reconnected cursor frame");
    assert.equal((reconnectedInitial.payload as SyncInitial).sync?.mode, "incremental");
    assert.deepEqual((reconnectedInitial.payload as SyncInitial).events?.map(event => event.id), [single.id]);
    const pushed = append(daemon, roomA.id, "agent_message", "重连后推送", { sideDiscussion: true, stopReason: "end_turn" });
    const pushedFrame = await waitFrame(reconnected.frames, frame => frame.type === "event.appended" &&
      (frame.payload as RoomEvent).id === pushed.id, "reconnected event push");
    assert.equal((pushedFrame.payload as RoomEvent).roomId, roomA.id);
    await closeSocket(reconnected.socket);

    for (let index = 0; index < 61; index++) append(daemon, roomA.id, "human_message", `超窗 ${index}`);
    const overWindow = await api<RoomDetail>(daemon,
      `/rooms/${roomA.id}?includeDiff=false&afterEventId=${single.id}&stateRevision=${cursor.stateRevision}`);
    assert.equal(overWindow.sync.mode, "snapshot");
    assert.equal(overWindow.events.length, 60);
    assert.equal(overWindow.events.at(-1)!.contentText, "超窗 60");
    assert.equal(overWindow.events.some(event => event.id === single.id), false);

    const crossRoom = await api<RoomDetail>(daemon,
      `/rooms/${roomA.id}?includeDiff=false&afterEventId=${crossRoomEvent.id}&stateRevision=${cursor.stateRevision}`);
    assert.equal(crossRoom.sync.mode, "snapshot");
    assert(crossRoom.events.every(event => event.roomId === roomA.id));
    assert.equal(crossRoom.events.some(event => event.id === crossRoomEvent.id), false);

    const roomBEvent = append(daemon, roomB.id, "human_message", "状态房间正文");
    const roomBSnapshot = await api<RoomDetail>(daemon, `/rooms/${roomB.id}?includeDiff=false`);
    const roomBCursor = { afterEventId: roomBEvent.id, stateRevision: roomBSnapshot.stateRevision! };
    const roomBStream = await subscribe(daemon, { roomId: roomB.id }, sockets);
    const roomBRenamed = await api<RoomRecord>(daemon, `/rooms/${roomB.id}`, 200, "PATCH", { title: "只改状态" });
    assert.equal(roomBRenamed.stateRevision, roomBCursor.stateRevision + 1);
    const stateFrame = await waitFrame(roomBStream.frames, frame => frame.type === "room.state_changed" &&
      (frame.payload as RoomStateChanged).stateRevision === roomBRenamed.stateRevision, "state-only room frame");
    assert.equal(stateFrame.roomId, roomB.id);
    assert.equal((stateFrame.payload as RoomStateChanged).stateRevision, roomBCursor.stateRevision + 1);
    const stateOnly = await api<RoomDetail>(daemon,
      `/rooms/${roomB.id}?includeDiff=false&afterEventId=${roomBCursor.afterEventId}&stateRevision=${roomBCursor.stateRevision}`);
    assert.equal(stateOnly.sync.mode, "incremental");
    assert.deepEqual(stateOnly.events, []);
    assert.equal(stateOnly.title, "只改状态");
    assert.equal(stateOnly.stateRevision, roomBCursor.stateRevision + 1);
    await closeSocket(roomBStream.socket);

    const batchA = await createRoom(primary.id, "批量 A");
    const batchB = await createRoom(primary.id, "批量 B");
    const batch = await api<{ archivedRooms: number }>(daemon, "/maintenance/archive", 200, "POST",
      { before: Date.now(), workspaceId: primary.id, roomIds: [batchA.id, batchB.id], confirm: true });
    assert.equal(batch.archivedRooms, 2);
    await waitFrame(all.frames, frame => directoryFrame(frame, batchA.id, "updated"), "batch archive A frame");
    await waitFrame(all.frames, frame => directoryFrame(frame, batchB.id, "updated"), "batch archive B frame");
    await waitFrame(primarySub.frames, frame => directoryFrame(frame, batchA.id, "updated"), "scoped batch archive A frame");
    await waitFrame(primarySub.frames, frame => directoryFrame(frame, batchB.id, "updated"), "scoped batch archive B frame");
    assert.equal(otherSub.frames.some(frame => directoryFrame(frame, batchA.id) || directoryFrame(frame, batchB.id)), false);
    for (const id of [batchA.id, batchB.id]) {
      const archivedRoom: RoomDetail = await api<RoomDetail>(daemon, `/rooms/${id}?includeDiff=false`);
      assert.notEqual(archivedRoom.archivedAt ?? null, null);
      assert.equal(archivedRoom.stateRevision, 1);
    }

    append(daemon, roomB.id, "decision_requested", "是否继续", { id: "d1", kind: "functional", question: "是否继续", options: [] });
    const p0 = await waitFrame(all.frames, frame => activityFrame(frame, roomB.id, "approval"), "P0 activity");
    assert.equal((p0.payload as RoomActivityUpdate).attention, "P0");
    assert.deepEqual(await waitFrame(primarySub.frames, frame => activityFrame(frame, roomB.id, "approval"), "scoped P0 activity"), p0);
    append(daemon, roomB.id, "briefing", "已完成", { summary: "已完成" });
    const p1 = await waitFrame(all.frames, frame => activityFrame(frame, roomB.id, "completed"), "P1 activity");
    assert.equal((p1.payload as RoomActivityUpdate).attention, "P1");
    append(daemon, roomB.id, "agent_message", "普通回复", { sideDiscussion: true, stopReason: "end_turn" });
    const p2 = await waitFrame(all.frames, frame => activityFrame(frame, roomB.id, "reply"), "P2 activity");
    assert.equal((p2.payload as RoomActivityUpdate).attention, "P2");
    assert.equal(otherSub.frames.some(frame => frame.type === "workspace.room_activity" && frame.roomId === roomB.id), false);

    const attentionRoom = await createRoom(primary.id, "注意力回归");
    const proposalSource = append(daemon, attentionRoom.id, "work_proposed", "开放方案", {
      summary: "开放方案", options: [{ id: "A", label: "方案 A" }],
    });
    const storedAttention = daemon.store.rooms.getRoom(attentionRoom.id)!;
    const openMainline: RoomMainline = {
      revision: 1, constraints: [], reviews: [], updatedAt: proposalSource.createdAt,
      goal: { title: "开放方案", sourceEventId: proposalSource.id, createdAt: proposalSource.createdAt },
      proposal: { eventId: proposalSource.id, version: 1, title: "开放方案", status: "open", createdAt: proposalSource.createdAt,
        options: [{ id: "A", label: "方案 A" }] },
    };
    daemon.store.rooms.updateRoom({ ...storedAttention, taskState: { ...storedAttention.taskState, mainline: openMainline } });
    const openActivityEvent = append(daemon, attentionRoom.id, "agent_message", "开放方案事件", { sideDiscussion: true, stopReason: "end_turn" });
    const openActivity = await waitFrame(all.frames, frame => activityFrame(frame, attentionRoom.id) &&
      (frame.payload as RoomActivityUpdate).lastActivityId === openActivityEvent.id, "open proposal P0 activity");
    assert.equal((openActivity.payload as RoomActivityUpdate).attention, "P0");
    assert.equal((openActivity.payload as RoomActivityUpdate).notice, "reply");

    const conditionalRequest = append(daemon, attentionRoom.id, "human_message", "前置条件核对");
    const currentAttention = daemon.store.rooms.getRoom(attentionRoom.id)!;
    const blockedMainline: RoomMainline = {
      ...openMainline,
      proposal: { ...openMainline.proposal!, status: "accepted", selectedOptionId: "A" },
      pendingConditional: {
        requestEventId: conditionalRequest.id, proposalEventId: proposalSource.id, proposalVersion: 1, selectedOptionId: "A",
        premises: ["前置条件"], allowNext: "verify_then_work", status: "blocked", createdAt: conditionalRequest.createdAt,
      },
    };
    daemon.store.rooms.updateRoom({ ...currentAttention, taskState: { ...currentAttention.taskState, mainline: blockedMainline } });
    const blockedActivityEvent = append(daemon, attentionRoom.id, "agent_message", "blocked 事件", { sideDiscussion: true, stopReason: "end_turn" });
    const blockedActivity = await waitFrame(all.frames, frame => activityFrame(frame, attentionRoom.id) &&
      (frame.payload as RoomActivityUpdate).lastActivityId === blockedActivityEvent.id, "blocked condition P0 activity");
    assert.equal((blockedActivity.payload as RoomActivityUpdate).attention, "P0");
    assert.equal((blockedActivity.payload as RoomActivityUpdate).notice, "reply");

    const beforeInterrupted = daemon.store.rooms.getRoom(attentionRoom.id)!;
    daemon.store.rooms.updateRoom({ ...beforeInterrupted, status: "interrupted_on_restart", updatedAt: Date.now(),
      taskState: { ...beforeInterrupted.taskState, inboxGroup: "decision", mainline: undefined } });
    const interrupted = daemon.store.rooms.getRoom(attentionRoom.id)!;
    const runtime = daemon.runtime;
    emit(runtime, attentionRoom.id, "room.state_changed", runtime["core"].projection.roomState(interrupted));
    const interruptedActivity = await waitFrame(all.frames, frame => activityFrame(frame, attentionRoom.id) &&
      (frame.payload as RoomActivityUpdate).status === "interrupted_on_restart", "interrupted_on_restart P0 activity");
    assert.equal((interruptedActivity.payload as RoomActivityUpdate).attention, "P0");

    const deliveryRoom = await createRoom(primary.id, "交付注意力回归");
    const storedDelivery = daemon.store.rooms.getRoom(deliveryRoom.id)!;
    const deliveryHead = (await git("git", ["rev-parse", "HEAD"], { cwd: primaryRepo, windowsHide: true })).stdout.trim();
    const deliveryTree = (await git("git", ["rev-parse", "HEAD^{tree}"], { cwd: primaryRepo, windowsHide: true })).stdout.trim();
    const deliveryIndexTree = (await git("git", ["write-tree"], { cwd: primaryRepo, windowsHide: true })).stdout.trim();
    const deliveryTest = { command: "git", args: ["status", "--short"], timeoutMs: 5000 };
    const deliveryStatus = await git("git", deliveryTest.args, { cwd: primaryRepo, windowsHide: true });
    const deliveryFiles = (await git("git", ["diff", "--name-only", "HEAD"], { cwd: primaryRepo, windowsHide: true }))
      .stdout.trim().split(/\r?\n/u).filter(Boolean);
    const deliveryStat = (await git("git", ["diff", "--stat", "HEAD"], { cwd: primaryRepo, windowsHide: true })).stdout.trimEnd();
    daemon.store.rooms.updateRoom({ ...storedDelivery, taskState: { ...storedDelivery.taskState,
      finalCommitSha: deliveryHead,
      organization: { flowVersion: 9, request: "delivery", revisionCount: 0, phase: "done", nodes: [],
        evidence: { head: deliveryHead, tree: deliveryTree, indexTree: deliveryIndexTree, files: deliveryFiles, stat: deliveryStat,
          verification: JSON.stringify([deliveryTest.command, ...deliveryTest.args]) + " exit=0\n" + deliveryStatus.stdout,
          exitCode: 0, test: deliveryTest } } } });
    const deliveryEvent = append(daemon, deliveryRoom.id, "briefing", "交付完成", { summary: "交付完成" });
    const deliveryActivity = await waitFrame(all.frames, frame => activityFrame(frame, deliveryRoom.id) &&
      (frame.payload as RoomActivityUpdate).lastActivityId === deliveryEvent.id, "delivery P1 activity");
    assert.equal((deliveryActivity.payload as RoomActivityUpdate).notice, "delivery");
    assert.equal((deliveryActivity.payload as RoomActivityUpdate).attention, "P1");

    const originalGetRoom = runtime.getRoom;
    const originalRoomState = runtime.roomState;
    const readRoom = runtime.getRoom.bind(runtime);
    const readRoomState = runtime.roomState.bind(runtime);
    const wsProto = serverWs.WebSocket.prototype;
    const originalTerminate = wsProto.terminate;
    let roomReads = 0;
    let initFailureInjected = false;
    const terminatedClients: WsServerClient[] = [];
    runtime.getRoom = (id) => {
      roomReads += 1;
      return readRoom(id);
    };
    runtime.roomState = (room, jobs) => {
      if (!initFailureInjected) {
        initFailureInjected = true;
        throw new Error("injected websocket initialization failure");
      }
      return readRoomState(room, jobs);
    };
    wsProto.terminate = function (this: WsServerClient) {
      terminatedClients.push(this);
      return originalTerminate.call(this);
    };
    let failedUpgrade: { status: number; extra: string } | undefined;
    try {
      failedUpgrade = await rawUpgrade(new URL(daemon.url), "/ws?roomId=" + encodeURIComponent(roomB.id));
    } finally {
      runtime.getRoom = originalGetRoom;
      runtime.roomState = originalRoomState;
      wsProto.terminate = originalTerminate;
    }
    assert(initFailureInjected, "initialization failure must be injected after upgrade");
    assert(failedUpgrade);
    assert.equal(failedUpgrade!.status, 101);
    assert.equal(failedUpgrade!.extra, "", "initialization failure after upgrade must not write an HTTP response");
    assert.equal(roomReads, 1, "room websocket handshake must not read the room twice");
    assert.equal(terminatedClients.length, 1);
    assert.equal(terminatedClients[0]!.listenerCount("message"), 0, "failed initialization must release diff-watch listeners");
    const healthyRoom = await subscribe(daemon, { roomId: roomB.id }, sockets);
    await waitFrame(healthyRoom.frames, frame => frame.type === "room.state_changed" && frame.seq === 0,
      "room reconnect after initialization failure");
    await closeSocket(healthyRoom.socket);

    const sendA = await subscribe(daemon, { roomId: roomB.id }, sockets);
    const sendB = await subscribe(daemon, { roomId: roomB.id }, sockets);
    await waitFrame(sendA.frames, frame => frame.type === "room.state_changed" && frame.seq === 0, "send failure subscriber A initial");
    await waitFrame(sendB.frames, frame => frame.type === "room.state_changed" && frame.seq === 0, "send failure subscriber B initial");
    const sendMarker = "单连接发送故障-" + Date.now();
    const originalSend = wsProto.send;
    let failedServerClient: WsServerClient | undefined;
    wsProto.send = function (this: WsServerClient, data: string | Buffer, ...args: unknown[]) {
      if (!failedServerClient && typeof data === "string" && data.includes(sendMarker)) {
        failedServerClient = this;
        throw new Error("injected single-client send failure");
      }
      return originalSend.call(this, data, ...args);
    };
    try {
      const failedEvent = append(daemon, roomB.id, "agent_message", sendMarker, { sideDiscussion: true, stopReason: "end_turn" });
      const hasEvent = (view: typeof sendA) => view.frames.some(frame => frame.type === "event.appended" &&
        (frame.payload as RoomEvent).id === failedEvent.id);
      await waitUntil("surviving room subscriber after send failure", () => hasEvent(sendA) || hasEvent(sendB));
      const survivors = [sendA, sendB].filter(hasEvent);
      assert.equal(survivors.length, 1, "one failed client must not block other room subscribers");
      const failedSubscriber = survivors[0] === sendA ? sendB : sendA;
      await waitUntil("failed websocket client to close", () => failedSubscriber.socket.readyState === WebSocket.CLOSED);
      assert(failedServerClient && failedServerClient.readyState !== serverWs.WebSocket.OPEN,
        "bad server-side client must be closed after send failure");
      const followUp = append(daemon, roomB.id, "agent_message", "发送故障后继续-" + Date.now(), { sideDiscussion: true, stopReason: "end_turn" });
      await waitFrame(survivors[0]!.frames, frame => frame.type === "event.appended" && (frame.payload as RoomEvent).id === followUp.id,
        "follow-up event after send failure");
      await waitFrame(all.frames, frame => activityFrame(frame, roomB.id) &&
        (frame.payload as RoomActivityUpdate).lastActivityId === followUp.id, "workspace activity after send failure");
    } finally {
      wsProto.send = originalSend;
      await closeSocket(sendA.socket);
      await closeSocket(sendB.socket);
    }

    const multi = await api<WorkspaceRecord>(daemon, "/workspaces", 201, "POST", {
      name: "多项目文件", projectRoots: [primaryRepo, otherRepo], primaryProjectRoot: primaryRepo,
    });
    const multiRoom = await createRoom(multi.id, "多项目搜索");
    const multiSearch = await api<RoomFileSearch>(daemon, `/rooms/${multiRoom.id}/files?source=repo&query=README`);
    assert.deepEqual(new Set(multiSearch.hits?.map(hit => hit.project)), new Set([primaryRepo, otherRepo]));
    assert.equal(multiSearch.hits?.every(hit => hit.path === "README.md" && !!hit.projectName), true);
    await api(daemon, "/rooms/missing-room/files?source=repo&query=README", 404);
    await api(daemon, `/workspaces/${multi.id}`, 200, "DELETE");
    await api(daemon, `/rooms/${multiRoom.id}/files?source=repo&query=README`, 404);
    await api(daemon, `/rooms/${multiRoom.id}/files?source=repo`, 404);

    const beforeRestart = await api<RoomDetail>(daemon, `/rooms/${roomB.id}?includeDiff=false`);
    assert(beforeRestart.streamSeq > 0);
    for (const socket of [all.socket, primarySub.socket, otherSub.socket, roomSub.socket]) await closeSocket(socket);
    await daemon.close();
    daemon = undefined;
    daemon = await openDaemon(stateDir);
    const afterRestart = await api<RoomDetail>(daemon, `/rooms/${roomB.id}?includeDiff=false`);
    assert.equal(afterRestart.stateRevision, beforeRestart.stateRevision);
    assert.equal(afterRestart.streamSeq, 0);
    assert.deepEqual(afterRestart.events.map(event => event.id), beforeRestart.events.map(event => event.id));
    const lastEvent = beforeRestart.events.at(-1)!;
    const rollback = await api<RoomDetail>(daemon,
      `/rooms/${roomB.id}?includeDiff=false&afterEventId=${lastEvent.id}&stateRevision=${beforeRestart.stateRevision! + 1}`);
    assert.equal(rollback.sync.mode, "snapshot");
    const restartSocket = await subscribe(daemon,
      { roomId: roomB.id, afterEventId: String(lastEvent.id), stateRevision: String(beforeRestart.stateRevision) }, sockets);
    const restartInitial = await waitFrame(restartSocket.frames, frame => frame.type === "room.state_changed" && frame.seq === 0,
      "restart initial frame");
    assert.equal(restartInitial.seq, 0);
    assert.equal((restartInitial.payload as RoomStateChanged).stateRevision, beforeRestart.stateRevision);
    assert.equal((restartInitial.payload as SyncInitial).sync?.mode, "incremental");
    assert(beforeRestart.streamSeq > afterRestart.streamSeq, "restart resets in-memory streamSeq while stateRevision persists");
    await closeSocket(restartSocket.socket);

    console.log("Room sync: mainline view, state revision, incremental/snapshot cursors, directory events, attention routing, restart and access guard passed.");
  } finally {
    for (const socket of sockets) {
      try { socket.close(); } catch { /* already closed */ }
    }
    await daemon?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

await verify();
