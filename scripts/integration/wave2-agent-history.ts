import { taskRequest } from "./fixtures/engineering.js";
import { auditResult, roster, turnTools } from "./fixtures/engineering.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { AgentHistoryDetail, AgentHistoryPage, DiffSourceResult, ExecutionNode, RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomEvent } from "../../packages/server/src/storage/store.js";
import type { RoomDetail } from "../../packages/web/src/shared/types.js";

const longReply = "Left worker begins.\n\n" + "公开的长回复。\n".repeat(20_000) + "Left worker tail.";
const privateThought = "Internal reasoning fixture";
const run = promisify(execFile);

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    assert(Date.now() < deadline, JSON.stringify(value).slice(-2000));
    await delay(40);
  }
}

async function fixture(handle: string, root: string) {
  let sessionId = "";
  let cwd = "";
  let mcpUrl = "";
  let mode = "readonly";
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    sessionId = handle;
    cwd = params.cwd;
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    mcpUrl = server.url;
    return { sessionId, modes: { currentModeId: mode, availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
  }).onRequest(methods.agent.session.setMode, ({ params }) => {
    mode = params.modeId;
    return {};
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const prompt = params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
    const notifyText = (text: string, thought = false) => client.notify(methods.client.session.update, { sessionId, update: {
      sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk", content: { type: "text", text },
    } });
    const { tools, call } = await turnTools(mcpUrl);
    const workerId = await readFile(join(root, "worker-id"), "utf8");
    const test = { command: process.execPath, args: ["check.mjs"] };
    let reply = `${handle} public reply`;
    if (tools.includes("begin_engineering")) {
      const currentRequest = taskRequest(prompt);
      assert(currentRequest, "Fixture prompt must contain the current task request");
      const large = currentRequest === "Start large history task";
      if (large) {
        const marker = join(root, "before-stop");
        if (!await access(marker).then(() => true, () => false)) {
          await notifyText("Public reply before operator stop");
          await writeFile(marker, "");
          await delay(60_000);
        }
        reply = "Astra resumed the same task";
      }
      if (currentRequest === "Open a different task") {
        const contextLine = prompt.split("\n").find(line => line.startsWith('{"version":1,"roomId":'));
        assert(contextLine, "Fixture work context header is missing");
        const context = JSON.parse(contextLine) as { requestEventId?: unknown };
        const requestEventId = context.requestEventId;
        if (typeof requestEventId !== "number" || !Number.isSafeInteger(requestEventId) || requestEventId <= 0) {
          throw new Error("Fixture work context is missing requestEventId");
        }
        await call("report", { kind: "diagnosis", summary: "Opened a different task", evidenceEventIds: [requestEventId], limitations: [] });
      } else {
        await call("begin_engineering", { acceptance: [currentRequest], reviewerRoleId: roster(prompt).neonRoleId });
      }
    } else if (tools.includes("assign_workers")) {
      const single = taskRequest(prompt) === "Start small history task";
      if (!prompt.includes('"stage":"merged"') && !prompt.includes('"workerStage":"merged"')) {
        const files = single ? ["small.txt"] : ["left.txt", "right.txt"];
        await call("assign_workers", { tasks: files.map(file => ({
          roleId: workerId, task: `Write ${file}`, planItemKey: file, writeScope: [file],
          rationale: "Keep each file attributable to its own worker", ...(single && { test }),
        })) });
      } else {
        await call("report", { test, summary: "Fixture files are ready" });
      }
    } else if (tools.includes("submit_audit")) {
      await call("submit_audit", auditResult(prompt, "Approved fixture"));
    } else if (tools.includes("accept_result")) {
      await call("accept_result", { summary: "Approved fixture" });
    } else if (handle === "worker") {
      const file = prompt.match(/Write (left|right|small)\.txt\n\n\{"planItemKey":/u)?.[1];
      assert(file, prompt.slice(-160));
      if (file !== "small") {
        await writeFile(join(root, `${file}.started`), "");
        await until(() => access(join(root, `${file === "left" ? "right" : "left"}.started`)).then(() => true, () => false), Boolean);
      }
      await writeFile(join(cwd, `${file}.txt`), `${file} worktree output\n`);
      await notifyText(privateThought, true);
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: `${file}-tool`, kind: "edit", status: "completed", title: `Write ${file}.txt tool`,
      } });
      reply = file === "left" ? longReply : `${file} worker response`;
    }
    await notifyText(reply);
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-agent-history-")));
  const repo = join(root, "repo");
  const data = join(root, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Harness");
    await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "check.mjs"), `import {existsSync} from "node:fs";
if (!existsSync("small.txt") && !(existsSync("left.txt") && existsSync("right.txt"))) process.exit(2);
console.log("fixture verification output");\n`);
    await git("add", "--all");
    await git("-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    daemon = await startDaemon(data, 0);
    async function api<T>(path: string, expected = 200, method = "GET", body?: unknown) {
      const response = await fetch(daemon!.url + "/api" + path, { method, headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
      const text = await response.text();
      assert.equal(response.status, expected, method + " " + path + " " + text.slice(0, 1200));
      return JSON.parse(text) as T;
    }
    const workspace = await api<{ id: string }>("/workspaces", 201, "POST", { name: "History fixture", repoRoot: repo });
    const roleIds = new Map<string, string>();
    for (const handle of ["neon", "astra", "worker", "archivist"]) {
      const role = await api<RoleProfile>("/roles", 201, "POST", { handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", handle, root] });
      roleIds.set(handle, role.id);
    }
    const neonId = roleIds.get("neon")!;
    const astraId = roleIds.get("astra")!;
    const workerId = roleIds.get("worker")!;
    const archivistId = roleIds.get("archivist")!;
    await writeFile(join(root, "worker-id"), workerId);
    async function createRoom(title: string) {
      const { id } = await api<RoomDetail>(`/workspaces/${workspace.id}/rooms`, 201, "POST", { title });
      const path = `/rooms/${id}`;
      await api(path, 200, "PATCH", { team: { neonRoleId: neonId, astraRoleId: astraId, subagentRoleIds: [workerId, neonId], maxConcurrency: 2 } });
      return { id, path, snapshot: () => api<RoomDetail>(path + "?diff=0") };
    }
    const room = await createRoom("Agent history");
    const small = await createRoom("Small history");
    const send = (path: string, text: string) => api<RoomEvent>(path + "/messages", 202, "POST", { text, ...(!text.startsWith("@") && { mode: "work" }) });
    const history = (path: string, roleId: string, scope: "room" | "task", extra?: Record<string, string>) =>
      api<AgentHistoryPage>(path + "/agent-history?" + new URLSearchParams({ roleId, scope, ...extra }));
    const detail = (id: number) => api<AgentHistoryDetail>(room.path + `/agent-history/${id}`);
    const patch = (path: string, id: number) => api<DiffSourceResult>(path + `/agent-history/${id}/diff`);
    const settled = (target: typeof room) => until(target.snapshot, ({ hasActiveJob }) => !hasActiveJob, 60_000);

    await send(room.path, "@archivist old direct question");
    const direct = await settled(room);
    assert(direct.events.some(({ kind, actorId }) => kind === "agent_message" && actorId === archivistId), JSON.stringify(direct.events));
    const old = (await history(room.path, archivistId, "room")).entries[0]!;
    assert.equal((await detail(old.id)).text, "archivist public reply");
    const store = new Store(join(data, "data.sqlite"));
    try {
      const current = store.rooms.getRoom(room.id)!;
      store.transaction(() => {
        for (let i = 0; i < 65; i++) store.roomEvents.appendEvent(current, {
          kind: "human_message", actorType: "human", actorId: "operator", contentText: `Prior message ${i}`,
        });
        store.roomEvents.appendEvent(current, { kind: "agent_message", actorType: "agent", actorId: workerId, contentText: "Legacy worker without a node" });
      });
    } finally { store.close(); }
    const before = await room.snapshot();
    assert(!before.events.some(({ id }) => id === old.id));
    assert(before.agentParticipants?.some(({ roleId, turns }) => roleId === archivistId && turns === 1));

    const source = await send(room.path, "Start large history task");
    const live = await until(room.snapshot, ({ liveTurns }) => liveTurns.some(({ text }) => text.includes("before operator stop")));
    const liveTurn = live.liveTurns.find(({ text }) => text.includes("before operator stop"))!;
    assert(liveTurn);
    assert.equal(liveTurn.roleId, astraId);
    assert.equal(liveTurn.requestEventId, source.id);
    const liveNode = live.taskState.organization?.nodes.find(({ id }) => id === liveTurn.nodeId);
    assert(liveNode, "Live Astra turn must reference an organization node");
    assert.equal(liveNode.roleId, astraId);
    assert.equal(liveNode.tier, "astra");
    await api(room.path + "/stop", 200, "POST", {});
    const oldPort = daemon.url;
    await daemon.close();
    daemon = await startDaemon(data, 0);
    assert.notEqual(daemon.url, oldPort);
    await api(room.path + "/resume", 202, "POST", {});
    const done = await settled(room);
    assert.equal(done.taskState.organization?.phase, "done", JSON.stringify(done.taskState));
    assert.equal(done.taskState.taskSourceEventId, source.id);
    assert(done.taskState.mandateEpoch > live.taskState.mandateEpoch);
    const nodes = done.taskState.organization!.nodes;
    const select = (goal: string): ExecutionNode => nodes.find((node) => node.goal === goal)!;
    const left = select("Write left.txt");
    const right = select("Write right.txt");
    const astra = nodes.find(({ roleId }) => roleId === astraId);
    assert(astra);
    assert.equal(astra.id, liveNode.id);
    assert.equal(left.roleId, right.roleId);
    const leftHistory = await history(room.path, workerId, "task", { nodeId: left.id });
    assert.deepEqual(leftHistory.entries.map(({ kind }) => kind), ["agent_artifact", "agent_message", "agent_assigned"]);
    assert(leftHistory.entries.every(({ nodeId }) => nodeId === left.id));
    const leftReply = leftHistory.entries[1]!;
    assert(leftReply.preview!.length <= 180);
    const full = await detail(leftReply.id);
    assert.equal(full.text, longReply);
    assert.deepEqual(full.tools, [{ title: "Write left.txt tool", kind: "edit", status: "completed" }]);
    assert(!JSON.stringify(full).includes(privateThought));
    const leftPatch = await patch(room.path, leftHistory.entries[0]!.id);
    assert.deepEqual(leftPatch.files, ["left.txt"]);
    const rightHistory = await history(room.path, workerId, "task", { nodeId: right.id });
    assert.equal((await detail(rightHistory.entries.find(({ kind }) => kind === "agent_message")!.id)).text, "right worker response");
    const astraRoomHistory = await history(room.path, astraId, "room");
    const astraTaskHistory = await history(room.path, astraId, "task", { nodeId: astra.id });
    const cancelledIn = (entries: typeof astraRoomHistory.entries, scope: string) => {
      const entry = entries.find(({ stopReason, preview }) => stopReason === "cancelled" && preview?.includes("before operator stop"));
      assert(entry, `${scope} history must retain the cancelled Astra turn`);
      assert.equal(entry.nodeId, astra.id);
      return entry;
    };
    const resumedIn = (entries: typeof astraRoomHistory.entries, scope: string) => {
      const entry = entries.find(({ preview }) => preview === "Astra resumed the same task");
      assert(entry, `${scope} history must retain the resumed Astra turn`);
      assert.equal(entry.nodeId, astra.id);
      return entry;
    };
    const roomCancelled = cancelledIn(astraRoomHistory.entries, "room");
    const taskCancelled = cancelledIn(astraTaskHistory.entries, "task");
    const roomResumed = resumedIn(astraRoomHistory.entries, "room");
    const taskResumed = resumedIn(astraTaskHistory.entries, "task");
    assert.equal(roomCancelled.id, taskCancelled.id);
    assert.equal(roomResumed.id, taskResumed.id);
    const roomVerification = astraRoomHistory.entries.find(({ kind }) => kind === "test_result");
    const verification = astraTaskHistory.entries.find(({ kind }) => kind === "test_result");
    assert(roomVerification, "Room history must retain the verification result");
    assert(verification, "Task history must retain the verification result");
    assert.equal(roomVerification.id, verification.id);
    assert.equal(verification.nodeId, astra.id);
    assert.equal(verification.exitCode, 0);
    assert(astraTaskHistory.entries.some(({ id }) => id === verification.id));
    assert((await detail(verification.id)).text?.includes("fixture verification output"));
    assert.deepEqual((await patch(room.path, verification.id)).files, ["left.txt", "right.txt"]);
    await api(small.path + `/agent-history/${leftReply.id}`, 404);
    await api(small.path + `/agent-history/${verification.id}/diff`, 404);
    await api(room.path + `/agent-history?scope=task&roleId=${astraId}&nodeId=${left.id}`, 404);
    await api(room.path + `/agent-history?scope=room&roleId=${workerId}&limit=31`, 400);

    await send(small.path, "Start small history task");
    const smallDone = await settled(small);
    assert.equal(smallDone.taskState.organization?.phase, "done", JSON.stringify(smallDone.taskState));
    const smallWorker = smallDone.taskState.organization!.nodes.find(({ roleId }) => roleId === workerId)!;
    const smallHistory = await history(small.path, workerId, "task", { nodeId: smallWorker.id });
    assert.equal(smallHistory.entries.find(({ kind }) => kind === "test_result")?.exitCode, 0);
    const smallVerification = (await history(small.path, astraId, "task")).entries.find(({ kind }) => kind === "test_result")!;
    assert.deepEqual((await patch(small.path, smallVerification.id)).files, ["small.txt"]);

    const later = new Store(join(data, "data.sqlite"));
    try {
      const current = later.rooms.getRoom(room.id)!;
      later.transaction(() => {
        for (let i = 0; i < 14; i++) later.roomEvents.appendEvent(current, {
          kind: "agent_message", actorType: "agent", actorId: workerId, contentText: `Later direct reply ${i}`,
        });
      });
    } finally { later.close(); }
    const page1 = await history(room.path, workerId, "room");
    assert.equal(page1.entries.length, 12);
    assert(!page1.entries.some(({ id }) => id === leftReply.id));
    const page2 = await history(room.path, workerId, "room", { beforeId: String(page1.beforeId) });
    assert(page2.entries.some(({ id }) => id === leftReply.id));
    assert(page2.entries.some(({ preview, nodeId }) => preview === "Legacy worker without a node" && nodeId === undefined));
    assert.equal((await history(room.path, archivistId, "task")).entries.length, 0);
    console.log("PASS SQLite/HTTP: old participants, stable task across Stop/restart/resume, parallel nodes, pagination, exact long reply, public tools, small task and retained verification Diff");

    const browser = await import("./wave2-agent-history-browser.js");
    const browserFixture = { daemonUrl: daemon.url, workspaceId: workspace.id, roomId: room.id, smallRoomId: small.id,
      smallWorkerId: smallWorker.id, leftId: left.id, rightId: right.id, astraId: astra.id };
    await browser.checkAgentHistoryBrowser(browserFixture, "current");

    const preflight = await api<{ defaultHead: string; taskHead: string }>(room.path + "/delivery/preflight", 200);
    await api(room.path + "/delivery/merge", 200, "POST", {
      expectedDefaultHead: preflight.defaultHead, expectedTaskHead: preflight.taskHead,
    });
    await api(room.path + "/task/reset", 200, "POST");
    await send(room.path, "Open a different task");
    const differentTask = await settled(room);
    assert.equal(differentTask.taskState.organization?.phase, "done");
    assert.equal(differentTask.taskState.organization?.engineering?.result?.kind, "diagnosis");
    assert.equal(differentTask.taskState.organization?.nodes.length, 1);
    assert.deepEqual((await patch(room.path, leftHistory.entries[0]!.id)).files, ["left.txt"]);
    assert.deepEqual((await patch(room.path, verification.id)).files, ["left.txt", "right.txt"]);
    assert.equal((await history(room.path, astraId, "room")).entries.some(({ id }) => id === verification.id), true);
    await browser.checkAgentHistoryBrowser(browserFixture, "archived");
    await api(room.path, 200, "DELETE");
    assert.equal((await git("for-each-ref", `refs/myharness/subtasks/${room.id}/`)).stdout, "");
    console.log("PASS historical artifacts survive reset/new task and are reclaimed on room deletion");
  } finally {
    try { await daemon?.close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
