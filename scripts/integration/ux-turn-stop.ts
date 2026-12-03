import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, RequestError, type NewSessionRequest, type SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import type { AgentToolActivity, LiveTurn, RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const fixtureFlag = "--ux-stop-fixture";
type RoomView = RoomRecord & {
  events: RoomEvent[];
  liveTurns: LiveTurn[];
  pendingApprovals: Array<{ id: string; roleId: string; turnId: string }>;
};

async function until<T>(label: string, ready: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const value = await ready();
    if (value !== undefined) return value;
    await delay(30);
  }
  throw new Error("Timed out waiting for " + label);
}

async function fixture(handle: string, control: string): Promise<void> {
  let sessionId: string = randomUUID();
  let cwd: string;
  let mcp: string | undefined;
  let mode = "readonly";
  let rolePrompt = "";
  let model = "fixture-base";
  let effort = "low";
  let fast = false;
  let acknowledge!: () => void;
  const cancelled = new Promise<void>((resolve) => { acknowledge = resolve; });
  const modes = () => ({ currentModeId: mode,
    availableModes: [{ id: "readonly", name: "Read-only" }, { id: "edit", name: "Edit" }] });
  const record = (entry: object) => appendFile(join(control, "reuse-wire.jsonl"), JSON.stringify(entry) + "\n");
  function attach(params: Pick<NewSessionRequest, "cwd" | "mcpServers" | "systemPrompt">) {
    cwd = params.cwd;
    const server = params.mcpServers.find(({ name }) => name === "myharness-mcp");
    assert(server && "url" in server);
    mcp = server.url;
    assert(params.systemPrompt?.mode === "append");
    rolePrompt = params.systemPrompt.content.map((block) => block.type === "text" ? block.text : "").join("\n");
  }
  const configOptions = (): SessionConfigOption[] => [
    { id: "model", type: "select", name: "Model", category: "model", currentValue: model,
      options: [{ value: "fixture-base", name: "Base" }, { value: "fixture-selected", name: "Selected" }] },
    { id: "effort", type: "select", name: "Effort", category: "thought_level", currentValue: effort,
      options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    { id: "fast-mode", type: "boolean", name: "Fast", category: "speed", currentValue: fast },
  ];
  async function tool(name: string, args: Record<string, unknown>) {
    assert(mcp);
    const response = await fetch(mcp, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert(response.ok);
    return await response.json() as { result?: { content?: Array<{ text: string }> } };
  }
  const connection = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion,
      agentCapabilities: { loadSession: handle === "reuse" || handle === "peer", mcpCapabilities: { http: true }, sessionCapabilities: { systemPrompt: {} } },
    }))
    .onRequest(methods.agent.session.new, async ({ params }) => {
      attach(params);
      sessionId = randomUUID();
      if (handle === "reuse") await record({ method: "new", cwd, sessionId, rolePrompt });
      return { sessionId, configOptions: configOptions(), modes: modes() };
    })
    .onRequest(methods.agent.session.load, async ({ params }) => {
      assert(handle === "reuse" || handle === "peer");
      attach(params);
      if (handle === "reuse") await record({ method: "load", cwd, sessionId: params.sessionId, rolePrompt });
      if (await access(join(control, "forget-session")).then(() => true, () => false)) {
        throw RequestError.resourceNotFound(params.sessionId);
      }
      sessionId = params.sessionId;
      return { configOptions: configOptions(), modes: modes() };
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
      if (params.configId === "model" && typeof params.value === "string") model = params.value;
      if (params.configId === "effort" && typeof params.value === "string") effort = params.value;
      if (params.configId === "fast-mode" && typeof params.value === "boolean") fast = params.value;
      return { configOptions: configOptions() };
    })
    .onNotification(methods.agent.session.cancel, async () => {
      await writeFile(join(control, "cancel-" + handle), "cancelled");
      if (handle !== "slow") acknowledge();
    })
    .onRequest(methods.agent.session.prompt, async ({ client, params }) => {
      assert(rolePrompt.includes("You are @" + handle + " in a myHarness room"));
      assert(rolePrompt.includes("myharness-mcp"));
      assert(rolePrompt.includes(mode === "edit" ? "authorized to edit" : "read-only"));
      assert.deepEqual({ model, effort, fast }, { model: "fixture-selected", effort: "high", fast: true });
      await writeFile(join(control, "pid-" + handle), String(process.pid));
      const emit = (text: string) => client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      if (handle === "reuse") {
        const text = params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
        await record({ method: "prompt", text, cwd, sessionId, rolePrompt });
        await emit("Reuse answer");
        return { stopReason: "end_turn" };
      }
      if (handle === "writer") {
        assert.equal(mode, "edit");
        await writeFile(join(cwd, "source.txt"), "Stopped writer change\n");
      } else {
        assert.equal(mode, "readonly");
      }
      if (handle === "lead") {
        const result = await tool("propose_handoff", { target_handle: "peer", task_summary: "Do not run after cancellation" });
        assert(result.result?.content?.[0]?.text.includes('"queued":true'));
      }
      if (handle === "slow") {
        await client.notify(methods.client.session.update, {
          sessionId, update: { sessionUpdate: "tool_call", toolCallId: "read-source", title: "Read source", kind: "read",
            status: "in_progress", locations: [{ path: "source.txt" }], rawInput: { detail: "never expose this" } },
        });
        await client.notify(methods.client.session.update, {
          sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "read-source", status: "completed" },
        });
      }
      await emit(handle + " partial");
      if (handle === "slow") {
        void tool("run_experiment_in_sandbox", { description: "Controlled long experiment" }).catch(() => {});
      }
      if (handle === "slow" || handle === "peer") {
        const result = await client.request(methods.client.session.requestPermission, {
          sessionId, toolCall: { toolCallId: randomUUID(), title: handle + " manual approval", kind: "other" },
          options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }, { optionId: "deny", kind: "reject_once", name: "Deny" }],
        });
        if (handle === "peer") {
          assert.equal(result.outcome.outcome, "selected");
          assert.equal(result.outcome.optionId, "allow");
          await emit(" and completed");
          return { stopReason: "end_turn" };
        }
      }
      await cancelled;
      return { stopReason: "cancelled" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await connection.closed;
}

async function verify(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "myharness-ux-stop-"));
  const repo = join(root, "repo");
  const run = promisify(execFile);
  const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await writeFile(join(repo, "source.txt"), "Original\n");
    await git(repo, "add", "--all");
    await git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Base");
    const initialHead = await git(repo, "rev-parse", "HEAD");
    daemon = await startDaemon(join(root, "data"), 0);
    const base = daemon.url;
    async function request<T>(path: string, body?: unknown, status = 200, method = "POST"): Promise<T> {
      const signal = AbortSignal.timeout(10_000);
      const response = await fetch(base + path, body === undefined ? { signal } : {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
      });
      const text = await response.text();
      assert.equal(response.status, status, `${path}: ${text}`);
      return JSON.parse(text) as T;
    }
    const workspace = await request<WorkspaceRecord>("/api/workspaces", { name: "Stop fixture", repoRoot: repo }, 201);
    const register = (handle: string) => request<RoleProfile>("/api/roles", {
      handle, displayName: handle, acpCommand: process.execPath, rolePrompt: "Scoped stop fixture",
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag, handle, root],
      model: "fixture-selected", effort: "high", speedTier: "fast",
    }, 201);
    const [slow, peer, writer, lead] = await Promise.all(["slow", "peer", "writer", "lead"].map(register));
    assert(slow && peer && writer && lead);
    const roomPath = (id: string) => "/api/rooms/" + id;
    const newRoom = (title: string) => request<RoomRecord>(`/api/workspaces/${workspace.id}/rooms`, { title }, 201);
    const get = (id: string) => request<RoomView>(roomPath(id) + "?diff=0");
    const waitRoom = (id: string, label: string, matches: (room: RoomView) => boolean) => until(label, async () => {
      const room = await get(id);
      assert.notEqual(room.status, "needs_check");
      return matches(room) ? room : undefined;
    });
    const stop = (id: string, turnId: string, status = 200) => request(roomPath(id) + `/turns/${turnId}/stop`, {}, status);
    const pid = async (handle: string) => Number(await readFile(join(root, "pid-" + handle), "utf8"));
    const exited = (id: number) => assert.throws(() => process.kill(id, 0), { code: "ESRCH" });
    const messagesFor = (room: RoomView, turnId: string) => room.events.filter(({ kind, payload }) =>
      kind === "agent_message" && (payload as { turnId?: string }).turnId === turnId);

    const parallel = await newRoom("Parallel scope");
    await request(roomPath(parallel.id), { toolPolicy: "ask_unknown" }, 200, "PATCH");
    await stop(parallel.id, randomUUID(), 404);
    const experiment = { command: process.execPath, args: ["-e", "require('node:fs').writeFileSync(process.argv[1],String(process.pid)); setInterval(()=>{},1000)",
      join(root, "pid-experiment")], timeoutMs: 30_000 };
    await request(roomPath(parallel.id) + "/messages", { text: "@slow @peer 各自独立核对。", intent: "discuss", experiment }, 202);
    const active = await waitRoom(parallel.id, "two pending approvals", ({ pendingApprovals }) => pendingApprovals.length === 2);
    const first = active.liveTurns.find(({ roleId }) => roleId === slow.id)!;
    const sibling = active.liveTurns.find(({ roleId }) => roleId === peer.id)!;
    assert.equal(first.text, "slow partial");
    assert.equal(sibling.text, "peer partial");
    assert.deepEqual(first.toolActivity?.map(({ updatedAt, ...tool }) => tool), [
      { id: "read-source", title: "Read source", kind: "read", category: "read", status: "completed", locations: ["source.txt"] },
    ]);
    assert(first.toolActivity?.[0]?.updatedAt);
    for (const item of active.pendingApprovals) assert.equal(item.turnId, item.roleId === slow.id ? first.turnId : sibling.turnId);
    const [slowPid, peerPid] = await Promise.all([pid("slow"), pid("peer")]);
    const experimentPid = await until("actor-owned experiment", () => pid("experiment").catch(() => undefined));
    assert.equal(process.kill(experimentPid, 0), true);
    const stopped = { turnId: first.turnId, stopReason: "cancelled" };
    assert.deepEqual(await Promise.all([stop(parallel.id, first.turnId), stop(parallel.id, first.turnId)]), [stopped, stopped]);
    await access(join(root, "cancel-slow"));
    await assert.rejects(access(join(root, "cancel-peer")), { code: "ENOENT" });
    exited(slowPid);
    exited(experimentPid);
    assert.equal(process.kill(peerPid, 0), true);
    const partial = await get(parallel.id);
    assert.equal(partial.taskState.mandateEpoch, active.taskState.mandateEpoch);
    assert.deepEqual(partial.liveTurns.map(({ turnId }) => turnId), [sibling.turnId]);
    assert.deepEqual(partial.pendingApprovals.map(({ roleId }) => roleId), [peer.id]);
    assert(!partial.events.some(({ kind }) => kind === "experiment_result"));
    assert.deepEqual(messagesFor(partial, first.turnId).map(({ contentText }) => contentText), ["slow partial"]);
    assert.equal((messagesFor(partial, first.turnId)[0]!.payload as { stopReason: string }).stopReason, "cancelled");
    assert.deepEqual((messagesFor(partial, first.turnId)[0]!.payload as { activity: { toolActivity: AgentToolActivity[] } })
      .activity.toolActivity, first.toolActivity);
    await stop(parallel.id, first.turnId, 404);
    const oldApproval = active.pendingApprovals.find(({ roleId }) => roleId === slow.id)!;
    await request(roomPath(parallel.id) + "/approvals/" + oldApproval.id, { decision: "allow" }, 409);
    await request(roomPath(parallel.id) + "/approvals/" + partial.pendingApprovals[0]!.id, { decision: "allow" });
    const completed = await waitRoom(parallel.id, "independent sibling completion", ({ status }) => status === "idle");
    assert.deepEqual(messagesFor(completed, sibling.turnId).map(({ contentText }) => contentText), ["peer partial and completed"]);
    assert.equal(process.kill(peerPid, 0), true);
    await request(roomPath(parallel.id) + "/stop", {});
    exited(peerPid);

    const writing = await newRoom("Writer scope");
    await request(roomPath(writing.id) + "/messages", {
      text: "@writer 修复 fixture", intent: "start", roleHandle: writer.handle, auditHandle: peer.handle,
    }, 202);
    const writingActive = await waitRoom(writing.id, "writer output", ({ liveTurns }) => liveTurns.some(({ text }) => text === "writer partial"));
    const writerTurn = writingActive.liveTurns[0]!;
    await stop(writing.id, writerTurn.turnId);
    const paused = await get(writing.id);
    assert.equal(paused.status, "paused");
    assert(paused.taskState.mandateEpoch > writingActive.taskState.mandateEpoch && paused.taskState.stoppedSnapshot);
    assert.equal(await readFile(join(paused.taskState.worktreePath!, "source.txt"), "utf8"), "Stopped writer change\n");
    assert.equal(await readFile(join(repo, "source.txt"), "utf8"), "Original\n");
    assert.equal(await git(repo, "rev-parse", "HEAD"), initialHead);
    assert.deepEqual(messagesFor(paused, writerTurn.turnId).map(({ contentText }) => contentText), ["writer partial"]);
    assert.equal((messagesFor(paused, writerTurn.turnId)[0]!.payload as { stopReason: string }).stopReason, "cancelled");
    assert(!paused.events.some(({ kind }) => kind === "audit_verdict" || kind === "commit_created"));
    exited(await pid("writer"));

    const planSource = messagesFor(completed, sibling.turnId)[0]!;
    const adopt = (summary: string, status = 202) => request<{ sourceEventId: number; summaryMd: string }>(roomPath(parallel.id) + "/plans/adopt", {
      sourceEventId: planSource.id, summary, constraints: ["保留兼容"], roleHandle: writer.handle, auditHandle: peer.handle,
    }, status);
    await adopt(" ", 400);
    const plan = await adopt("棱镜方案：更新文档");
    assert.equal(plan.sourceEventId, planSource.id);
    assert.equal(plan.summaryMd, "棱镜方案：更新文档");
    const adopted = await waitRoom(parallel.id, "writer under edited plan", ({ liveTurns }) => liveTurns.some(({ text }) => text === "writer partial"));
    assert.equal(adopted.taskState.activePlanSummary, "棱镜方案：更新文档\n保留兼容");
    assert.equal(adopted.events.findLast(({ kind }) => kind === "plan_adopted")?.contentText, plan.summaryMd);
    const hits = await request<Array<{ sourceEventId: number }>>(`/api/workspaces/${workspace.id}/memory?query=${encodeURIComponent("棱镜方案")}`);
    assert(hits.some(({ sourceEventId }) => sourceEventId === planSource.id));
    await stop(parallel.id, adopted.liveTurns[0]!.turnId);
    console.log("Prism data OK: status-only ACP updates persisted, raw tool input omitted, and edited plan indexed with original source link");

    const delegated = await newRoom("Cancel queued delegation");
    await request(roomPath(delegated.id) + "/messages", { text: "@lead 牵头 @peer 检查 fixture。" }, 202);
    const routed = await waitRoom(delegated.id, "coordinator queued a role", ({ events, liveTurns }) =>
      events.some(({ kind }) => kind === "handoff_queued") && liveTurns.some(({ text }) => text === "lead partial"));
    const leadTurn = routed.liveTurns[0]!;
    await stop(delegated.id, leadTurn.turnId);
    const stoppedLead = await waitRoom(delegated.id, "cancelled coordination", ({ status }) => status === "paused");
    assert.deepEqual(messagesFor(stoppedLead, leadTurn.turnId).map(({ actorId }) => actorId), [lead.id]);
    assert.equal((messagesFor(stoppedLead, leadTurn.turnId)[0]!.payload as { stopReason: string }).stopReason, "cancelled");
    assert(!stoppedLead.events.some(({ kind, actorId }) => kind === "agent_message" && actorId === peer.id));
    exited(await pid("lead"));
    console.log("Turn stop OK: forced partial, per-turn approvals, independent sibling, writer seal and cancelled handoff on real HTTP/ACP stdio");

    const reuse = await register("reuse");
    const reusedRoom = await newRoom("Read-only session reuse");
    async function discuss(text: string, count: number) {
      await request(roomPath(reusedRoom.id) + "/messages", { text, roleHandle: reuse.handle, intent: "discuss" }, 202);
      await waitRoom(reusedRoom.id, text, ({ status, events }) => status === "idle" &&
        events.filter(({ kind }) => kind === "agent_message").length === count);
    }
    await discuss("FIRST_CONTEXT", 1);
    await discuss("SAME_PROFILE", 2);
    await writeFile(join(root, "forget-session"), "");
    await discuss("RECOVER_CONTEXT", 3);
    await rm(join(root, "forget-session"));
    await git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "New HEAD");
    await discuss("CHANGED_HEAD", 4);
    const edited = await request<RoleProfile>("/api/roles/" + reuse.id, { ...reuse, rolePrompt: "Updated fixture prompt" }, 200, "PUT");
    assert(edited.profileVersion > reuse.profileVersion);
    await discuss("CHANGED_PROFILE", 5);
    const records = (await readFile(join(root, "reuse-wire.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as {
      method: string; cwd: string; sessionId: string; rolePrompt: string; text?: string;
    });
    const sessions = records.filter(({ method }) => method !== "prompt");
    assert.deepEqual(sessions.map(({ method }) => method), ["new", "load", "load", "load", "new", "new", "new"]);
    assert.equal(sessions[0]!.sessionId, sessions[1]!.sessionId);
    assert.equal(sessions[0]!.sessionId, sessions[2]!.sessionId);
    assert.equal(sessions[0]!.sessionId, sessions[3]!.sessionId);
    assert.notEqual(sessions[0]!.sessionId, sessions[4]!.sessionId);
    assert.equal(new Set(sessions.slice(0, 5).map(({ cwd }) => cwd)).size, 1);
    assert.notEqual(sessions[5]!.cwd, sessions[4]!.cwd);
    await assert.rejects(access(sessions[4]!.cwd), { code: "ENOENT" });
    assert.equal(sessions[5]!.cwd, sessions[6]!.cwd);
    assert.notEqual(sessions[5]!.sessionId, sessions[6]!.sessionId);
    assert.match(sessions[6]!.rolePrompt, /^Updated fixture prompt\n\n/);
    const increment = records.find(({ text }) => text?.endsWith("SAME_PROFILE"));
    assert.doesNotMatch(increment?.text ?? "", /FIRST_CONTEXT/);
    const cold = records.find(({ text }) => text?.endsWith("RECOVER_CONTEXT"));
    assert.match(cold?.text ?? "", /FIRST_CONTEXT/);
    console.log("Readonly reuse OK: same snapshot/profile loaded, missing session restored context, HEAD/profile changes opened fresh sessions");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixtureFlag) await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
