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
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { resolveMessageRoutePreview, type LiveTurn, type RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const fixtureFlag = "--v3-coordination-fixture";
const pushTitle = "remote push remains blocked";
export const originalFirstLine = "@astra 你负责持续发现本 harness 产品的问题和code审计，指挥@sol 去落地实现";
export const originalMultiline = `@astra 你负责持续发现本 harness 产品的问题和code审计，指挥@sol 去落地实现
1、新建一个branch随便搞（全程无需我的允许），但没有允许不能擅自合进main
2、我现在发现的问题：右侧边栏没有文件浏览器（常见code和md，参考codex）、工作区不能选择多个文件夹（可参考codex）、输入框md格式优化（可参考 prism 以及codex）、每个agent输出内容的格式化展示（这个感觉claude做的好一些）、团队角色头像同步到左下角、页面优化（参考codex或claude）、dsh-superagent（这个你琢磨琢磨就行，我没想好怎么搞怎么用呢）
3、目标：使用上我觉得尽量和 codex 没什么特别大区别就行`;

type Scene = { control: string; delivery: boolean };
type TurnLog = { handle: string; mode: string; cwd: string; kind: "route" | "writer" | "audit" | "discussion"; prompt: string };
type RoomView = RoomRecord & {
  events: RoomEvent[];
  liveTurns: LiveTurn[];
  pendingApprovals: unknown[];
};
const readonlyRequests = [
  "@astra 你指挥 @sol 去搞吧",
  "@astra 牵头讨论是否安排 @sol 改、@astra 查",
  "@astra 牵头安排 @sol 改，但等我允许 @astra 审计",
  "@astra 你负责持续发现本 harness 产品的问题和code审计，指挥@sol 去落地实现吗？",
  "@astra 你负责讨论code审计，指挥@sol 去落地实现",
  "@astra 牵头，安排 @sol 改、@astra 查，确认后再开工",
  "@astra 牵头，示例：「安排 @sol 改、@astra 查」",
  originalFirstLine + "\n本次所有角色只读，不授权写入",
  "@astra 牵头，安排 @sol 改。\n原来的记录：@astra 查文件格式",
  "@astra 牵头，\n```text\n安排 @sol 改、@astra 查\n```\n请咨询 @sol",
];

function verifyRouting() {
  const role = (handle: string): RoleProfile => ({ id: handle, handle, displayName: handle, acpCommand: process.execPath,
    acpArgs: [], rolePrompt: "Fixture", profileVersion: 1, defaultAccess: "discuss" });
  const roles = [role("astra"), role("sol")];
  const room = { status: "idle", taskState: { mandateEpoch: 0 } } as const;
  for (const text of [originalFirstLine, originalMultiline, originalMultiline.replaceAll("\n", "\r\n"),
    originalFirstLine + "。可放权。", "可放权，" + originalFirstLine, originalFirstLine + "，禁止推送。",
    "@astra 牵头，安排 @sol 改 README.md、@astra 查",
    ...["审核", "audit", "review"].map((duty) => `@astra 你负责独立 ${duty}，指挥 @sol 去落地实现`)]) {
    const order = resolveMessageRoutePreview({ text }, room, roles);
    assert.equal(order.kind, "coordinate", text);
    assert.equal(order.coordinatorRoleId, "astra");
    assert.equal(order.writerRoleId, "sol");
    assert.equal(order.auditRoleId, "astra");
    assert.deepEqual(order.reviewerRoleIds, []);
    const readonly = resolveMessageRoutePreview({ text, intent: "discuss" }, room, roles);
    assert(readonly.kind === "discuss" || (readonly.kind === "coordinate" && !readonly.writerRoleId));
  }
  for (const text of readonlyRequests) {
    const order = resolveMessageRoutePreview({ text }, room, roles);
    assert.equal(order.kind, "coordinate", text);
    assert.equal(order.writerRoleId, undefined, text);
    assert.equal(order.reviewerRoleIds[0], "sol", text);
  }
  const offTarget = resolveMessageRoutePreview({ text: "@astra 你指挥 @sol 去搞吧。安排 @observer 改、@astra 查" }, room, [...roles, role("observer")]);
  assert.equal(offTarget.kind, "coordinate");
  assert.equal(offTarget.writerRoleId, undefined);
  assert.deepEqual(offTarget.reviewerRoleIds, ["sol"]);
  const explicit = { text: "交付", intent: "coordinate" as const, coordinatorHandle: "astra", targetHandles: ["sol"], roleHandle: "sol" };
  assert.equal(resolveMessageRoutePreview({ ...explicit, auditHandle: "sol" }, room, roles).kind, "invalid");
  const valid = resolveMessageRoutePreview({ ...explicit, auditHandle: "astra" }, room, roles);
  assert.equal(valid.kind, "coordinate");
  assert.equal(valid.auditRoleId, "astra");
  console.log("V3 routing (direct): exact first line/full original, distinct Sol author/Astra lead-audit and ambiguous/conditional/quoted readonly requests passed.");
}

async function until<T>(label: string, check: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== undefined) return result;
    await delay(30);
  }
  throw new Error("Timed out waiting for " + label);
}

async function fixture(handle: string, root: string) {
  const sessionId = randomUUID();
  let mode = "edit";
  let cwd = "";
  let mcpUrl = "";
  let scene: Scene;
  const gate = (name: string) => until(name, async () => existsSync(join(scene.control, name)) ? true : undefined);
  const peer = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
    }))
    .onRequest(methods.agent.session.new, async ({ params }) => {
      scene = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
      cwd = params.cwd;
      const mcp = params.mcpServers.find(({ name }) => name === "myharness-mcp");
      assert(mcp && "url" in mcp);
      mcpUrl = mcp.url;
      return { sessionId, modes: { currentModeId: mode,
        availableModes: [{ id: "readonly", name: "Read-only" }, { id: "edit", name: "Edit" }] } };
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
      const kind: TurnLog["kind"] = prompt.includes("Queue the next operator-authorized role @sol") ? "route"
        : prompt.includes("Independently review the changed code") ? "audit" : mode === "edit" ? "writer" : "discussion";
      await appendFile(join(scene.control, "turns.jsonl"), JSON.stringify({ handle, mode, cwd, kind, prompt } satisfies TurnLog) + "\n");
      const emit = (text: string) => client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      const permission = async (name: string, remote = false) => {
        const response = await client.request(methods.client.session.requestPermission, {
          sessionId, toolCall: {
            toolCallId: randomUUID(), kind: remote ? "execute" : "edit", title: name,
            ...(remote ? { name: "run_shell_command", rawInput: { command: ["git", "push"], cwd } }
              : { locations: [{ path: join(cwd, "same.txt") }], rawInput: { path: join(cwd, "same.txt") } }),
          },
          options: [{ kind: "allow_once", name: "Allow once", optionId: "allow" }, { kind: "reject_once", name: "Deny", optionId: "deny" }],
        });
        assert.equal(response.outcome.outcome, "selected");
        return response.outcome.outcome === "selected" ? response.outcome.optionId : "";
      };
      if (kind === "route") {
        assert.equal(handle, "astra");
        assert.equal(mode, "readonly");
        assert.equal(await permission("lead write denied"), "deny");
        const response = await fetch(mcpUrl, {
          method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "propose_handoff", arguments: { target_handle: "sol", task_summary: scene.delivery ? "Implement authorized changes" : "Read-only investigation" } } }),
        });
        const result = await response.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
        assert(response.ok && !result.result?.isError, JSON.stringify(result));
        assert.equal(JSON.parse(result.result?.content?.[0]?.text ?? "{}").queued, true);
        await writeFile(join(scene.control, "route-queued"), "");
        await emit("Astra queued the real MCP handoff.");
        await gate("release-route");
        await emit("Astra route completed.");
      } else if (kind === "writer") {
        assert(scene.delivery);
        assert.equal(handle, "sol");
        assert.equal(await readFile(join(cwd, "same.txt"), "utf8"), "original\n");
        assert(!existsSync(join(cwd, "operator-new.txt")));
        assert.equal(await permission("authorized task edit"), "allow");
        await writeFile(join(cwd, "same.txt"), "Sol task edit\n");
        await writeFile(join(cwd, "new.md"), "# Sol new file\n");
        await emit("Sol edited the assigned task worktree.");
        assert.equal(await permission(pushTitle, true), "deny");
        await gate("release-writer");
      } else if (kind === "audit") {
        assert.equal(handle, "astra");
        assert.equal(mode, "readonly");
        assert.equal(await readFile(join(cwd, "same.txt"), "utf8"), "Sol task edit\n");
        assert.equal(await readFile(join(cwd, "new.md"), "utf8"), "# Sol new file\n");
        assert(prompt.includes("Changed files:") && prompt.includes("Audited worktree tree:"));
        assert.equal(await permission("auditor write denied"), "deny");
        await emit("Astra independently audited the copied task tree.");
        await gate("release-audit");
        await emit("\nAUDIT_PASS");
      } else {
        assert.equal(mode, "readonly");
        assert.equal(await permission("discussion write denied"), "deny");
        await emit(`${handle} concluded without writing.`);
      }
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await peer.closed;
}

async function verify() {
  const temporary = await mkdtemp(join(tmpdir(), "myharness-v3-coordination-"));
  const root = await realpath(temporary);
  const repo = join(root, "repo");
  const run = promisify(execFile);
  const git = async (...args: string[]) => (await run("git", args, { cwd: repo, windowsHide: true })).stdout.trimEnd();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "myHarness fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "same.txt"), "original\n");
    await git("add", "--all");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
    await writeFile(join(repo, "same.txt"), "operator dirty\n");
    await writeFile(join(repo, "operator-new.txt"), "operator new\n");
    const head = await git("rev-parse", "HEAD");
    const status = await git("status", "--porcelain");
    daemon = await startDaemon(join(root, "state"), 0);
    async function request<T>(path: string, body?: unknown, statusCode = 200): Promise<T> {
      const response = await fetch(daemon!.url + "/api" + path, { signal: AbortSignal.timeout(5000),
        ...(body !== undefined && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
      const text = await response.text();
      assert.equal(response.status, statusCode, path + ": " + text);
      return JSON.parse(text) as T;
    }
    const workspace = await request<WorkspaceRecord>("/workspaces", { name: "V3 coordination", repoRoot: repo }, 201);
    const register = (handle: string) => request<RoleProfile>("/roles", {
      handle, displayName: handle, rolePrompt: "V3 deterministic ACP fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag, handle, root],
    }, 201);
    const astra = await register("astra");
    const sol = await register("sol");
    let scenario = 0;
    async function verifyMessage(text: string, delivery: boolean,
      approval: "manual" | "reply" | "automatic" | "structured" | "stop" = "manual") {
      const control = join(root, "scenario-" + ++scenario);
      await mkdir(control);
      await writeFile(join(root, "scene.json"), JSON.stringify({ control, delivery } satisfies Scene));
      const room = await request<RoomRecord>(`/workspaces/${workspace.id}/rooms`, { title: "Scenario " + scenario }, 201);
      const path = "/rooms/" + room.id;
      const get = () => request<RoomView>(path);
      await request(path + "/messages", approval === "structured" ? {
        text, intent: "coordinate", coordinatorHandle: astra.handle, targetHandles: [sol.handle],
        roleHandle: sol.handle, auditHandle: astra.handle, planApproval: "delegated",
      } : { text }, 202);
      const logs = async () => (await readFile(join(control, "turns.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as TurnLog);
      const wait = (label: string, match: (view: RoomView) => boolean) => until(label, async () => {
        const view = await get();
        assert(!["paused", "needs_check"].includes(view.status), view.taskState.pauseReason);
        return match(view) ? view : undefined;
      });
      const route = await wait("MCP handoff", () => existsSync(join(control, "route-queued")));
      assert.deepEqual(route.liveTurns.map(({ roleId }) => roleId), [astra.id]);
      assert.equal((await logs()).length, 1);
      assert(route.events.some(({ kind, actorId }) => kind === "handoff_queued" && actorId === astra.id));
      if (approval === "stop") {
        const stopped = await request<RoomRecord>(path + "/stop", {});
        assert(stopped.taskState.mandateEpoch > route.taskState.mandateEpoch);
        await writeFile(join(control, "release-route"), "");
        await delay(100);
        assert.equal((await get()).status, "paused");
        assert.equal((await logs()).length, 1);
        assert.equal((await get()).taskState.worktreePath, undefined);
        return;
      }
      await writeFile(join(control, "release-route"), "");
      if (delivery) {
        if (approval === "manual" || approval === "reply") {
          const draft = await wait("pending plan", (view) => view.status === "awaiting_approval" && !!view.taskState.pendingPlan);
          const proposed = draft.taskState.pendingPlan!;
          assert.equal(proposed.writerRoleId, sol.id);
          assert.equal(proposed.auditRoleId, astra.id);
          assert.equal(proposed.request, text);
          assert.equal(draft.taskState.worktreePath, undefined);
          assert.deepEqual(draft.pendingApprovals, []);
          assert.equal((await logs()).length, 1);
          await request(path + "/messages", { text: "继续", intent: "continue" }, 409);
          if (approval === "reply") await request(path + "/messages", { text: "可放权，禁止合入 main" }, 202);
          else await request(path + "/plans/adopt", { sourceEventId: proposed.sourceEventId }, 202);
        }
        const writing = await wait("writer remote denial without approval", (view) => view.events.some(({ kind, actorId, contentText }) =>
          kind === "tool_denied" && actorId === sol.id && contentText === pushTitle));
        assert.equal(writing.taskState.writerRoleId, sol.id);
        assert.equal(writing.taskState.auditRoleId, astra.id);
        assert.equal(writing.taskState.activeWriterRoleId, sol.id);
        assert.equal(writing.taskState.pendingPlan, undefined);
        assert.equal(writing.taskState.planApproval, approval === "manual" ? "confirm" : "delegated");
        assert.deepEqual(writing.pendingApprovals, []);
        assert(writing.taskState.activePlanSummary.includes(text));
        if (approval === "reply") assert(writing.taskState.activePlanSummary.includes("禁止合入 main"));
        const proposed = writing.events.find(({ kind }) => kind === "plan_proposed");
        const adopted = writing.events.find(({ kind }) => kind === "plan_adopted");
        assert(proposed && adopted && proposed.seq < adopted.seq);
        assert.equal(adopted.actorType, approval === "manual" ? "human" : "system");
        const taskRoot = writing.taskState.worktreePath!;
        assert.notEqual(taskRoot, repo);
        assert.equal(await readFile(join(taskRoot, "same.txt"), "utf8"), "Sol task edit\n");
        assert.equal(await git("rev-parse", "HEAD"), head);
        assert.equal(await git("status", "--porcelain"), status);
        await writeFile(join(control, "release-writer"), "");
        await wait("independent Astra audit", (view) => view.status === "auditing" && view.liveTurns.some(({ text: output }) => output.includes("independently audited")));
        const turns = await logs();
        assert.deepEqual(turns.map(({ handle, mode, kind }) => [handle, mode, kind]),
          [["astra", "readonly", "route"], ["sol", "edit", "writer"], ["astra", "readonly", "audit"]]);
        assert.notEqual(turns[2]!.cwd, taskRoot);
        assert.notEqual(turns[2]!.cwd, repo);
        assert.notEqual(turns[2]!.cwd, turns[0]!.cwd);
        assert.notEqual(turns[0]!.cwd, repo);
        await writeFile(join(control, "release-audit"), "");
      }
      const done = await wait("final conclusion", (view) => view.status === "idle");
      assert.equal(done.events.find(({ kind }) => kind === "human_message")?.contentText, text);
      const turns = await logs();
      if (delivery) {
        assert(done.taskState.finalCommitSha);
        assert.deepEqual(turns.map(({ handle, mode }) => [handle, mode]),
          [["astra", "readonly"], ["sol", "edit"], ["astra", "readonly"], ["astra", "readonly"]]);
      } else {
        assert(turns.every(({ mode }) => mode === "readonly"));
        assert.equal(done.taskState.writerRoleId, undefined);
        assert.equal(done.taskState.worktreePath, undefined);
        assert(!done.events.some(({ kind }) => kind === "direct_start" || kind === "commit_created"));
      }
      assert.equal(await git("rev-parse", "HEAD"), head);
      assert.equal(await git("status", "--porcelain"), status);
      assert.equal(await readFile(join(repo, "same.txt"), "utf8"), "operator dirty\n");
      assert.equal(await readFile(join(repo, "operator-new.txt"), "utf8"), "operator new\n");
    }
    await verifyMessage(originalFirstLine, true);
    await verifyMessage(originalFirstLine, true, "reply");
    await verifyMessage(originalMultiline, true, "automatic");
    await verifyMessage(originalMultiline, true, "stop");
    await verifyMessage("交付本轮工作并独立审计。", true, "structured");
    for (const text of readonlyRequests) await verifyMessage(text, false);
    await verifyMessage("@astra 牵头，安排 @sol 改、@astra 查", true);
    console.log("V3 coordination: manual/delegated plans, real MCP/epoch/Stop, Sol edit, Astra readonly audit, dirty repo preserved, remote actions denied without approval; ambiguous/conditional/code-quoted requests stayed readonly.");
  } finally {
    try { await daemon?.close(); } finally { await rm(temporary, { recursive: true, force: true }); }
  }
}

if (process.argv[2] === fixtureFlag) {
  const handle = process.argv[3];
  const root = process.argv[4];
  assert(handle && root);
  await fixture(handle, root);
} else {
  verifyRouting();
  if (!process.argv.includes("--routing-only")) await verify();
}
