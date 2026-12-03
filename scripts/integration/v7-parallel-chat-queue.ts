import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type RequestPermissionRequest } from "@agentclientprotocol/sdk/unstable";
import type { LiveTurn, RoleProfile, RoomActivityUpdate, RoomQueueItem, WsEnvelope } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const fixtureFlag = "--v7-chat-acp";
const quietMs = 150;
type Page = { events: RoomEvent[]; hasMoreEvents: boolean };
type View = RoomRecord & Page & {
  liveTurns: LiveTurn[];
  hasActiveJob: boolean;
  activeRoleIds: string[];
  queue: RoomQueueItem[];
  pendingApprovals: Array<{ id: string; roleId: string }>;
};

async function fixture(handle: string, control: string) {
  const sessionId = randomUUID();
  let cwd: string;
  let mode = "readonly";
  let active: AbortController | undefined;
  const connection = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      cwd = params.cwd;
      return { sessionId, modes: { currentModeId: mode,
        availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onNotification(methods.agent.session.cancel, ({ params }) => { if (params.sessionId === sessionId) active?.abort(); })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
      const request = prompt.slice(prompt.lastIndexOf("</room_delta>") + "</room_delta>".length);
      const controller = new AbortController();
      active = controller;
      const emit = (text: string) => client.notify(methods.client.session.update, { sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      const permission = async (call: Pick<RequestPermissionRequest["toolCall"], "name" | "kind" | "rawInput">, expected: string) => {
        const { outcome } = await client.request(methods.client.session.requestPermission, {
          sessionId, toolCall: { ...call, toolCallId: randomUUID(), title: call.name ?? "Fixture permission" },
          options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Deny" }],
        });
        assert.deepEqual(outcome, { outcome: "selected", optionId: expected });
      };
      const wait = async (key: string) => {
        while (!existsSync(join(control, key))) await delay(15, undefined, { signal: controller.signal });
      };
      try {
        if (mode === "edit") {
          assert.equal(handle, "writer");
          const stop = request.includes("STOP_FIXTURE");
          await writeFile(join(cwd, "sample.txt"), stop ? "unsaved writer stopped\n" : "writer delivered\n");
          await emit(stop ? "WRITER_STOP_ACTIVE" : "WRITER_ACTIVE");
          await wait(stop ? "release-stopped-writer" : "release-writer");
          await emit("WRITER_COMPLETE");
        } else if (handle === "auditor") {
          assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "writer delivered\n");
          await emit("AUDIT_PASS");
        } else if (request.includes("SIDE_REVIEW")) {
          assert.equal(handle, "side");
          assert(request.includes("Read-only side discussion"));
          assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "writer delivered\n");
          await permission({ name: "write_file", kind: "edit", rawInput: { path: "sample.txt" } }, "no");
          await emit("SIDE_ACTIVE");
          await permission({ name: "fixture_unknown", kind: "other" }, "yes");
          await wait("release-side");
          await emit("SIDE_COMPLETE");
        } else if (request.includes("SIDE_CANCEL")) {
          assert.equal(mode, "readonly");
          await emit("SIDE_TO_STOP");
          await wait("release-cancelled-side");
        } else {
          assert.equal(mode, "readonly");
          const unique = /\b(?:FOLLOWUP_FIRST|FOLLOWUP_SECOND|WRITER_FOLLOWUP)\b/u.exec(request)?.[0];
          await emit(unique ?? "READ_COMPLETE");
        }
        return { stopReason: "end_turn" };
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        return { stopReason: "cancelled" };
      } finally {
        active = undefined;
      }
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await connection.closed;
}

async function until<T>(label: string, test: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 18_000;
  for (;;) {
    const result = await test();
    if (result !== undefined) return result;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(25);
  }
}

async function verify() {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "myharness-v7-chat-")));
  const repo = join(scratch, "repo");
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  process.env.MYHARNESS_ACP_QUIET_NOTICE_MS = String(quietMs);
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const sockets: WebSocket[] = [];
  async function request<T>(path: string, status = 200, method = "GET", body?: object): Promise<T> {
    const response = await fetch(daemon!.url + "/api" + path, { method, signal: AbortSignal.timeout(8000),
      ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const raw = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${raw.slice(0, 650)}`);
    return JSON.parse(raw) as T;
  }
  async function subscribe(query: string) {
    const target = new URL("/ws?" + query, daemon!.url);
    target.protocol = "ws:";
    const socket = new WebSocket(target);
    sockets.push(socket);
    const events: WsEnvelope[] = [];
    socket.addEventListener("message", ({ data }) => events.push(JSON.parse(String(data)) as WsEnvelope));
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    return events;
  }

  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(repo, "sample.txt"), "original\n");
    await git("add", "--", "sample.txt");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    daemon = await startDaemon(join(scratch, "state"), 0);
    const workspace = await request<WorkspaceRecord>("/workspaces", 201, "POST", { name: "V7 fixture", repoRoot: repo });
    const rooms = `/workspaces/${workspace.id}/rooms`;
    const createRoom = (title: string) => request<RoomRecord>(rooms, 201, "POST", { title });
    const room = await createRoom("Parallel chat");
    const inactiveRoom = await createRoom("History paging");
    const roomPath = "/rooms/" + room.id;
    const register = (handle: string) => request<RoleProfile>("/roles", 201, "POST", {
      handle, displayName: handle, rolePrompt: "Deterministic V7 test adapter", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag, handle, scratch],
    });
    const [writer, auditor, side] = await Promise.all([register("writer"), register("auditor"), register("side")]);
    assert(writer && auditor && side);
    await request(roomPath, 200, "PATCH", { toolPolicy: "ask_unknown" });
    const roomEvents = await subscribe("roomId=" + room.id);
    const activity = await subscribe("workspaceId=" + workspace.id);
    const get = () => request<View>(roomPath + "?diff=0");
    const wait = (label: string, match: (snapshot: View) => boolean) => until(label, async () => {
      const snapshot = await get();
      assert(snapshot.status !== "needs_check", snapshot.taskState.pauseReason);
      if (match(snapshot)) return snapshot;
    });
    const send = <T>(text: string, extra?: object) => request<T>(roomPath + "/messages", 202, "POST", { text, ...extra });
    const enqueue = async (text: string, roleId: string) => {
      const queued = await send<{ queued: true; item: RoomQueueItem }>(text);
      assert(queued.queued);
      assert.deepEqual(queued.item.roleIds, [roleId]);
      assert.equal(queued.item.text, text);
      return queued.item;
    };

    await send("@writer fix the fixture", { intent: "start", roleHandle: writer.handle, auditHandle: auditor.handle });
    const coding = await wait("writer starts", ({ liveTurns }) => liveTurns.some(({ text }) => text.includes("WRITER_ACTIVE")));
    const epoch = coding.taskState.mandateEpoch;
    const writerTurn = coding.liveTurns.find(({ roleId }) => roleId === writer.id)!;
    const conversation = await send<RoomEvent>("@side 这个做法太复杂吗？ SIDE_REVIEW");
    assert.equal((conversation.payload as { intent: string }).intent, "side_discuss");
    const pending = await wait("parallel side chat approval", ({ pendingApprovals }) => pendingApprovals.some(({ roleId }) => roleId === side.id));
    assert.equal(pending.status, "coding");
    assert.equal(pending.taskState.mandateEpoch, epoch);
    assert.equal(pending.taskState.activeWriterRoleId, writer.id);
    assert(pending.liveTurns.some(({ turnId }) => turnId === writerTurn.turnId));
    assert(pending.activeRoleIds.includes(writer.id) && pending.activeRoleIds.includes(side.id));
    assert(pending.events.some(({ kind, actorId }) => kind === "tool_denied" && actorId === side.id));

    const first = await enqueue("@side FOLLOWUP_FIRST", side.id);
    const second = await enqueue("@side FOLLOWUP_SECOND", side.id);
    const dropped = await enqueue("@side FOLLOWUP_CANCELLED", side.id);
    const afterCancel = await request<{ queue: RoomQueueItem[] }>(roomPath + "/queue/" + dropped.id, 200, "DELETE");
    assert.deepEqual(afterCancel.queue.map(({ id }) => id), [first.id, second.id]);
    await request(roomPath + "/approvals/" + pending.pendingApprovals[0]!.id, 200, "POST", { decision: "allow" });
    await writeFile(join(scratch, "release-side"), "");
    const sidelines = await wait("queued side followups in FIFO order", (view) =>
      !view.queue.length && view.events.some(({ kind, contentText }) => kind === "agent_message" && contentText === "FOLLOWUP_SECOND"));
    const answers = sidelines.events.filter(({ kind, contentText }) => kind === "agent_message" && /^FOLLOWUP_/u.test(contentText ?? ""));
    assert.deepEqual(answers.map(({ contentText }) => contentText), ["FOLLOWUP_FIRST", "FOLLOWUP_SECOND"]);
    assert(!sidelines.events.some(({ contentText }) => contentText?.includes("FOLLOWUP_CANCELLED")));
    assert.equal(sidelines.taskState.mandateEpoch, epoch);
    assert.equal(sidelines.status, "coding");

    const silent = await wait("non-cancelling silence notification", ({ events }) => events.some(({ kind, payload }) =>
      kind === "agent_silent" && (payload as { turnId: string }).turnId === writerTurn.turnId));
    const writerNotice = ({ kind, payload }: RoomEvent) => kind === "agent_silent" && (payload as { turnId: string }).turnId === writerTurn.turnId;
    const notice = silent.events.find(writerNotice)!;
    assert.equal((notice.payload as { silentMs: number }).silentMs, quietMs);
    await until("workspace notification containing durable event ID", async () => activity.find(({ type, roomId, payload }) =>
      type === "workspace.room_activity" && roomId === room.id && (payload as RoomActivityUpdate).lastActivityId === notice.id));
    await delay(quietMs * 2);
    assert.equal((await get()).events.filter(writerNotice).length, 1);
    assert(roomEvents.some(({ type }) => type === "room.queue_changed"));

    await send("@side SIDE_CANCEL");
    const beside = await wait("side actor ready to cancel", ({ liveTurns }) => liveTurns.some(({ text }) => text === "SIDE_TO_STOP"));
    const sideTurn = beside.liveTurns.find(({ roleId }) => roleId === side.id)!;
    await request(roomPath + "/turns/" + sideTurn.turnId + "/stop", 200, "POST", {});
    const sideStopped = await get();
    assert.equal(sideStopped.taskState.mandateEpoch, epoch);
    assert.equal(sideStopped.status, "coding");
    assert(sideStopped.liveTurns.some(({ turnId }) => turnId === writerTurn.turnId));
    await enqueue("@writer WRITER_FOLLOWUP", writer.id);
    await writeFile(join(scratch, "release-writer"), "");
    const finished = await wait("writer completes audit and queued answer after finishing", (view) => view.status === "idle" && !view.hasActiveJob &&
      !!view.taskState.finalCommitSha && view.events.some(({ kind, contentText }) => kind === "agent_message" && contentText === "WRITER_FOLLOWUP"));
    const listed = (await request<Array<RoomRecord & { lastActivityId: number }>>(rooms)).find(({ id }) => id === room.id);
    assert.equal(listed?.lastActivityId, finished.events.findLast(({ kind }) => kind === "agent_message")?.id);

    await send("@writer fix STOP_FIXTURE", { intent: "start", roleHandle: writer.handle, auditHandle: auditor.handle });
    const stopping = await wait("new writer waiting", ({ liveTurns }) => liveTurns.some(({ text }) => text === "WRITER_STOP_ACTIVE"));
    await enqueue("@writer pending until later", writer.id);
    await send("@writer 停止");
    const paused = await wait("explicit writer stop", ({ status, hasActiveJob }) => status === "paused" && !hasActiveJob);
    assert(paused.taskState.mandateEpoch > stopping.taskState.mandateEpoch);
    assert.equal(paused.queue.length, 1);
    await request(roomPath + "/stop", 200, "POST", {});
    assert.deepEqual((await get()).queue, []);

    const history = "/rooms/" + inactiveRoom.id;
    const expectedHistory = Array.from({ length: 137 }, (_, index) => "History " + (index + 1));
    for (const text of expectedHistory) await request(history + "/messages", 202, "POST", { text });
    const recent = await request<View>(history + "?diff=0");
    assert.equal(recent.events.length, 60);
    assert(recent.hasMoreEvents);
    assert.equal(recent.events[0]?.contentText, "History 78");
    let page: Page = recent;
    const allEvents = [...page.events];
    const earlierSizes: number[] = [];
    while (page.hasMoreEvents) {
      page = await request<Page>(history + "/events?beforeId=" + page.events[0]!.id);
      earlierSizes.push(page.events.length);
      allEvents.unshift(...page.events);
    }
    assert.deepEqual(earlierSizes, [50, 27]);
    assert.deepEqual(allEvents.map(({ contentText }) => contentText), expectedHistory);
    assert.equal(new Set(allEvents.map(({ id }) => id)).size, expectedHistory.length);
    assert.equal(await readFile(join(repo, "sample.txt"), "utf8"), "original\n");
    console.log("V7 parallel chat: writer isolation, independent stop, approval, FIFO/cancel, non-cancelling ACP silence, workspace activity and bounded history passed.");
  } finally {
    for (const socket of sockets) socket.close();
    try { await daemon?.close(); } finally { await rm(scratch, { recursive: true, force: true }); }
  }
}

if (process.argv[2] === fixtureFlag) await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
