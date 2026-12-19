import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { LiveTurn, MessageMedia, RoleProfile, RoomQueueItem, WsEnvelope } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { processTreeIsAlive, ProcessSupervisor } from "../../packages/server/src/process/process-supervisor.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";
import { taskRequest } from "./fixtures/engineering.js";
import { configureTestRoom } from "./short-task-peer.js";

const script = fileURLToPath(import.meta.url);
const tsx = import.meta.resolve("tsx");
const run = promisify(execFile);
const card = { question: "Continue the fixture?", options: [{ id: "yes", label: "Continue" }, { id: "no", label: "Decline" }] };
type View = RoomRecord & { events: RoomEvent[]; queue: RoomQueueItem[]; liveTurns: LiveTurn[]; hasActiveJob: boolean };

async function peer(control: string) {
  const sessionId = randomUUID();
  let endpoint: string | undefined;
  let active: AbortController | undefined;
  async function call(name: string, args: object) {
    assert(endpoint);
    const response = await fetch(endpoint, { method: "POST", headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const body = await response.json() as { error?: object; result?: { isError?: boolean } };
    assert.equal(response.status, 200);
    assert(body.result && !body.error && !body.result.isError, JSON.stringify(body));
  }
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      const server = params.mcpServers[0];
      endpoint = server && "url" in server ? server.url : undefined;
      return { sessionId, modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }] } };
    })
    .onRequest(methods.agent.session.setMode, () => ({}))
    .onNotification(methods.agent.session.cancel, () => { active?.abort(); })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const fullPrompt = params.prompt.flatMap((part) => part.type === "text" ? part.text : []).join("\n");
      const text = fullPrompt.split("</work_context>").at(-1)!;
      const request = taskRequest(fullPrompt);
      const hold = /\bHOLD_[A-Z]+\b/u.exec(request)?.[0];
      const orgMarker = /\b(HOLD_ORG|HOLD_PENDING|ORG_TAIL)\b/u.exec(request)?.[0];
      const controller = new AbortController();
      active = controller;
      try {
        await client.notify(methods.client.session.update, { sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: hold ?? "Complete" } },
        });
        if (hold) {
          while (!existsSync(join(control, hold))) await delay(20, undefined, { signal: controller.signal });
        }
        const decisionLine = text.split("\n").findLast(line => line.startsWith("Operator decision: "));
        const operatorDecision = decisionLine
          ? JSON.parse(decisionLine.slice("Operator decision: ".length)) as { kind?: string; question?: string; option?: { id?: string } }
          : undefined;
        const functionalAnswered = operatorDecision?.kind === "functional" && operatorDecision.question === card.question &&
          operatorDecision.option?.id === "yes";
        if (orgMarker === "HOLD_ORG" && !functionalAnswered) {
          await call("escalate_functional", card);
        } else if (orgMarker) {
          const packet = JSON.parse(fullPrompt.split("\n").find(line => line.startsWith('{"version":1,"roomId":'))!) as { requestEventId: number };
          assert(Number.isInteger(packet.requestEventId) && packet.requestEventId > 0, "Missing requestEventId for diagnosis report");
          await call("report", { kind: "diagnosis", summary: "Durable queue fixture completed",
            evidenceEventIds: [packet.requestEventId], limitations: ["Fixture diagnosis only; no repository changes were requested"] });
        }
        return { stopReason: "end_turn" };
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        return { stopReason: "cancelled" };
      } finally {
        active = undefined;
      }
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function until<T>(label: string, poll: () => T | Promise<T>): Promise<NonNullable<T>> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const result = await poll();
    if (result) return result;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(25);
  }
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-durable-queue-")));
  const repo = join(root, "repo");
  const data = join(root, "state");
  let daemon: ProcessSupervisor | undefined;
  let url = "";
  let stderr = "";
  let socket: WebSocket | undefined;
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  async function start() {
    let stdout = "";
    stderr = "";
    daemon = new ProcessSupervisor(process.execPath, ["--import", tsx, script, "--daemon", data]);
    daemon.child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    daemon.child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    url = await until("daemon ready", () => {
      assert.equal(daemon?.child.exitCode, null, stderr);
      return /queue daemon (http:\/\/127\.0\.0\.1:\d+)/u.exec(stdout)?.[1];
    });
  }
  async function stop(crash = false) {
    socket?.close();
    socket = undefined;
    if (crash) await daemon!.terminate();
    else daemon!.child.stdin.end();
    const result = await daemon!.closed;
    daemon = undefined;
    if (!crash) assert.equal(result.code, 0, stderr);
    else assert.notEqual(result.code, 0);
  }
  function sqlite<T>(action: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(data, "data.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout = 3000");
      return action(db);
    } finally { db.close(); }
  }
  async function api<T>(path: string, status = 200, method = "GET", body?: object): Promise<T> {
    const response = await fetch(url + "/api" + path, {
      method, signal: AbortSignal.timeout(10_000),
      ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const raw = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${raw.slice(0, 500)}`);
    return JSON.parse(raw) as T;
  }
  const get = (room: string) => api<View>(room);
  const wait = (room: string, label: string, matches: (view: View) => boolean) => until(label, async () => {
    const view = await get(room);
    assert.notEqual(view.status, "needs_check", view.taskState.pauseReason);
    if (matches(view)) return view;
  });
  const sending = (room: string, marker: string) => wait(room, marker, ({ liveTurns }) => liveTurns.some(({ text }) => text === marker));
  const post = (room: string, text: string, extra?: object) => api(room + "/messages", 202, "POST",
    { text, ...(!text.startsWith("@") && { mode: "work" }), ...extra });
  async function enqueue(room: string, text: string, extra?: object) {
    const result = await api<{ queued: true; item: RoomQueueItem }>(room + "/messages", 202, "POST", { text, ...extra });
    assert.equal(result.queued, true);
    assert.equal(result.item.text, text);
    assert.deepEqual(Object.keys(result.item).sort(), ["createdAt", "id", "roleIds", "text"]);
    return result.item;
  }
  const humanTexts = (view: View) => view.events.filter(({ kind }) => kind === "human_message").map(({ contentText }) => contentText);
  const release = (marker: string) => writeFile(join(root, marker), "");
  const idle = (view: View) => view.status === "idle" && !view.hasActiveJob;
  const subscribe = async (room: string) => {
    const activity: WsEnvelope[] = [];
    socket = new WebSocket(url.replace("http:", "ws:") + "/ws?roomId=" + room.split("/").at(-1));
    socket.addEventListener("message", ({ data }) => activity.push(JSON.parse(String(data)) as WsEnvelope));
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    return activity;
  };
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(repo, "tracked.txt"), "tracked\n");
    await writeFile(join(repo, "gate.txt"), "gate\n");
    await git("add", "--", "tracked.txt", "gate.txt");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    await start();
    const workspace = await api<WorkspaceRecord>("/workspaces", 201, "POST", { name: "Queue", repoRoot: repo });
    const register = (handle: string) => api<RoleProfile>("/roles", 201, "POST", {
      handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath, acpArgs: ["--import", tsx, script, "--peer", root],
    });
    const [neon, astra, side] = await Promise.all([register("neon"), register("astra"), register("side")]);
    const create = async (title: string) => {
      const room = await api<RoomRecord>(`/workspaces/${workspace.id}/rooms`, 201, "POST", { title });
      await configureTestRoom(url, room.id, { neonRoleId: neon.id, astraRoleId: astra.id, subagentRoleIds: [side.id], maxConcurrency: 4 });
      return "/rooms/" + room.id;
    };
    const direct = await create("Direct");
    const organization = await create("Organization");
    const deleted = await create("Delete while suspended");
    const changes = await subscribe(direct);
    await post(direct, "@side HOLD_NORMAL");
    await sending(direct, "HOLD_NORMAL");
    const first = await enqueue(direct, "@side HOLD_RECOVERED");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZGBsAAAAASUVORK5CYII=";
    const image = { name: "pixel.png", mimeType: "image/png", data: png };
    const file = { source: "repo", path: "tracked.txt" };
    const media = await enqueue(direct, "@side MEDIA", { attachments: [image], fileReferences: [file] });
    const invalid = await enqueue(direct, "@side INVALID", { fileReferences: [{ ...file, path: "missing.txt" }] });
    const cancelled = await enqueue(direct, "@side CANCELLED");
    await api(direct + "/queue/" + cancelled.id, 200, "DELETE");
    await api(direct + "/queue/" + cancelled.id, 404, "DELETE");
    const saved = await get(direct);
    assert.deepEqual(saved.queue, [first, media, invalid]);
    await until("preview-only WS removal", () => changes.some(({ type, payload }) => type === "room.queue_changed" &&
      JSON.stringify(payload) === JSON.stringify({ queue: saved.queue })));
    assert.deepEqual(JSON.parse(String(sqlite((db) => db.prepare("SELECT input_json FROM room_message_queue WHERE id = ?").get(media.id)?.input_json))),
      { text: media.text, attachments: [image], fileReferences: [file], queuedTarget: {},
        queuedRoute: { kind: "direct", roleId: side.id }, queuedConversation: { selected: saved.taskState.conversation, access: "edit" } });

    await post(organization, "HOLD_ORG");
    const before = await sending(organization, "HOLD_ORG");
    const test = { command: "git", args: ["diff", "--check"], timeoutMs: 1000 };
    const pending = await enqueue(organization, "HOLD_PENDING", { test, mode: "work" });
    const tail = await enqueue(organization, "ORG_TAIL", { mode: "work" });
    await post(deleted, "HOLD_DELETED");
    await sending(deleted, "HOLD_DELETED");
    const deletedItem = await enqueue(deleted, "NEVER_SENT");
    await stop();
    await start();
    await sending(direct, "HOLD_RECOVERED");
    assert.deepEqual((await get(direct)).queue, [media, invalid]);
    const paused = await get(organization);
    assert.equal(paused.status, "paused");
    assert.deepEqual(paused.queue, [pending, tail]);
    assert.deepEqual(humanTexts(paused), ["HOLD_ORG"]);
    assert.equal(paused.taskState.taskSourceEventId, before.taskState.taskSourceEventId);
    assert.deepEqual((await get(deleted)).queue, [deletedItem]);
    await api(deleted, 200, "DELETE");
    assert.equal(sqlite((db) => db.prepare("SELECT 1 FROM room_message_queue WHERE id = ?").get(deletedItem.id)), undefined);

    const concurrent = await Promise.all(Array.from({ length: 3 }, (_, index) => enqueue(direct, "@side CONCURRENT_" + index)));
    const persisted = (await get(direct)).queue;
    assert.deepEqual(new Set(persisted.slice(2).map(({ id }) => id)), new Set(concurrent.map(({ id }) => id)));
    await api(organization + "/resume", 202, "POST");
    const running = await sending(organization, "HOLD_ORG");
    const owned = [...(running.taskState.ownedProcessIds ?? []), ...((await get(direct)).taskState.ownedProcessIds ?? [])];
    await stop(true);
    await until("old ACP process groups exit", () => !owned.some(processTreeIsAlive));
    await start();
    const drained = await wait(direct, "ordered recovery after crash", (view) => idle(view) && !view.queue.length);
    assert.deepEqual(humanTexts(drained), ["@side HOLD_NORMAL", first.text, media.text, ...persisted.slice(2).map(({ text }) => text)]);
    assert.equal(drained.events.filter(({ kind, payload }) => kind === "stopped" &&
      (payload as { queueItemId?: string } | undefined)?.queueItemId === invalid.id).length, 1);
    const sentMedia = drained.events.find(({ kind, contentText }) => kind === "human_message" && contentText === media.text)?.payload as MessageMedia;
    assert.deepEqual(sentMedia.fileReferences, [file]);
    const attachment = await fetch(url + "/api" + direct + "/attachments/" + sentMedia.attachments![0]!.id);
    assert.equal(attachment.status, 200);
    assert.equal(Buffer.from(await attachment.arrayBuffer()).toString("base64"), png);

    const interrupted = await get(organization);
    assert.equal(interrupted.status, "interrupted_on_restart");
    assert(!interrupted.hasActiveJob);
    assert.deepEqual(interrupted.queue, [pending, tail]);
    await release("HOLD_ORG");
    await api(organization + "/resume", 202, "POST");
    const nextDecision = async (afterId?: string) => (await wait(organization, "decision card", (view) =>
      view.status === "awaiting_approval" && !view.hasActiveJob &&
      !!view.taskState.organization?.decision && view.taskState.organization.decision.id !== afterId))
      .taskState.organization!.decision!;
    const interruptedCard = await nextDecision();
    assert.equal(interruptedCard.kind, "functional");
    assert.deepEqual(interruptedCard.options, [{ id: "reconciled", label: "已核对，按现有结果续做" }]);
    await api(organization + "/decision", 202, "POST", { cardId: interruptedCard.id, optionId: "reconciled" });
    const decision = await nextDecision(interruptedCard.id);
    assert.equal(decision.kind, "functional");
    assert.equal(decision.question, card.question);
    assert.deepEqual(decision.options, card.options);
    await stop();
    await start();
    const awaiting = await get(organization);
    assert.deepEqual(awaiting.taskState.organization?.decision, decision);
    assert.deepEqual(awaiting.queue, [pending, tail]);
    await api(organization + "/resume", 409, "POST");
    sqlite((db) => db.exec(`CREATE TRIGGER fail_queue_state BEFORE UPDATE ON rooms
      WHEN json_extract(NEW.task_state_json, '$.organization.request') = 'HOLD_PENDING'
      BEGIN SELECT RAISE(ABORT, 'fixture interrupted task-state write'); END;`));
    await api(organization + "/decision", 202, "POST", { cardId: decision.id, optionId: "yes" });
    await until("transaction abort during queue dispatch", () => stderr.includes("fixture interrupted task-state write"));
    const rolledBack = await get(organization);
    assert(idle(rolledBack));
    assert.deepEqual(rolledBack.queue, [pending, tail]);
    assert.deepEqual(humanTexts(rolledBack), ["HOLD_ORG", "已核对，按现有结果续做", "Continue"]);
    sqlite((db) => db.exec("DROP TRIGGER fail_queue_state"));
    await stop();
    await start();
    const recovered = await sending(organization, "HOLD_PENDING");
    assert.deepEqual(recovered.taskState.test, test);
    assert.equal(recovered.taskState.taskSourceEventId, recovered.events.find(({ contentText }) => contentText === pending.text)?.id);
    assert.deepEqual(recovered.queue, [tail]);
    await release("HOLD_PENDING");
    const complete = await wait(organization, "organization queue completes", (view) => idle(view) && !view.queue.length);
    assert.deepEqual(humanTexts(complete), ["HOLD_ORG", "已核对，按现有结果续做", "Continue", pending.text, tail.text]);

    await post(direct, "@side HOLD_RACE");
    await sending(direct, "HOLD_RACE");
    const preparing = await enqueue(direct, "@side CANCEL_PREPARING", { fileReferences: [{ ...file, path: "gate.txt" }] });
    await release("HOLD_RACE");
    await until("queue head preparing file reference", () => existsSync(join(root, "file-preparing")));
    assert.deepEqual((await get(direct)).queue, [preparing]);
    const racers = await Promise.all(Array.from({ length: 3 }, (_, index) => enqueue(direct, "@side RACE_" + index)));
    const remaining = (await api<{ queue: RoomQueueItem[] }>(direct + "/queue/" + preparing.id, 200, "DELETE")).queue;
    assert.deepEqual(new Set(remaining.map(({ id }) => id)), new Set(racers.map(({ id }) => id)));
    await api(direct + "/terminal/run", 202, "POST", { command: 'node -e "setInterval(function(){},1000)"' });
    await release("file-ready");
    await until("file validated while terminal owns room", () => existsSync(join(root, "file-validated")));
    assert.deepEqual((await get(direct)).queue, remaining);
    await api(direct + "/terminal/stop", 200, "POST", {});
    const afterRace = await wait(direct, "concurrent queue drains", (view) => idle(view) && !view.queue.length);
    assert(!humanTexts(afterRace).includes(preparing.text));
    assert.deepEqual(humanTexts(afterRace).slice(-racers.length), remaining.map(({ text }) => text));

    await post(direct, "@side HOLD_STOP");
    await sending(direct, "HOLD_STOP");
    const largeImage = { ...image, data: Buffer.alloc(5 * 1024 * 1024).toString("base64") };
    const large = await enqueue(direct, "@side LARGE", { attachments: [largeImage, largeImage, largeImage] });
    const overflow = await api<{ error: string }>(direct + "/messages", 409, "POST", { text: "@side OVERFLOW", attachments: [largeImage] });
    assert.match(overflow.error, /images/u);
    assert.deepEqual((await get(direct)).queue, [large]);
    assert.deepEqual(await api(direct + "/queue", 200, "DELETE"), { queue: [] });
    const queued = await Promise.all(Array.from({ length: 16 }, (_, index) => enqueue(direct, "@side STOP_" + index)));
    const full = await api<{ error: string }>(direct + "/messages", 409, "POST", { text: "@side OVERFLOW" });
    assert.match(full.error, /queue is full/u);
    await api(direct + "/stop", 200, "POST");
    await stop();
    await start();
    const stopped = await get(direct);
    assert.equal(stopped.status, "paused");
    assert.deepEqual(stopped.queue, []);
    assert(queued.every(({ text }) => !humanTexts(stopped).includes(text)));
    console.log("Durable queue: independent daemon restarts, FIFO, media, cancel/clear/Stop, limits, room deletion, decisions and atomic rollback passed.");
  } finally {
    socket?.close();
    try { if (daemon) await daemon.terminate(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]!);
else if (process.argv[2] === "--daemon") {
  const data = process.argv[3]!;
  const root = dirname(data);
  const validate = RoomRuntime.prototype.validateFileReference;
  // Hold this real file check open so cancellation and enqueue race the same drain.
  RoomRuntime.prototype.validateFileReference = async function (roomId, reference, signal) {
    if (reference.path === "gate.txt") {
      await writeFile(join(root, "file-preparing"), "");
      while (!existsSync(join(root, "file-ready"))) await delay(20);
    }
    await validate.call(this, roomId, reference, signal);
    if (reference.path === "gate.txt") await writeFile(join(root, "file-validated"), "");
  };
  const daemon = await startDaemon(data, 0);
  console.log("queue daemon " + daemon.url);
  process.stdin.resume();
  await once(process.stdin, "end");
  await daemon.close();
} else await verify();
