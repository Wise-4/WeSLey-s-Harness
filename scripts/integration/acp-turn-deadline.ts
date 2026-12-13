import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, RequestError } from "@agentclientprotocol/sdk/unstable";
import { auditResult, taskRequest, turnTools } from "./fixtures/engineering.js";
import { configureTestRoom } from "./short-task-peer.js";
import { processIdMayBeActive, processTreeIsAlive } from "../../packages/server/src/process/process-supervisor.js";
import type { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import type { RoomEvent } from "../../packages/server/src/storage/store.js";

const flag = "--acp-turn-fixture";
const idleMs = 3_500;
const deadlineMs = 12_000;
const quietMs = 800;
const pulseMs = 150;
const run = promisify(execFile);
type View = Awaited<ReturnType<RoomRuntime["readRoom"]>>;
type TurnPayload = {
  stopReason: string;
  timeoutKind?: "idle" | "total";
  acpStopReason?: string;
  turnId: string;
  durationMs: number;
  toolRecovery?: { reason: string };
};
type FixtureRecord = { endpoint: string; cwd: string; tokenStatus?: number; childPid?: number };

function rpc(endpoint: string, method: string, params: object) {
  return fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(5_000),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
}

async function fixture(root: string, role: string, reviewerRoleId: string) {
  const sessionId = randomUUID();
  let endpoint = "";
  let cwd = "";
  let onCancel: (() => Promise<void>) | undefined;
  const record = (key: string, extra?: Pick<FixtureRecord, "tokenStatus" | "childPid">) =>
    appendFile(join(root, key), JSON.stringify({ endpoint, cwd, ...extra } satisfies FixtureRecord) + "\n");
  const hang = async (): Promise<never> => { await delay(60_000); throw new Error("Fixture was not stopped"); };
  await agent()
    .onRequest(methods.agent.initialize, async ({ params }) => {
      if (role === "initialize") {
        await record("INITIALIZE");
        await hang();
      }
      return { protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } } };
    })
    .onRequest(methods.agent.session.new, async ({ params }) => {
      const server = params.mcpServers[0];
      assert(server && "url" in server);
      endpoint = server.url;
      cwd = params.cwd;
      if (role === "attach") {
        await record("ATTACH");
        await hang();
      }
      return { sessionId, modes: { currentModeId: role === "configure" ? "readonly" : "edit", availableModes: [
        { id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" },
      ] } };
    })
    .onRequest(methods.agent.session.setMode, async ({ client }) => {
      if (role !== "configure") return {};
      await record("CONFIGURE");
      for (;;) {
        await client.notify(methods.client.session.update, { sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "setup replay" },
        } });
        await delay(50);
      }
    })
    .onNotification(methods.agent.session.cancel, async ({ params }) => {
      assert.equal(params.sessionId, sessionId);
      await onCancel?.();
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
      const key = role === "astra" || role === "neon" ? taskRequest(prompt) : prompt.trimEnd().split(/\s/u).at(-1)!;
      const emit = (text: string, thought = false, id: string = sessionId) => client.notify(methods.client.session.update, { sessionId: id, update: {
        sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk", content: { type: "text", text },
      } });
      const startTool = (toolCallId: string, status: "pending" | "in_progress" = "in_progress") =>
        client.notify(methods.client.session.update, { sessionId, update: {
          sessionUpdate: "tool_call", toolCallId, title: "Fixture command", kind: "execute", status,
        } });
      const updateTool = (toolCallId: string, status?: "pending" | "in_progress" | "completed") =>
        client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, status } });
      const toolOutput = (toolCallId: string, text: string) => client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "tool_call_update", toolCallId,
          content: [{ type: "content", content: { type: "text", text } }], rawOutput: { text } },
      });
      if (role === "neon" || role === "astra") {
        const { tools, call } = await turnTools(endpoint);
        if (tools.includes("assign_astra")) {
          await call("assign_astra", { background: "Deadline fixture", goal: key, constraints: [], preferences: "" });
          if (key === "ABORT_ACTION") return { stopReason: "cancelled" };
        } else if (tools.includes("begin_engineering")) {
          await call("begin_engineering", { acceptance: [key], reviewerRoleId });
        } else if (tools.includes("assign_workers")) {
          const sample = join(cwd, "sample.txt");
          if (key === "TIMEOUT_WORKER") {
            const previous = await readFile(sample, "utf8");
            if (previous === "Original\n") {
              await writeFile(sample, "Partial fixture edit\n");
              await record("WORKER_TIMEOUT");
              return hang();
            }
            assert.equal(previous, "Partial fixture edit\n");
            await appendFile(sample, "Recovered fixture edit\n");
            await record("WORKER_TIMEOUT");
            await emit("Resumed in the original worktree");
          } else {
            await writeFile(sample, "Edited by fixture\n");
            if (key === "BLANK_WORKER") {
              await record("WORKER_EMPTY");
              return { stopReason: "end_turn" };
            }
          }
          await call("report", { kind: "change", summary: "Fixture updated", test: { command: "git", args: ["diff", "--check"] } });
        } else if (tools.includes("submit_audit")) {
          await call("submit_audit", auditResult(prompt, "Reviewed with no text chunk"));
        } else if (tools.includes("accept_result")) {
          await call("accept_result", { summary: "Approved with no text chunk" });
        } else {
          assert(prompt.includes("accepted result"));
          await emit("Verified task completed");
        }
      } else if (key === "SILENCE" || key === "STOP") {
        const cancelled = new Promise<void>((resolve) => {
          onCancel = async () => {
            await delay(60);
            const status = (await rpc(endpoint, "tools/list", {})).status;
            await record(key + "_CANCEL", { tokenStatus: status });
            resolve();
          };
        });
        await record(key);
        if (key === "STOP") await emit("STOP_READY");
        await cancelled;
        return { stopReason: "cancelled" };
      } else if (key === "PULSE" || key === "PULSE_FINITE") {
        await record(key);
        const pulses = Math.ceil((2 * idleMs + 300) / pulseMs);
        for (let index = 0; key === "PULSE" || index < pulses; index++) {
          await emit("x", index % 2 === 0);
          await delay(pulseMs);
        }
        await emit("Finished streaming");
      } else if (key === "TOOL_OUTPUT") {
        await startTool("incremental", "pending");
        await record(key);
        for (const output of ["Started", "Working", "Finished"]) {
          await delay(idleMs / 2);
          await toolOutput("incremental", output);
        }
        await emit("Finished tools");
      } else if (key === "TOOL_FINITE" || key === "TOOL_THEN_IDLE" || key === "TOOL_TOTAL") {
        await startTool("slow");
        const commandMs = key === "TOOL_TOTAL" ? deadlineMs * 2 : idleMs + quietMs;
        const command = run(process.execPath, ["-e", "setTimeout(() => {}, Number(process.argv[1]))", String(commandMs)], { cwd });
        void command.catch(() => {});
        await record(key, { childPid: command.child.pid });
        if (key === "TOOL_TOTAL") return hang();
        if (key === "TOOL_FINITE") {
          await startTool("short");
          await delay(quietMs / 2);
          await updateTool("short", "completed");
        }
        await command;
        await updateTool("slow", "completed");
        if (key === "TOOL_THEN_IDLE") {
          await updateTool("slow", "in_progress");
          return hang();
        }
        await emit("Finished tools");
      } else if (key === "NOISE") {
        await startTool("pending", "pending");
        await record(key);
        for (;;) {
          await emit("unrelated session output", false, "previous-session");
          await emit(" \t");
          await updateTool("orphan", "in_progress");
          await client.notify(methods.client.session.update, { sessionId, update: {
            sessionUpdate: "tool_call_update", toolCallId: "pending", status: "pending",
            content: [{ type: "content", content: { type: "text", text: " \t" } }], rawOutput: " \t",
          } });
          await toolOutput("pending", "unchanged tool output");
          await delay(50);
        }
      } else if (key === "EXIT") {
        await record(key);
        await emit("Exiting");
        process.exit(17);
      } else if (key === "BLANK") {
        await emit(" \n\t");
      } else if (key === "CANCELLED") {
        await emit("Partial text");
        return { stopReason: "cancelled" };
      } else if (key === "MAX_TOKENS") {
        await emit("Partial text");
        return { stopReason: "max_tokens" };
      } else if (key === "PROVIDER" || key === "AUTH") {
        await new Promise<void>((resolve) => process.stderr.write("x".repeat(3000) + "\nfixture stderr detail\n", () => resolve()));
        throw key === "AUTH" ? new RequestError(401, "fixture token expired") : new RequestError(-32042, "fixture provider detail");
      } else if (key === "PLAN" && !(await readFile(join(root, key), "utf8").catch(() => ""))) {
        await record(key);
        const permission = await client.request(methods.client.session.requestPermission, { sessionId, toolCall: {
          toolCallId: "plan", kind: "switch_mode", title: "Approve Plan",
        }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
        assert.deepEqual(permission.outcome, { outcome: "selected", optionId: "deny" });
      } else {
        await emit("Recovered");
      }
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const { startDaemon } = await import("../../packages/server/src/index.js");
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-acp-turn-")));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  process.env.MYHARNESS_ACP_TURN_IDLE_TIMEOUT_MS = String(idleMs);
  process.env.MYHARNESS_ACP_TURN_TIMEOUT_MS = String(deadlineMs);
  process.env.MYHARNESS_ACP_QUIET_NOTICE_MS = String(quietMs);
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await run("git", ["init", "--initial-branch=main", "--template=", repo]);
    await writeFile(join(repo, "sample.txt"), "Original\n");
    await run("git", ["-C", repo, "add", "sample.txt"]);
    await run("git", ["-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-m", "Initial"]);
    daemon = await startDaemon(dataDir, 0);
    async function api<T = unknown>(route: string, body?: object, status = body ? 202 : 200): Promise<T> {
      const response = await fetch(daemon!.url + "/api" + route, { signal: AbortSignal.timeout(7_000),
        ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      const text = await response.text();
      assert.equal(response.status, status, `${route} ${text}`);
      return JSON.parse(text) as T;
    }
    const { id: workspace } = await api<{ id: string }>("/workspaces", { name: "Fixture", repoRoot: repo }, 201);
    const register = async (handle: string, worker = "") => api<{ id: string }>("/roles", {
      handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag, root, handle, worker],
    }, 201);
    await register("worker");
    const { id: neonRoleId } = await register("neon");
    const { id: astraRoleId } = await register("astra", neonRoleId);
    await register("initialize");
    await register("attach");
    await register("configure");
    const create = async (title: string) => {
      const { id } = await api<{ id: string }>(`/workspaces/${workspace}/rooms`, { title }, 201);
      await configureTestRoom(daemon!.url, id, { neonRoleId, astraRoleId, subagentRoleIds: [], maxConcurrency: 10 });
      return "/rooms/" + id;
    };
    const send = (path: string, text: string) => api(path + "/messages", { text });
    const snapshot = (path: string) => api<View>(path + "?diff=0");
    async function wait(path: string, ready: (view: View) => boolean = (view) => !view.hasActiveJob) {
      const end = Date.now() + deadlineMs + 10_000;
      for (;;) {
        const view = await snapshot(path);
        if (ready(view)) return view;
        assert(Date.now() < end, JSON.stringify({ path, state: view.taskState, events: view.events }));
        await delay(20);
      }
    }
    const last = (view: View, kind: RoomEvent["kind"]) => view.events.findLast((event) => event.kind === kind);
    const lastTurn = (view: View) => last(view, "agent_message")?.payload as TurnPayload;
    const fixtureRecord = async (key: string) =>
      JSON.parse((await readFile(join(root, key), "utf8")).trim().split("\n").at(-1)!) as FixtureRecord;
    const endpoint = async (key: string) => (await fixtureRecord(key)).endpoint;
    const revoked = async (key: string) => assert.equal((await rpc(await endpoint(key), "tools/list", {})).status, 404);
    const expectPaused = (view: View, message: RegExp) => {
      assert.match(last(view, "paused")?.contentText ?? "", message);
      assert.deepEqual(view.taskState.ownedProcessIds ?? [], []);
    };

    for (const group of [
      ["INITIALIZE", "ATTACH", "CONFIGURE"],
      ["SILENCE", "NOISE", "STOP", "TOOL_OUTPUT"],
      ["PULSE", "PULSE_FINITE", "TOOL_FINITE", "TOOL_THEN_IDLE", "TOOL_TOTAL", "EXIT"],
    ]) await Promise.all(group.map(async (key) => {
      const path = await create(key);
      const setup = key === "INITIALIZE" || key === "ATTACH" || key === "CONFIGURE";
      await send(path, `@${setup ? key.toLowerCase() : "worker"} ${key}`);
      const active = await wait(path, (view) => !!view.taskState.ownedProcessIds?.length &&
        (key !== "STOP" || view.liveTurns.some((turn) => turn.text === "STOP_READY")));
      const pids = active.taskState.ownedProcessIds!;
      if (key === "STOP") {
        assert.equal((await rpc(await endpoint(key), "tools/list", {})).status, 200);
        const { turnId } = active.liveTurns[0]!;
        assert.deepEqual(await api(path + "/turns/" + turnId + "/stop", {}, 200), { turnId, stopReason: "cancelled" });
      }
      const view = await wait(path);
      assert(pids.every((pid) => !processTreeIsAlive(pid)), key);
      if (key !== "INITIALIZE") await revoked(key);
      else await fixtureRecord(key);
      if (key === "STOP") {
        assert.equal(lastTurn(view).stopReason, "cancelled");
        assert.equal(last(view, "paused"), undefined);
      } else if (["PULSE_FINITE", "TOOL_FINITE", "TOOL_OUTPUT"].includes(key)) {
        assert.equal(lastTurn(view).stopReason, "end_turn");
        assert(lastTurn(view).durationMs > (key === "PULSE_FINITE" ? idleMs * 2 : idleMs), key);
        assert.match(last(view, "agent_message")!.contentText!, /Finished (streaming|tools)$/u);
      } else if (key === "EXIT") {
        assert.equal(lastTurn(view).stopReason, "provider_error");
        assert(last(view, "paused")?.contentText);
      } else {
        const total = key === "PULSE" || key === "TOOL_TOTAL";
        expectPaused(view, new RegExp(total ? `ACP 回合达到总时限（${deadlineMs} 毫秒）` : `ACP 回合空闲超时（${idleMs} 毫秒）`, "u"));
        if (setup) assert.equal(lastTurn(view), undefined);
        else {
          assert.equal(lastTurn(view).stopReason, "timeout");
          assert.equal(lastTurn(view).timeoutKind, total ? "total" : "idle");
        }
        if (key === "PULSE") assert((last(view, "agent_message")?.contentText?.length ?? 0) > 15);
        if (key === "TOOL_THEN_IDLE") assert(lastTurn(view).durationMs > idleMs * 2);
      }
      const notices = view.events.filter(({ kind }) => kind === "agent_silent").length;
      if (["SILENCE", "NOISE", "TOOL_THEN_IDLE"].includes(key)) assert.equal(notices, 1, key);
      else if (setup || key === "TOOL_FINITE" || key === "TOOL_TOTAL") assert.equal(notices, 0, key);
      if (key === "STOP" || key === "SILENCE") assert.equal((await fixtureRecord(key + "_CANCEL")).tokenStatus, 404);
      if (key === "TOOL_TOTAL") {
        const { childPid } = await fixtureRecord(key);
        assert(childPid && !processIdMayBeActive(childPid), "Timed-out tool process still alive");
      }
      if (["SILENCE", "PULSE", "ATTACH", "STOP"].includes(key)) {
        await send(path, "@worker RECOVER");
        assert.equal(last(await wait(path), "agent_message")?.contentText, "Recovered");
      }
    }));

    const timeoutWorker = await create("Worker timeout and recovery");
    await send(timeoutWorker, "TIMEOUT_WORKER");
    const timedOut = await wait(timeoutWorker);
    expectPaused(timedOut, /ACP 回合空闲超时/u);
    assert.equal(timedOut.taskState.organization?.engineering?.stage, "implement");
    const worktree = timedOut.taskState.worktreePath!;
    assert.equal((await fixtureRecord("WORKER_TIMEOUT")).cwd, worktree);
    assert.equal(await readFile(join(worktree, "sample.txt"), "utf8"), "Partial fixture edit\n");
    assert.equal(timedOut.taskState.finalCommitSha, undefined);
    await revoked("WORKER_TIMEOUT");
    await daemon.close();
    daemon = await startDaemon(dataDir, 0);
    const restored = await snapshot(timeoutWorker);
    assert.equal(restored.taskState.worktreePath, worktree);
    assert.equal(restored.taskState.organization?.engineering?.stage, "implement");
    await api(timeoutWorker + "/resume", {});
    const resumed = await wait(timeoutWorker);
    assert.equal(resumed.taskState.organization?.phase, "done", resumed.taskState.pauseReason);
    assert.equal((await fixtureRecord("WORKER_TIMEOUT")).cwd, worktree);
    assert(resumed.taskState.finalCommitSha);
    const committed = await run("git", ["-C", worktree, "show", `${resumed.taskState.finalCommitSha}:sample.txt`]);
    assert.equal(committed.stdout, "Partial fixture edit\nRecovered fixture edit\n");
    assert.equal(await readFile(join(repo, "sample.txt"), "utf8"), "Original\n");

    const direct = await create("Incomplete direct turns");
    for (const [key, reason, message] of [
      ["BLANK", "empty_reply", /without a reply/u], ["CANCELLED", "adapter_cancelled", /without an operator Stop/u],
      ["MAX_TOKENS", "max_tokens", /Unexpected ACP stop reason max_tokens/u],
      ["PROVIDER", "provider_error", /fixture provider detail[\s\S]*fixture stderr detail/u],
      ["AUTH", "provider_error", /fixture token expired[\s\S]*fixture stderr detail/u],
    ] as const) {
      await send(direct, "@worker " + key);
      const view = await wait(direct);
      expectPaused(view, message);
      assert.equal(lastTurn(view).stopReason, reason);
      assert(!("retryableTurnIds" in view));
      if (key === "CANCELLED") assert.equal(lastTurn(view).acpStopReason, "cancelled");
      if (key === "PROVIDER") assert(!last(view, "paused")!.contentText!.includes("x".repeat(2048)));
    }
    await send(direct, "@worker PLAN");
    const recovered = await wait(direct);
    assert.equal(lastTurn(recovered).stopReason, "end_turn");
    assert.equal(lastTurn(recovered).toolRecovery?.reason, "tool_denied");
    assert.equal(last(recovered, "tool_denied")?.contentText, "Approve Plan");
    await revoked("PLAN");
    assert.equal(last(recovered, "agent_message")?.contentText, "Recovered");

    const actionAbort = await create("Abnormal action turn");
    await send(actionAbort, "ABORT_ACTION");
    const aborted = await wait(actionAbort);
    expectPaused(aborted, /without an operator Stop/u);
    assert.equal(aborted.taskState.organization?.phase, "neon");
    assert.equal(aborted.taskState.organization?.nodes.length, 1);

    const actionOnly = await create("Action only");
    await send(actionOnly, "ACTION_ONLY");
    const completed = await wait(actionOnly);
    assert.equal(completed.taskState.organization?.phase, "done", completed.taskState.pauseReason);
    assert(completed.taskState.finalCommitSha);
    assert.equal(completed.events.filter(({ kind, contentText }) => kind === "agent_message" && !contentText?.trim()).length, 5);
    assert.equal(completed.taskState.organization?.engineering?.result?.summary, "Approved with no text chunk");
    assert.equal(completed.taskState.organization?.briefing?.summary, "Verified task completed");

    const blankWorker = await create("Blank worker");
    await send(blankWorker, "BLANK_WORKER");
    const paused = await wait(blankWorker);
    expectPaused(paused, /without a reply/u);
    assert.equal(paused.taskState.organization?.engineering?.stage, "implement");
    assert.equal(paused.taskState.finalCommitSha, undefined);
    assert.equal(last(paused, "test_result"), undefined);
    assert.equal(await readFile(join(paused.taskState.worktreePath!, "sample.txt"), "utf8"), "Edited by fixture\n");
    assert.equal((await readFile(join(root, "WORKER_EMPTY"), "utf8")).trim().split("\n").length, 1);
    console.log("ACP turn deadline: setup, trusted activity, quiet tools, idle/total limits, Stop, real exit, token revocation, retained-worktree recovery and existing reply cases passed");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === flag) await fixture(process.argv[3]!, process.argv[4]!, process.argv[5]!);
else await verify();
