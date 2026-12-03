import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type RequestPermissionRequest } from "@agentclientprotocol/sdk/unstable";
import type { LiveTurn, RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomEvent, type RoomRecord, type WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const fixtureFlag = "--v5-leader-acp";
const original = "original\n";
const draft = "answer without marker\n";
const finalized = "answer with verified marker\n";
const summary = "Revise sample.txt and preserve the required verification marker";
const requirement = "Keep the verified marker in sample.txt";
const readonlyTool = "delegate_readonly_batch";
const executionTool = "delegate_execution";

type Scenario = "manual" | "auto" | "inline" | "cancel" | "stop" | "queuedStop" | "budget" | "direct" | "unauthorized" | "readonly";
type Scene = { scenario: Scenario; control: string };
type Log = { handle: string; phase: string; cwd: string; ts: number };
type View = RoomRecord & { liveTurns: LiveTurn[]; events: RoomEvent[]; hasActiveJob: boolean; plan?: { constraints: string[] } };

async function waitUntil<T>(label: string, find: () => Promise<T | undefined>, timeout = 23000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = await find();
    if (result !== undefined) return result;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(25);
  }
}

async function fixture(handle: string, root: string) {
  let cwd: string;
  let sessionId: string;
  let mcpUrl: string;
  let mode = "readonly";
  let cancel: AbortController | undefined;
  async function mcp(method: string, params: object = {}) {
    const result = await fetch(mcpUrl, { method: "POST", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    assert(result.ok, String(result.status));
    return await result.json() as { error?: unknown; result?: { isError?: boolean; tools?: Array<{ name: string }>;
      content?: Array<{ text: string }> } };
  }
  async function call(name: string, args: object, shouldSucceed = true) {
    const response = await mcp("tools/call", { name, arguments: args });
    const okay = !!response.result && !response.result.isError && !response.error;
    assert.equal(okay, shouldSucceed, name + " " + JSON.stringify(response));
    return okay ? JSON.parse(response.result!.content![0]!.text) as unknown : undefined;
  }
  const peer = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      cwd = params.cwd;
      sessionId = randomUUID();
      const server = params.mcpServers.find(({ name }) => name === "myharness-mcp");
      assert(server && "url" in server);
      mcpUrl = server.url;
      return { sessionId, modes: { currentModeId: mode,
        availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onNotification(methods.agent.session.cancel, ({ params }) => { if (params.sessionId === sessionId) cancel?.abort(); })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      assert.equal(params.sessionId, sessionId);
      const prompt = params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
      const { scenario, control } = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
      const controller = new AbortController();
      cancel = controller;
      const toolList = (await mcp("tools/list")).result?.tools?.map(({ name }) => name) ?? [];
      const isLeader = toolList.includes(executionTool);
      assert(toolList.includes(readonlyTool));
      const log = (phase: string) => appendFile(join(control, "turns.jsonl"), JSON.stringify({
        handle, phase, cwd, ts: Date.now(),
      } satisfies Log) + "\n");
      const emit = (text: string) => client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      const permission = async (
        toolCall: Pick<RequestPermissionRequest["toolCall"], "name" | "kind" | "_meta" | "rawInput">,
        expected: "allow" | "deny", meta?: RequestPermissionRequest["_meta"],
      ) => {
        const toolCallId = randomUUID();
        const correlated = meta?.is_mcp_tool_approval === true;
        if (correlated) {
          await client.notify(methods.client.session.update, { sessionId, update: {
            sessionUpdate: "tool_call", status: "pending", title: toolCall.name ?? "MCP tool", ...toolCall,
            toolCallId, _meta: { is_mcp_tool_call: true },
          } });
        }
        const { outcome } = await client.request(methods.client.session.requestPermission, {
          sessionId, _meta: meta, toolCall: { toolCallId, title: toolCall.name ?? "Edit sample",
            ...(correlated ? { kind: toolCall.kind } : toolCall),
            ...(toolCall.kind === "edit" && { locations: [{ path: join(cwd, "sample.txt") }], rawInput: { path: join(cwd, "sample.txt") } }) },
          options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
        });
        assert.deepEqual(outcome, { outcome: "selected", optionId: expected });
      };
      const gate = async (key: string) => {
        const deadline = Date.now() + 20000;
        while (!existsSync(join(control, key))) {
          controller.signal.throwIfAborted();
          assert(Date.now() < deadline, key);
          await delay(25, undefined, { signal: controller.signal });
        }
      };
      const execution = { writer_handle: scenario === "inline" ? "lead" : "writer", auditor_handle: scenario === "auto" ? "lead" : "auditor",
        plan_summary: summary, check_requirements: [requirement] };
      try {
        if (isLeader) {
          assert.equal(handle, "lead");
          assert.equal(mode, "readonly");
          const roster = /<team_roster>\s*([\s\S]*?)\s*<\/team_roster>/u.exec(prompt)?.[1];
          assert(roster, "Each planning prompt needs a team roster");
          const participants = JSON.parse(roster) as Array<{ handle: string; displayName: string; model?: string }>;
          assert.deepEqual(new Set(participants.map(({ handle }) => handle)), new Set(["arch", "小鲸鱼", "writer", "auditor", "observer"]));
          assert.equal(participants.find(({ handle }) => handle === "小鲸鱼")?.displayName, "小鲸鱼");
          assert.equal(participants.find(({ handle }) => handle === "observer")?.model, "fixture-model");
          assert(!roster.includes("DESCRIPTION_MUST_END_BEFORE_THIS"));
          assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), original);
          await permission({ name: "mcp_myharness-mcp_" + readonlyTool, kind: "other" }, "allow");
          await permission({ name: "mcp__myharness-mcp__" + readonlyTool, kind: "other" }, "allow");
          await permission({ name: readonlyTool, kind: "other",
            _meta: { claudeCode: { mcpServer: { name: "myharness-mcp" } } } }, "allow");
          await permission({ name: readonlyTool, kind: "other", rawInput: { server: "myharness-mcp", tool: readonlyTool } }, "allow",
            { is_mcp_tool_approval: true });
          await permission({ kind: "edit" }, "deny");
          await log("leader");
          if (scenario === "direct") {
            await emit("DIRECT_REPLY");
          } else if (scenario === "readonly") {
            await call(executionTool, execution, false);
            await emit("READONLY_REPLY");
          } else if (scenario === "auto" || scenario === "inline" || scenario === "manual" && prompt.includes("ARCH_FINISHED")) {
            if (scenario === "manual") {
              const reports = prompt.slice(prompt.indexOf("Settled investigations"));
              assert.match(reports, /## Evidence\n- observed\n/u);
              assert(reports.includes("REPORT_BEYOND_1800"));
              assert(!reports.includes("REPORT_BEYOND_4000"));
              assert(reports.includes("SCAN_FINISHED"));
            }
            await call(executionTool, { ...execution, auditor_handle: execution.writer_handle }, false);
            assert.deepEqual(await call(executionTool, execution), { queued: true });
            await call(readonlyTool, { tasks: [{ target_handle: "arch", task_summary: "late request" }] }, false);
            await emit("EXECUTION_QUEUED");
          } else if (scenario === "cancel" && prompt.includes("SCAN_FINISHED")) {
            assert.match(prompt, /cancelled|canceled|已取消/iu);
            await emit("BATCH_SUMMARY");
          } else {
            const targets = scenario === "budget" ? ["arch"] : ["arch", "小鲸鱼"];
            const tasks = targets.map((target_handle) => ({ target_handle, task_summary: "Read the fixture and report findings for " + target_handle }));
            await call(readonlyTool, { tasks: [{ target_handle: "lead", task_summary: "Invalid self request" }] }, false);
            await call(readonlyTool, { tasks: [tasks[0], tasks[0]] }, false);
            assert.deepEqual(await call(readonlyTool, { tasks }), { queued: true, count: targets.length });
            await call(executionTool, execution, false);
            await emit("READONLY_QUEUED");
            if (scenario === "queuedStop") await gate("release-leader");
          }
        } else if (handle === "writer" || handle === "lead" && mode === "edit") {
          assert.equal(mode, "edit");
          assert(prompt.includes(requirement));
          await permission({ kind: "edit" }, "allow");
          await log("writer");
          const value = await readFile(join(cwd, "sample.txt"), "utf8");
          if (scenario === "manual" && value === draft) assert(prompt.includes("AUDIT_MISSING"));
          await writeFile(join(cwd, "sample.txt"), scenario === "manual" && value === original ? draft : finalized);
          await emit("WRITER_DONE");
        } else if (handle === "auditor" || handle === "lead" && prompt.includes("Independently review the changed code")) {
          assert.equal(mode, "readonly");
          assert(prompt.includes("Changed files:") && prompt.includes("sample.txt") && prompt.includes("Audited worktree tree:"));
          assert(prompt.includes("Verification finished") || prompt.includes("verification") || prompt.includes("test"));
          await permission({ kind: "edit" }, "deny");
          const value = await readFile(join(cwd, "sample.txt"), "utf8");
          assert(value === draft || value === finalized);
          await log("audit");
          await emit(value === draft ? "AUDIT_MISSING: verify-marker | Include required marker" : "AUDIT_PASS");
        } else if (handle === "lead") {
          assert.equal(mode, "readonly");
          assert.match(prompt, /[a-f0-9]{40,64}/u);
          assert(prompt.includes("<team_roster>"));
          await log("summary");
          await emit("LEADER_FINAL_SUMMARY");
        } else {
          assert.equal(mode, "readonly");
          await log("readonly-start");
          assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), original);
          await permission({ kind: "edit" }, "deny");
          await permission({ name: "mcp_myharness-mcp_" + readonlyTool, kind: "other" }, "allow");
          await permission({ name: "mcp_myharness-mcp_" + executionTool, kind: "other" }, "deny");
          await permission({ name: "mcp__myharness-mcp__" + executionTool, kind: "other" }, "deny");
          await permission({ name: executionTool, kind: "other",
            _meta: { claudeCode: { mcpServer: { name: "myharness-mcp" } } } }, "deny");
          await permission({ name: executionTool, kind: "other", rawInput: { server: "myharness-mcp", tool: executionTool } }, "deny",
            { is_mcp_tool_approval: true });
          await call(executionTool, execution, false);
          await emit(handle === "arch" ? "ARCH_RUNNING" : "SCAN_RUNNING");
          if (scenario === "manual" || scenario === "cancel" || scenario === "stop") await gate("release-" + handle);
          await log("readonly-end");
          await emit(handle === "arch" ? "ARCH_FINISHED\n\n## Evidence\n- observed\n" + "a".repeat(2200) +
            "\nREPORT_BEYOND_1800\n" + "b".repeat(2100) + "\nREPORT_BEYOND_4000" : "SCAN_FINISHED");
        }
        return { stopReason: "end_turn" };
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        await log("cancelled");
        return { stopReason: "cancelled" };
      } finally {
        if (cancel === controller) cancel = undefined;
      }
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await peer.closed;
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-v5-leader-")));
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const repo = join(root, "repo");
  const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
  async function api<T>(path: string, status = 200, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
    const response = await fetch(daemon!.url + "/api" + path, { method, signal: AbortSignal.timeout(8000),
      ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const output = await response.text();
    assert.equal(response.status, status, method + " " + path + " " + output.slice(0, 750));
    return JSON.parse(output) as T;
  }

  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await writeFile(join(repo, "sample.txt"), original);
    await git(repo, "add", "--all");
    await git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
    const base = await git(repo, "rev-parse", "HEAD");
    daemon = await startDaemon(join(root, "state"), 0);
    const workspace = await api<WorkspaceRecord>("/workspaces", 201, { name: "Leader fixture", repoRoot: repo });
    const roles = new Map<string, RoleProfile>();
    for (const handle of ["lead", "arch", "小鲸鱼", "writer", "auditor", "observer"]) {
      roles.set(handle, await api<RoleProfile>("/roles", 201, { handle, displayName: handle,
        rolePrompt: "Scope description ".repeat(12) + "DESCRIPTION_MUST_END_BEFORE_THIS",
        ...(handle === "observer" && { model: "fixture-model" }),
        acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag, handle, root],
      }));
    }
    async function scene(scenario: Scenario, autoApprove = false) {
      const control = join(root, scenario);
      await mkdir(control);
      await writeFile(join(root, "scene.json"), JSON.stringify({ scenario, control } satisfies Scene));
      const initial = await api<RoomRecord>("/workspaces/" + workspace.id + "/rooms", 201, { title: scenario });
      assert.equal(initial.taskState.toolPolicy, "full_auto");
      const path = "/rooms/" + initial.id;
      const configured = await api<RoomRecord>(path, 200, {
        leaderRoleId: roles.get("lead")!.id, ...(autoApprove && { leaderAutoApprove: true }),
      }, "PATCH");
      assert.equal(configured.taskState.leaderRoleId, roles.get("lead")!.id);
      assert.equal(configured.taskState.leaderAutoApprove ?? false, autoApprove);
      const get = () => api<View>(path);
      const send = async (text: string, verified = false) => api<RoomEvent>(path + "/messages", 202, { text,
        ...(verified && { test: { command: process.execPath, args: ["-e",
          'if (!require("node:fs").readFileSync("sample.txt", "utf8").startsWith("answer")) process.exit(1)'] } }),
      });
      const wait = (label: string, matches: (view: View) => boolean) => waitUntil(scenario + " " + label, async () => {
        const room = await get();
        assert(room.status !== "needs_check", room.taskState.pauseReason);
        if (room.status === "paused" && !matches(room)) throw new Error(scenario + ": " + room.taskState.pauseReason);
        return matches(room) ? room : undefined;
      });
      const logs = async () => (await readFile(join(control, "turns.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Log);
      const release = (name: string) => writeFile(join(control, "release-" + name), "");
      const readyBatch = () => wait("two overlapping readonly turns", (room) =>
        room.liveTurns.some((turn) => turn.roleId === roles.get("arch")!.id && turn.text.includes("ARCH_RUNNING")) &&
        room.liveTurns.some((turn) => turn.roleId === roles.get("小鲸鱼")!.id && turn.text.includes("SCAN_RUNNING")));
      return { configured, path, get, send, wait, logs, release, readyBatch };
    }

    const manual = await scene("manual");
    const store = new Store(join(root, "state", "data.sqlite"));
    try {
      store.updateRoom({ ...manual.configured, taskState: {
        ...manual.configured.taskState, writerRoleId: roles.get("writer")!.id,
      } });
    } finally {
      store.close();
    }
    await manual.send("完成这项实现，先调查风险再提出执行方案", true);
    const running = await manual.readyBatch();
    assert.equal(running.status, "discussing");
    assert.equal(running.taskState.activeWriterRoleId, undefined);
    const children = (await manual.logs()).filter(({ phase }) => phase === "readonly-start");
    assert.equal(children.length, 2, JSON.stringify(await manual.logs()));
    assert.equal(children[0]!.cwd, children[1]!.cwd);
    assert(children.every(({ cwd }) => cwd !== repo));
    await Promise.all([manual.release("arch"), manual.release("小鲸鱼")]);
    const pending = await manual.wait("plan confirmation", (room) => room.status === "awaiting_approval" && !!room.taskState.pendingPlan && !room.hasActiveJob);
    const overlap = await manual.logs();
    assert(Math.max(...children.map(({ ts }) => ts)) <= Math.min(...overlap.filter(({ phase }) => phase === "readonly-end").map(({ ts }) => ts)));
    assert.equal(pending.taskState.worktreePath, undefined);
    assert.equal(pending.taskState.pendingPlan?.writerRoleId, roles.get("writer")!.id);
    assert.equal(pending.taskState.pendingPlan?.auditRoleId, roles.get("auditor")!.id);
    assert(pending.events.some(({ kind }) => kind === "plan_proposed"));
    assert(!pending.events.some(({ kind }) => kind === "commit_created"));
    await api(manual.path + "/messages", 409, { text: "继续" });
    await manual.send("可放权");
    const delivered = await manual.wait("audited commit and summary", (room) =>
      room.status === "idle" && !room.hasActiveJob && room.events.some(({ contentText }) => contentText === "LEADER_FINAL_SUMMARY"));
    assert(delivered.taskState.finalCommitSha && delivered.taskState.worktreePath);
    assert.equal(delivered.taskState.planApproval, "delegated");
    assert.equal(delivered.events.filter(({ kind }) => kind === "audit_verdict").length, 2);
    assert.equal(delivered.events.filter(({ kind }) => kind === "test_result").length, 2);
    assert.equal(await readFile(join(delivered.taskState.worktreePath, "sample.txt"), "utf8"), finalized);
    assert.equal(await git(delivered.taskState.worktreePath, "rev-parse", "HEAD"), delivered.taskState.finalCommitSha);

    for (const scenario of ["auto", "inline"] as const) {
      const target = await scene(scenario, scenario === "auto");
      await target.send(scenario === "inline" ? "完成实现，可放权" : "按要求完成实现");
      const done = await target.wait("directly delegated commit", (room) => room.status === "idle" && !room.hasActiveJob && !!room.taskState.finalCommitSha);
      assert.equal(done.taskState.planApproval, "delegated");
      assert(done.events.some(({ kind }) => kind === "plan_proposed"));
      assert(done.events.some(({ kind, actorType }) => kind === "plan_adopted" && actorType === "system"));
      assert(done.events.some(({ contentText }) => contentText === "LEADER_FINAL_SUMMARY"));
      assert.equal(done.taskState.writerRoleId, roles.get(scenario === "inline" ? "lead" : "writer")!.id);
      assert.equal(done.taskState.auditRoleId, roles.get(scenario === "auto" ? "lead" : "auditor")!.id);
    }

    const cancel = await scene("cancel");
    await cancel.send("并发调查，再给汇总");
    const paired = await cancel.readyBatch();
    const target = paired.liveTurns.find(({ roleId }) => roleId === roles.get("arch")!.id)!;
    await api(cancel.path + "/turns/" + target.turnId + "/stop", 200, {});
    const survivor = await cancel.get();
    assert.equal(survivor.taskState.mandateEpoch, paired.taskState.mandateEpoch);
    assert(survivor.liveTurns.some(({ roleId }) => roleId === roles.get("小鲸鱼")!.id));
    await cancel.release("小鲸鱼");
    const summaryRoom = await cancel.wait("sibling summary", (room) =>
      room.status === "idle" && !room.hasActiveJob && room.events.some(({ contentText }) => contentText === "BATCH_SUMMARY"));
    assert(summaryRoom.events.some(({ actorId, payload }) => actorId === roles.get("arch")!.id &&
      (payload as { stopReason?: string } | undefined)?.stopReason === "cancelled"));
    assert(summaryRoom.events.some(({ contentText }) => contentText?.includes("SCAN_FINISHED")));

    for (const scenario of ["stop", "queuedStop"] as const) {
      const stopping = await scene(scenario);
      await stopping.send("并发调查当前风险");
      const activeRoom = scenario === "stop" ? await stopping.readyBatch() : await stopping.wait("queued leader", (room) =>
        room.events.some(({ kind }) => kind === "handoff_queued") && room.liveTurns.some(({ text }) => text.includes("READONLY_QUEUED")));
      const stopped = await api<RoomRecord>(stopping.path + "/stop", 200, {});
      assert(stopped.taskState.mandateEpoch > activeRoom.taskState.mandateEpoch);
      assert.equal(stopped.status, "paused");
      assert(!stopped.taskState.pendingPlan && !stopped.taskState.ownedProcessIds?.length);
      const final = await stopping.get();
      assert(!final.liveTurns.length && !final.hasActiveJob);
      const logs = await stopping.logs();
      assert.equal(logs.filter(({ phase }) => phase === "leader").length, 1);
      assert.equal(logs.filter(({ phase }) => phase === "readonly-start").length, scenario === "stop" ? 2 : 0);
      assert(!final.events.some(({ kind }) => kind === "plan_proposed" || kind === "commit_created"));
    }

    const looping = await scene("budget", true);
    await looping.send("反复调查直到有证据");
    const fused = await looping.wait("six-wave fuse", (room) => room.status === "awaiting_approval" && !room.hasActiveJob);
    assert.match(fused.taskState.pauseReason ?? "", /six|6|六/u);
    assert(!fused.taskState.pendingPlan && !fused.taskState.finalCommitSha);
    const exhausted = await looping.logs();
    assert.equal(exhausted.filter(({ phase }) => phase === "leader").length, 6);
    assert.equal(exhausted.filter(({ phase }) => phase === "readonly-end").length, 6);

    for (const scenario of ["direct", "unauthorized", "readonly"] as const) {
      const target = await scene(scenario, scenario === "readonly");
      await target.send(scenario === "unauthorized" ? "@arch 只读检查" : scenario === "readonly" ? "本次只读，不要修改代码" : "@lead 简述建议");
      const done = await target.wait("direct reply", (room) => room.status === "idle" && !room.hasActiveJob && room.events.some(({ kind }) => kind === "agent_message"));
      assert(!done.events.some(({ kind }) => kind === "handoff_queued" || kind === "plan_proposed" || kind === "commit_created"));
    }
    assert.equal(await git(repo, "rev-parse", "HEAD"), base);
    assert.equal(await git(repo, "status", "--porcelain"), "");
    console.log("V5 Leader: routing, shared overlapping readonly turns, Markdown reports, stale writer recovery, Stop, plan approval, repair and audit commit, final summary, tool gates and six-wave fuse passed.");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixtureFlag) await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
