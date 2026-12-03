import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type RequestPermissionRequest, type SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { appendTurnChunk, type LiveTurn, type RoleProfile, type TurnActivity } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const flag = "--personal-room-acp";
const run = promisify(execFile);
type View = RoomRecord & { events: RoomEvent[]; liveTurns: LiveTurn[]; hasActiveJob: boolean };

async function fixture(handle: string, root: string) {
  let cwd: string;
  let url: string;
  let sessionId: string;
  let mode = "readonly";
  let cancellation: AbortController | undefined;
  const connection = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      cwd = params.cwd;
      sessionId = randomUUID();
      const mcp = params.mcpServers[0];
      assert(mcp && "url" in mcp);
      url = mcp.url;
      return { sessionId, modes: { currentModeId: mode,
        availableModes: [{ id: "readonly", name: "Read-only" }, { id: "edit", name: "Edit" }] } };
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onNotification(methods.agent.session.cancel, () => { cancellation?.abort(); })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
      const notify = (update: SessionNotification["update"]) =>
        client.notify(methods.client.session.update, { sessionId, update });
      const emit = (text: string, thought = false) => notify({
        sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk", content: { type: "text", text },
      });
      const call = async (name: string, args: object) => {
        const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(5000),
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
        const { result, error } = await response.json() as { error?: unknown; result?: { isError?: boolean } };
        assert(response.ok && result && !result.isError && !error, JSON.stringify({ result, error }));
      };
      const permission = async (toolCall: Omit<RequestPermissionRequest["toolCall"], "toolCallId">, optionId: string) => {
        const { outcome } = await client.request(methods.client.session.requestPermission, {
          sessionId, toolCall: { toolCallId: randomUUID(), ...toolCall },
          options: [{ optionId: "allow", kind: "allow_once", name: "allow" }, { optionId: "deny", kind: "reject_once", name: "deny" }],
        });
        assert.deepEqual(outcome, { outcome: "selected", optionId });
      };

      if (prompt.endsWith("NEXT")) await emit("Operator took over");
      else if (prompt.endsWith("CRASH")) {
        process.stderr.write("discard-me " + "x".repeat(3000) + "\nACP_FIXTURE_FATAL: provider config failed\n", () => process.exit(23));
        await delay(10_000);
      } else if (prompt.includes("\n@alpha FLOW\n") || prompt.endsWith("FLOW")) {
        if (handle === "alpha") {
          const local = join(root, "temp-artifact.txt");
          await permission({ name: "Write", rawInput: { path: local } }, "allow");
          await writeFile(local, "outside the worktree");
          await permission({ name: "Read", rawInput: { path: local } }, "allow");
          assert.equal(await readFile(local, "utf8"), "outside the worktree");
          await permission({ name: "mcp__local__render", kind: "other" }, "allow");
          await permission({ name: "Bash", rawInput: { command: "git push origin main" } }, "deny");
          await emit("开始检查", true);
          await emit("阶段", false);
          await emit("说明", false);
          for (let i = 0; i < 39; i++) {
            const name = ["Grep", "MultiEdit", "run_command"][i % 3]!;
            await notify({ sessionUpdate: "tool_call", toolCallId: `tool-${i}`, status: "pending", name, title: name, kind: "other" });
            await notify({ sessionUpdate: "tool_call_update", toolCallId: `tool-${i}`, status: "completed" });
          }
          await emit("再次思考", true);
          await emit("已准备。\n> @旁观 请修改引用\n\x60\x60\x60ts\n@旁观 请改代码\n\x60\x60\x60\n" +
            "我提到了 @旁观。@alpha 请修。\n@乙 请修改 sample.txt。\n@旁观 这个文件可读吗？");
        } else if (handle === "乙") {
          const path = join(cwd, "sample.txt");
          assert.equal(mode, "edit");
          await permission({ name: "Edit", rawInput: { path } }, "allow");
          await writeFile(path, "first edit\n");
          await call("propose_handoff", { target_handle: "丙", task_summary: "请接手 sample.txt 最后一行" });
          await emit("已完成第一步。");
        } else if (handle === "丙") {
          const path = join(cwd, "sample.txt");
          assert.equal(mode, "edit");
          assert.equal(await readFile(path, "utf8"), "first edit\n");
          await writeFile(path, "second edit\n");
          await emit("修改完成。");
        } else {
          assert.equal(mode, "readonly");
          assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "first edit\n");
          await emit("复核完成。");
        }
      } else if (prompt.includes("\n@alpha BATCH\n") || prompt.endsWith("BATCH")) {
        if (handle === "alpha") {
          await call("delegate_readonly_batch", { tasks: ["乙", "丙"].map((target_handle) => ({ target_handle, task_summary: "独立核对" })) });
          await emit("分派完成。");
        } else {
          assert.equal(mode, "readonly");
          await permission({ name: "Write", rawInput: { path: join(cwd, "sample.txt") } }, "deny");
          await writeFile(join(root, `batch-${handle}`), cwd);
          const deadline = Date.now() + 5000;
          while (!["乙", "丙"].every((role) => existsSync(join(root, `batch-${role}`)))) {
            assert(Date.now() < deadline, "Batch did not run concurrently");
            await delay(25);
          }
          await emit("并发核对完成。");
        }
      } else if (prompt.includes("\n@alpha HOLD\n") || prompt.endsWith("HOLD")) {
        if (handle === "alpha") await emit("@乙 请检查。");
        else {
          cancellation = new AbortController();
          await emit("等待操作者");
          try { await delay(15_000, undefined, { signal: cancellation.signal }); }
          catch { return { stopReason: "cancelled" }; }
          await emit("@丙 请检查。");
        }
      } else if (prompt.includes("READONLY") && handle === "乙") {
        assert.equal(mode, "readonly");
        await permission({ name: "Edit", rawInput: { path: join(cwd, "sample.txt") } }, "deny");
        await emit("只读任务完成。");
      } else if (prompt.includes("READONLY")) await emit("@乙 请改 sample.txt。");
      else await emit(handle === "alpha" ? "@乙 请确认。" : "@alpha 请确认。");
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await connection.closed;
}

async function verify() {
  let live: LiveTurn = { roleId: "role", turnId: "turn", startedAt: 0, lastSeq: 0, text: "", thought: "", tool: [], configOptions: [] };
  for (let i = 0; i < 505; i++) {
    live = appendTurnChunk(live, { ...live, channel: "tool", delta: "", toolUpdate: { id: String(i), updatedAt: i, title: "View" } }, i);
  }
  live = appendTurnChunk(live, { ...live, channel: "tool", delta: "", previousToolCategory: "read",
    toolUpdate: { id: "0", updatedAt: 506, title: "Write" } }, 506);
  assert.equal(live.toolActivity?.length, 500);
  assert.equal(live.blocks?.length, 500);
  assert.equal(live.toolCount, 505);
  assert.deepEqual(live.toolCounts, { read: 504, edit: 1, command: 0, other: 0 });

  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-personal-room-")));
  const repo = join(root, "repo");
  await run("git", ["init", "--initial-branch=main", "--template=", repo]);
  await writeFile(join(repo, "sample.txt"), "original\n");
  await run("git", ["-C", repo, "add", "sample.txt"]);
  await run("git", ["-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c",
    "commit.gpgsign=false", "commit", "-m", "Initial example"]);
  const daemon = await startDaemon(join(root, "state"), 0);
  try {
    async function request<T>(path: string, body?: unknown, status = 200): Promise<T> {
      const response = await fetch(daemon.url + "/api" + path, { signal: AbortSignal.timeout(10_000),
        ...(body !== undefined && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
      const output = await response.text();
      assert.equal(response.status, status, output);
      return JSON.parse(output) as T;
    }
    const workspace = await request<WorkspaceRecord>("/workspaces", { name: "Fixture", repoRoot: repo }, 201);
    const roles = new Map<string, string>();
    for (const handle of ["alpha", "乙", "丙", "旁观"]) {
      const role = await request<RoleProfile>("/roles", { handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag, handle, root] }, 201);
      roles.set(handle, role.id);
    }
    async function room(text: string) {
      const { id } = await request<RoomRecord>(`/workspaces/${workspace.id}/rooms`, { title: text }, 201);
      const path = "/rooms/" + id;
      const send = (message: string) => request(path + "/messages", { text: message }, 202);
      await send("@alpha " + text);
      async function wait(predicate: (view: View) => boolean) {
        const deadline = Date.now() + 25_000;
        for (;;) {
          const view = await request<View>(path);
          if (predicate(view)) return view;
          assert(Date.now() < deadline, `${text}: ${view.status} ${view.taskState.pauseReason ?? ""}`);
          await delay(20);
        }
      }
      return { wait, send, stop: () => request(path + "/stop", {}) };
    }
    const done = (view: View) => !view.hasActiveJob;
    const replies = (view: View) => view.events.filter(({ kind }) => kind === "agent_message");
    const actors = (view: View) => replies(view).map(({ actorId }) => actorId);
    const flow = await (await room("FLOW")).wait(done);
    assert.equal(flow.status, "idle", flow.taskState.pauseReason);
    assert.deepEqual(actors(flow), ["alpha", "乙", "旁观", "丙"].map((handle) => roles.get(handle)));
    assert.equal(await readFile(join(flow.taskState.worktreePath!, "sample.txt"), "utf8"), "second edit\n");
    assert.equal(await readFile(join(repo, "sample.txt"), "utf8"), "original\n");
    assert(flow.events.some(({ kind, contentText }) => kind === "tool_denied" && contentText === "Bash"));
    const first = replies(flow)[0]!;
    const { activity } = first.payload as { activity: TurnActivity };
    assert.equal(activity.toolCount, 39);
    assert.deepEqual(activity.toolCounts, { read: 13, edit: 13, command: 13, other: 0 });
    assert.equal(activity.toolActivity?.length, 39);
    assert.deepEqual(activity.blocks?.map(({ type }) => type), ["thought", "text", ...Array(39).fill("tool"), "thought", "text"]);
    assert.match(first.contentText!, /^阶段说明\n\n已准备/u);

    const batch = await (await room("BATCH")).wait(done);
    assert.equal(batch.status, "idle", batch.taskState.pauseReason);
    assert.equal(replies(batch).length, 3);
    assert.equal(await readFile(join(root, "batch-乙"), "utf8"), await readFile(join(root, "batch-丙"), "utf8"));

    const readonly = await (await room("本轮只读。READONLY")).wait(done);
    assert.equal(readonly.status, "idle", readonly.taskState.pauseReason);
    assert.deepEqual(actors(readonly), ["alpha", "乙"].map((handle) => roles.get(handle)));
    assert.equal(readonly.taskState.worktreePath, undefined);

    const loop = await (await room("LOOP")).wait(done);
    assert.equal(loop.status, "paused");
    assert.equal(replies(loop).length, 9);
    assert.match(loop.taskState.pauseReason!, /8 轮/u);

    const hold = await room("HOLD");
    const running = await hold.wait((view) => view.liveTurns.some(({ text }) => text === "等待操作者"));
    await hold.send("@旁观 NEXT");
    const parallel = await hold.wait((view) => replies(view).some(({ contentText }) => contentText === "Operator took over"));
    assert.equal(parallel.taskState.mandateEpoch, running.taskState.mandateEpoch);
    await hold.stop();
    const ended = await hold.wait(done);
    assert(ended.taskState.mandateEpoch > running.taskState.mandateEpoch);
    assert(!actors(ended).includes(roles.get("丙")!));
    assert.equal(ended.status, "paused");

    const crash = await (await room("CRASH")).wait(done);
    assert.equal(crash.status, "paused");
    assert.match(crash.taskState.pauseReason!, /ACP_FIXTURE_FATAL: provider config failed/u);
    assert(!crash.taskState.pauseReason!.includes("discard-me"));
    const presets = await request<Array<{ id: string; acpArgs: string[] }>>("/roles/presets");
    for (const { id, acpArgs } of presets.filter(({ id }) => id !== "agy")) {
      assert(acpArgs[0]?.includes(join("node_modules", "@agentclientprotocol", id) + sep));
      assert(existsSync(acpArgs[0]!));
    }
    console.log("Personal room OK: local permissions, ordered edit handoffs, parallel readonly, eight-wave pause, operator takeover and Stop, 39 streamed and 505 counted tools, ACP stderr and stable presets.");
  } finally {
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === flag) await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
