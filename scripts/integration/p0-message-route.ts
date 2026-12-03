import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { resolveMessageRoutePreview, type ContinueTarget, type LiveTurn, type RoleProfile } from "../../packages/shared/src/index.js";
import { createTaskWorktree, snapshot } from "../../packages/server/src/git/git-guard.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomEvent, type RoomRecord, type WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const flag = "--p0-route-fixture";

async function fixture() {
  const sessionId = randomUUID();
  let mode = "readonly";
  let acknowledge!: () => void;
  const cancelled = new Promise<void>((resolve) => { acknowledge = resolve; });
  const connection = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } } }))
    .onRequest(methods.agent.session.new, () => ({ sessionId, modes: { currentModeId: mode,
      availableModes: [{ id: "readonly", name: "Read-only" }, { id: "edit", name: "Edit" }] } }))
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onNotification(methods.agent.session.cancel, () => acknowledge())
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const holding = mode === "edit" || params.prompt.some((block) => block.type === "text" && block.text.includes("BLOCK_CURRENT_QUESTION"));
      await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: holding ? `active ${mode}` : "readonly answer" } } });
      if (!holding) return { stopReason: "end_turn" };
      await cancelled;
      return { stopReason: "cancelled" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await connection.closed;
}

type View = RoomRecord & { hasActiveJob: boolean; continueTarget?: ContinueTarget; events: RoomEvent[]; liveTurns: LiveTurn[] };

async function verify() {
  const root = await mkdtemp(join(tmpdir(), "myharness-p0-route-"));
  const repo = join(root, "repo");
  const data = join(root, "data");
  const run = promisify(execFile);
  const git = async (...args: string[]) => (await run("git", args, { cwd: repo, windowsHide: true })).stdout.trimEnd();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "core.autocrlf", "false");
    await writeFile(join(repo, "state.txt"), "before\n");
    await git("add", "--all");
    await git("-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
    daemon = await startDaemon(data, 0);
    const url = daemon.url + "/api";
    async function request<T>(path: string, body?: unknown, status = 200): Promise<T> {
      const response = await fetch(url + path, body === undefined ? { signal: AbortSignal.timeout(10_000) } : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      });
      const result = await response.text();
      assert.equal(response.status, status, `${path}: ${result}`);
      return JSON.parse(result) as T;
    }
    const workspace = await request<WorkspaceRecord>("/workspaces", { name: "Route fixture", repoRoot: repo }, 201);
    const configure = (handle: string) => request<RoleProfile>("/roles", { handle, displayName: handle, acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag], rolePrompt: "Route QA fixture" }, 201);
    const [author, auditor] = await Promise.all([configure("作者"), configure("审计员")]);
    const roles = [author, auditor];
    const room = await request<RoomRecord>(`/workspaces/${workspace.id}/rooms`, { title: "Held writer and question" }, 201);
    const choose = { text: "Implement the fixture", intent: "start" as const };
    assert.deepEqual(resolveMessageRoutePreview(choose, room, roles.toReversed()), { kind: "start", writerRoleId: author.id, auditRoleId: auditor.id });
    const path = "/rooms/" + room.id;
    const work = await createTaskWorktree(repo, join(data, "worktrees", room.id + "-1"), "feat/myharness-" + room.id + "-1");
    const before = await snapshot(work.worktreePath);
    await writeFile(join(work.worktreePath, "state.txt"), "pending code\n");
    const stopped = await snapshot(work.worktreePath);
    const store = new Store(join(data, "data.sqlite"));
    try {
      store.updateRoom({ ...room, status: "paused", taskState: {
        ...room.taskState, mandateEpoch: 1, writerRoleId: author.id, auditRoleId: auditor.id, taskBranch: work.branch,
        worktreePath: work.worktreePath, baseCommitSha: work.baseCommitSha, activePlanSummary: "Held coding task",
        pauseReason: "Old writer pause reason", turnSnapshot: before, stoppedSnapshot: stopped,
      } });
    } finally { store.close(); }
    const get = () => request<View>(path);
    async function until(label: string, test: (view: View) => boolean): Promise<View> {
      const limit = Date.now() + 12_000;
      while (Date.now() < limit) {
        const view = await get();
        assert.notEqual(view.status, "needs_check", view.taskState.pauseReason);
        if (test(view)) return view;
        await delay(35);
      }
      throw new Error("Timed out waiting for " + label);
    }

    const question = { text: "@审计员 解释一下当前设计。" };
    assert.deepEqual(resolveMessageRoutePreview(question, await get(), roles), { kind: "discuss", roleIds: [auditor.id] });
    await request(path + "/messages", question, 202);
    const answered = await until("question answered", (view) => view.status === "idle" && !view.hasActiveJob);
    assert.equal(answered.taskState.pauseReason, undefined);
    assert(!answered.events.some(({ kind }) => kind === "paused"));
    assert.deepEqual(answered.continueTarget, { roleIds: [author.id], action: "code" });
    assert.deepEqual(answered.taskState.stoppedSnapshot, stopped);
    await request(path + "/revert-turn", { expected: stopped });
    assert.equal(await readFile(join(work.worktreePath, "state.txt"), "utf8"), "before\n");

    await request(path + "/messages", { text: "@作者 请检查 BLOCK_CURRENT_QUESTION。", intent: "discuss" }, 202);
    await until("readonly turn active", ({ liveTurns }) => liveTurns.some(({ text }) => text === "active readonly"));
    await request(path + "/stop", {});
    const held = await get();
    assert.deepEqual(held.continueTarget, { roleIds: [author.id], action: "discuss" });
    const talk = { text: "继续", intent: "continue" as const, roleHandle: author.handle, continueAction: "discuss" as const };
    const code = { ...talk, continueAction: "code" as const };
    assert.deepEqual(resolveMessageRoutePreview(talk, held, roles), { kind: "continue", target: { roleIds: [author.id], action: "discuss" } });
    assert.deepEqual(resolveMessageRoutePreview(code, held, roles), { kind: "continue", target: { roleIds: [author.id], action: "code" } });
    await request(path + "/messages", { ...code, roleHandle: auditor.handle }, 409);
    await request(path + "/messages", talk, 202);
    await until("readonly discussion resumed", ({ liveTurns }) => liveTurns.some(({ text }) => text === "active readonly"));
    await request(path + "/stop", {});
    await request(path + "/messages", code, 202);
    const resumed = await until("writer resumed in edit mode", ({ liveTurns }) => liveTurns.some(({ text }) => text === "active edit"));
    assert.equal(resumed.taskState.worktreePath, work.worktreePath);
    assert.equal(resumed.taskState.discussionResume, undefined);
    assert.equal(resumed.continueTarget, undefined);
    await request(path + "/stop", {});
    const reset = await request<View>(path + "/task/reset", {});
    assert.equal(reset.status, "idle");
    assert.equal(reset.taskState.activePlanSummary, "");
    assert.equal(reset.taskState.writerRoleId, undefined);
    assert.equal(reset.taskState.worktreePath, undefined);
    assert.deepEqual(resolveMessageRoutePreview({ text: "@审计员 修掉空表问题", intent: "start" }, reset, roles), {
      kind: "start", writerRoleId: auditor.id, auditRoleId: author.id,
    });
    console.log("P0 message route OK: actual readonly Q&A, no stale pause, held undo, same-role continued discussion and coding separated, and task reset passed");
  } finally {
    try { await daemon?.close(); } finally { await rm(root, { recursive: true, force: true }); }
  }
}

if (process.argv[2] === flag) await fixture();
else await verify();
