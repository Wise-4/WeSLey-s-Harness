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
import { startDaemon } from "../../packages/server/src/index.js";
import { processTreeIsAlive } from "../../packages/server/src/process/process-supervisor.js";
import type { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import type { RoomEvent } from "../../packages/server/src/storage/store.js";

const flag = "--acp-turn-fixture";
const deadlineMs = 1_800;
const quietMs = 350;
const run = promisify(execFile);
type View = Awaited<ReturnType<RoomRuntime["readRoom"]>>;
type TurnPayload = { stopReason: string; acpStopReason?: string; turnId: string; durationMs: number; emptyFailure?: { reason: string } };

function rpc(endpoint: string, method: string, params: object) {
  return fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(5_000),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
}

async function fixture(root: string, role: string, workerId: string) {
  const sessionId = randomUUID();
  let endpoint = "";
  let cwd = "";
  const record = (key: string) => appendFile(join(root, key), JSON.stringify({ endpoint }) + "\n");
  const hang = async (): Promise<never> => { await delay(60_000); throw new Error("Fixture was not stopped"); };
  async function action(name: string, args: object) {
    const response = await rpc(endpoint, "tools/call", { name, arguments: args });
    const body = await response.json() as { error?: unknown; result?: { isError?: boolean } };
    assert.equal(response.status, 200);
    assert(body.result && !body.result.isError && !body.error, JSON.stringify(body));
  }
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
    }))
    .onRequest(methods.agent.session.new, async ({ params }) => {
      const server = params.mcpServers[0];
      assert(server && "url" in server);
      endpoint = server.url;
      cwd = params.cwd;
      if (role === "attach") {
        await record("ATTACH");
        await hang();
      }
      return { sessionId, modes: { currentModeId: "edit", availableModes: [
        { id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" },
      ] } };
    })
    .onRequest(methods.agent.session.setMode, () => ({}))
    .onNotification(methods.agent.session.cancel, () => {})
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
      const key = prompt.trimEnd().split(/[\s\n]/u).at(-1)!;
      const emit = (text: string) => client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text },
      } });
      if (role === "neon" && prompt.includes("You are neon in final review.")) {
        await action("review", { verdict: "approve", summary: "Approved with no text chunk" });
      } else if (role === "neon") {
        await action("assign_small", {
          roleId: workerId, task: key === "BLANK_WORKER" ? "WORKER_EMPTY" : "WORKER_EDIT",
          test: { command: "git", args: ["diff", "--check"] },
        });
        if (key === "ABORT_ACTION") return { stopReason: "cancelled" };
      } else if (key === "WORKER_EDIT" || key === "WORKER_EMPTY") {
        await writeFile(join(cwd, "sample.txt"), "Edited by fixture\n");
        await record(key);
        if (key === "WORKER_EDIT") await emit("Implementation complete");
      } else if (key === "SILENCE" || key === "PULSE" || key === "STOP") {
        await record(key);
        if (key === "STOP") await emit("STOP_READY");
        if (key !== "PULSE") return hang();
        for (;;) {
          await emit("x");
          await delay(20);
        }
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
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-acp-turn-")));
  const repo = join(root, "repo");
  process.env.MYHARNESS_ACP_TURN_TIMEOUT_MS = String(deadlineMs);
  process.env.MYHARNESS_ACP_QUIET_NOTICE_MS = String(quietMs);
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await run("git", ["init", "--initial-branch=main", "--template=", repo]);
    await writeFile(join(repo, "sample.txt"), "Original\n");
    await run("git", ["-C", repo, "add", "sample.txt"]);
    await run("git", ["-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-m", "Initial"]);
    daemon = await startDaemon(join(root, "data"), 0);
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
    const { id: workerId } = await register("worker");
    await register("neon", workerId);
    await register("astra");
    await register("attach");
    const create = async (title: string) => "/rooms/" + (await api<{ id: string }>(`/workspaces/${workspace}/rooms`, { title }, 201)).id;
    const send = (path: string, text: string) => api(path + "/messages", { text });
    const snapshot = (path: string) => api<View>(path + "?diff=0");
    async function wait(path: string, ready: (view: View) => boolean = (view) => !view.hasActiveJob) {
      const end = Date.now() + 10_000;
      for (;;) {
        const view = await snapshot(path);
        if (ready(view)) return view;
        assert(Date.now() < end, JSON.stringify({ path, state: view.taskState, events: view.events }));
        await delay(20);
      }
    }
    const last = (view: View, kind: RoomEvent["kind"]) => view.events.findLast((event) => event.kind === kind);
    const lastTurn = (view: View) => last(view, "agent_message")?.payload as TurnPayload;
    const endpoint = async (key: string) => (JSON.parse((await readFile(join(root, key), "utf8")).trim().split("\n").at(-1)!) as { endpoint: string }).endpoint;
    const revoked = async (key: string) => assert.equal((await rpc(await endpoint(key), "tools/list", {})).status, 404);
    const expectPaused = (view: View, message: RegExp) => {
      assert.match(last(view, "paused")?.contentText ?? "", message);
      assert.deepEqual(view.taskState.ownedProcessIds ?? [], []);
    };

    for (const key of ["SILENCE", "PULSE", "ATTACH", "STOP"]) {
      const path = await create(key);
      await send(path, (key === "ATTACH" ? "@attach " : "@worker ") + key);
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
      await revoked(key);
      if (key === "STOP") {
        assert.equal(lastTurn(view).stopReason, "cancelled");
        assert.equal(last(view, "paused"), undefined);
      } else {
        expectPaused(view, /ACP turn exceeded its 1800 ms deadline/u);
        assert.equal(view.events.filter(({ kind }) => kind === "agent_silent").length, key === "SILENCE" ? 1 : 0, key);
        if (key !== "ATTACH") assert.equal(lastTurn(view).stopReason, "timeout");
        if (key === "PULSE") assert((last(view, "agent_message")?.contentText?.length ?? 0) > 15);
      }
      await send(path, "@worker RECOVER");
      assert.equal(last(await wait(path), "agent_message")?.contentText, "Recovered");
    }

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
      assert.deepEqual(view.retryableTurnIds, []);
      if (key === "CANCELLED") assert.equal(lastTurn(view).acpStopReason, "cancelled");
      if (key === "PROVIDER") assert(!last(view, "paused")!.contentText!.includes("x".repeat(2048)));
    }
    await send(direct, "@worker PLAN");
    const rejected = await wait(direct, ({ retryableTurnIds }) => retryableTurnIds.length === 1);
    const retry = lastTurn(rejected);
    assert.equal(retry.stopReason, "empty_reply");
    assert.equal(retry.emptyFailure?.reason, "tool_denied");
    assert.equal(last(rejected, "tool_denied")?.contentText, "Approve Plan");
    await revoked("PLAN");
    await api(direct + "/turns/" + retry.turnId + "/retry", {});
    assert.equal(last(await wait(direct), "agent_message")?.contentText, "Recovered");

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
    assert.equal(completed.events.filter(({ kind, contentText }) => kind === "agent_message" && !contentText?.trim()).length, 2);
    assert.equal(completed.taskState.organization?.briefing?.summary, "Approved with no text chunk");

    const blankWorker = await create("Blank worker");
    await send(blankWorker, "BLANK_WORKER");
    const paused = await wait(blankWorker);
    expectPaused(paused, /without a reply/u);
    assert.equal(paused.taskState.organization?.phase, "small");
    assert.equal(paused.taskState.finalCommitSha, undefined);
    assert.equal(last(paused, "test_result"), undefined);
    assert.equal(await readFile(join(paused.taskState.worktreePath!, "sample.txt"), "utf8"), "Edited by fixture\n");
    assert.equal((await readFile(join(root, "WORKER_EMPTY"), "utf8")).trim().split("\n").length, 1);
    console.log("ACP turn deadline: silent and streaming timeouts, session setup, Stop, token revocation, fresh turns, incomplete replies, explicit retry and action-only delivery passed");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === flag) await fixture(process.argv[3]!, process.argv[4]!, process.argv[5]!);
else await verify();
