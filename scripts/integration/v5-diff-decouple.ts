import { configureTestRoom, installShortTaskTeam } from "./short-task-peer.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { DeliveryPreview, DeliveryResult, DiffSourceResult, WsEnvelope } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const fixture = "--v5-diff-agent";

async function peer(role: string) {
  const sessionId = randomUUID();
  let cwd = "";
  let mode = role === "writer" ? "edit" : "readonly";
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      cwd = params.cwd;
      return { sessionId, modes: { currentModeId: mode,
        availableModes: [{ id: "edit", name: "Edit" }, { id: "readonly", name: "Read only" }] } };
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ client }) => {
      if (role === "writer") {
        assert.equal(mode, "edit");
        const target = join(cwd, "answer.ts");
        await writeFile(target, await readFile(target, "utf8") + `// v5 ${randomUUID()}\n`);
      } else {
        assert.equal(mode, "edit");
      }
      await client.notify(methods.client.session.update, { sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: role === "writer" ? "Applied the requested change" : "AUDIT_PASS" } } });
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

type RoomView = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[] };

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-v5-diff-")));
  const repo = join(root, "repo");
  const featurePath = join(root, "feature");
  const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  async function api<T>(path: string, body?: unknown, status = 200): Promise<T> {
    const response = await fetch(daemon!.url + path, {
      signal: AbortSignal.timeout(15_000),
      ...(body !== undefined && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const output = await response.text();
    assert.equal(response.status, status, `${path}: ${output}`);
    return JSON.parse(output) as T;
  }
  async function status(path: string, method = "GET"): Promise<number> {
    const response = await fetch(daemon!.url + path, { method, signal: AbortSignal.timeout(15_000) });
    await response.arrayBuffer();
    return response.status;
  }
  async function complete(path: string, except?: string): Promise<RoomView> {
    const deadline = Date.now() + 25_000;
    for (;;) {
      const room = await api<RoomView>(path);
      if (room.status === "idle" && !room.hasActiveJob && room.taskState.finalCommitSha && room.taskState.finalCommitSha !== except) return room;
      assert(Date.now() < deadline && !["paused", "awaiting_approval", "needs_check", "interrupted_on_restart", "stopping"].includes(room.status),
        JSON.stringify({ taskState: room.taskState, events: room.events.map((event) => [event.kind, event.actorId, event.contentText?.slice(0, 120)]) }));
      await delay(30);
    }
  }

  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await git(repo, "config", "user.name", "Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "answer.ts"), "export const answer = 1;\n");
    await writeFile(join(repo, "tracked.txt"), "tracked\n");
    await writeFile(join(repo, ".gitignore"), "local-build.txt\n");
    await writeFile(join(repo, "recreated.txt"), "original\n");
    await writeFile(join(repo, "mode b mode.txt"), "unchanged\n");
    await writeFile(join(repo, "bin b file.bin"), Buffer.from([0, 3, 4]));
    await git(repo, "add", "--all");
    await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");

    await git(repo, "worktree", "add", "-b", "feature", featurePath, "HEAD");
    await writeFile(join(featurePath, "feature.txt"), "feature\n");
    await rename(join(featurePath, "tracked.txt"), join(featurePath, "已重命名.txt"));
    if (process.platform !== "win32") await chmod(join(featurePath, "mode b mode.txt"), 0o755);
    await git(featurePath, "add", "--all");
    await git(featurePath, "update-index", "--chmod=+x", "--", "mode b mode.txt");
    await git(featurePath, "-c", "commit.gpgsign=false", "commit", "-m", "Feature");
    await git(repo, "worktree", "remove", featurePath);

    await writeFile(join(repo, "answer.ts"), "export const answer = 1; // local\n");
    await writeFile(join(repo, "tracked.txt"), "tracked staged\n");
    await git(repo, "add", "tracked.txt");
    await git(repo, "rm", "--cached", "recreated.txt");
    await writeFile(join(repo, "recreated.txt"), "recreated\n");
    await writeFile(join(repo, "untracked.txt"), "untracked\n");
    await writeFile(join(repo, "空 b 文件.txt"), "");
    await writeFile(join(repo, "bin b file.bin"), Buffer.from([0, 7, 4]));
    await writeFile(join(repo, "untracked.bin"), Buffer.from([0, 6, 4]));

    daemon = await startDaemon(join(root, "state"), 0);
    const workspace = await api<{ id: string; defaultBranch: string }>("/api/workspaces", { name: "V5 diff", repoRoot: repo }, 201);
    const room = await api<{ id: string }>(`/api/workspaces/${workspace.id}/rooms`, { title: "Diff and decouple" }, 201);
    const roomPath = `/api/rooms/${room.id}`;

    const branches = await api<{ defaultBranch: string; current?: string; branches: string[] }>(`/api/workspaces/${workspace.id}/branches`);
    assert.equal(branches.defaultBranch, "main");
    assert.equal(branches.current, "main");
    assert(branches.branches.includes("main") && branches.branches.includes("feature"), JSON.stringify(branches));

    const working = await api<DiffSourceResult>(roomPath + "/diffs?source=working_tree");
    assert.equal(working.source, "working_tree");
    assert.equal(working.reviewable, false);
    assert.deepEqual(working.files.toSorted(), ["answer.ts", "bin b file.bin", "recreated.txt", "tracked.txt",
      "untracked.txt", "untracked.bin", "空 b 文件.txt"].toSorted());
    assert.match(working.stat, /7 files changed, 4 insertion\(s\)\(\+\), 3 deletion\(s\)\(-\)/u);
    assert.match(working.stat, /bin b file\.bin \| Bin/u);
    assert.match(working.stat, /untracked\.bin \| Bin/u);
    assert(working.patch.includes("untracked.txt") && working.stat.includes("answer.ts"));

    const branch = await api<DiffSourceResult>(roomPath + "/diffs?" + new URLSearchParams({ source: "branch", ref: "feature" }));
    assert.equal(branch.source, "branch");
    assert.equal(branch.reviewable, false);
    assert.deepEqual(branch.files.toSorted(), ["feature.txt", "mode b mode.txt", "已重命名.txt"].toSorted());
    assert.match(branch.stat, /3 files changed, 1 insertion\(s\)\(\+\), 0 deletion\(s\)\(-\)/u);
    assert(branch.patch.includes("feature.txt"));

    for (const ref of ["--output=/tmp/v5", "main;touch /tmp/v5", "HEAD~1", "../main", "feature^{tree}", ""]) {
      assert.equal(await status(roomPath + "/diffs?" + new URLSearchParams({ source: "branch", ref })), 400, ref);
    }
    assert.equal(await status(roomPath + "/diffs?source=evil"), 400);
    assert.equal(await status(roomPath + "/diffs?" + new URLSearchParams({ source: "working_tree", ref: "main" })), 400);
    assert.equal(await status(roomPath + "/diffs?source=task"), 404);
    assert.equal(await status(roomPath + "/task/reset", "POST"), 200);

    await git(repo, "reset", "--hard", "HEAD");
    await git(repo, "clean", "-fd");
    for (const role of ["writer", "audit"]) {
      await api("/api/roles", { handle: role, displayName: role, rolePrompt: "V5 diff fixture", acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixture, role] }, 201);
    }

    const roles = await api<{ id: string; handle: string }[]>("/api/roles");
    const team = await installShortTaskTeam(daemon.url, roles.find(role => role.handle === "writer")!.id);
    await configureTestRoom(daemon.url, room.id, team);
    const opening = await api<RoomView>(roomPath);
    await api(roomPath + "/messages", { text: "修改 answer.ts" }, 202);
    const first = await complete(roomPath);
    assert(first.events.length > opening.events.length);
    const firstBranch = first.taskState.taskBranch;
    const firstCommit = first.taskState.finalCommitSha;
    assert(firstBranch && firstCommit);
    assert.match(firstBranch, new RegExp("^feat/myharness-" + room.id + "-\\d+$", "u"));
    assert.notEqual(first.taskState.worktreePath, undefined);

    const taskDiff = await api<DiffSourceResult>(roomPath + "/diffs?source=task");
    assert.equal(taskDiff.source, "task");
    assert.equal(taskDiff.reviewable, true);
    assert(taskDiff.files.includes("answer.ts"), JSON.stringify(taskDiff.files));
    assert(taskDiff.patch.includes("answer.ts"));

    const preview = await api<DeliveryPreview>(roomPath + "/delivery/preflight");
    const delivered = await api<DeliveryResult>(roomPath + "/delivery/merge", {
      expectedDefaultHead: preview.defaultHead, expectedTaskHead: preview.taskHead,
    });
    assert.equal(delivered.commitSha, firstCommit);
    assert.equal(await git(repo, "rev-parse", "HEAD"), firstCommit);

    const beforeReset = await api<RoomView>(roomPath);
    await writeFile(join(first.taskState.worktreePath!, "local-build.txt"), "ignored build artifact");
    const reset = await api<RoomRecord>(roomPath + "/task/reset", {});
    assert.equal(reset.status, "idle");
    for (const field of ["taskBranch", "worktreePath", "baseCommitSha", "finalCommitSha", "lastAuditedTreeSha", "setup"] as const) {
      assert.equal(reset.taskState[field], undefined, field);
    }
    assert.deepEqual(reset.taskState.team, team);
    assert.equal(reset.taskState.inboxGroup, "idle");
    assert(reset.taskState.mandateEpoch > beforeReset.taskState.mandateEpoch);
    assert.equal(await readFile(join(first.taskState.worktreePath!, "local-build.txt"), "utf8"), "ignored build artifact");
    const afterReset = await api<RoomView>(roomPath);
    assert.deepEqual(afterReset.events.map(({ id }) => id), beforeReset.events.map(({ id }) => id));
    assert.equal(await status(roomPath + "/task/reset", "POST"), 200);

    await api(roomPath + "/messages", { text: "修改 answer.ts 第二轮" }, 202);
    const second = await complete(roomPath, firstCommit);
    const secondBranch = second.taskState.taskBranch;
    const secondCommit = second.taskState.finalCommitSha;
    assert(secondBranch && secondCommit);
    assert.equal(second.taskState.worktreePath, first.taskState.worktreePath);
    assert.notEqual(secondBranch, firstBranch);
    assert.notEqual(secondCommit, firstCommit);
    assert.match(secondBranch, new RegExp("^feat/myharness-" + room.id + "-\\d+$", "u"));
    assert(first.events.every(({ id }) => second.events.some((event) => event.id === id)));
    assert.equal(await git(repo, "rev-parse", "refs/heads/" + firstBranch), firstCommit);
    const secondDiff = await api<DiffSourceResult>(roomPath + "/diffs?source=task");
    assert(secondDiff.files.includes("answer.ts"));

    const missingPath = second.taskState.worktreePath!;
    await api(roomPath + "/stop", {});
    await writeFile(join(missingPath, "undelivered.txt"), "Keep this work");
    const blockedReset = await fetch(daemon.url + roomPath + "/task/reset", { method: "POST", signal: AbortSignal.timeout(5000) });
    assert.equal(blockedReset.status, 409);
    assert.match(await blockedReset.text(), /undelivered changes/u);
    await rm(missingPath, { recursive: true });
    for (const question of ["What is in the repository?", "Can you still read it?"]) {
      const message = await api<RoomEvent>(roomPath + "/messages", { text: "@audit " + question }, 202);
      const deadline = Date.now() + 10_000;
      for (;;) {
        const view = await api<RoomView>(roomPath);
        if (!view.hasActiveJob && view.events.some(({ kind, id, contentText }) =>
          kind === "agent_message" && id > message.id && contentText === "AUDIT_PASS")) break;
        assert(Date.now() < deadline && view.status !== "needs_check", JSON.stringify(view));
        await delay(30);
      }
    }
    const missing = await api<RoomView>(roomPath);
    const notices = missing.events.filter(({ kind }) => kind === "worktree_missing");
    assert.equal(notices.length, 1);
    assert.deepEqual(notices[0]?.payload, { worktreePath: missingPath });
    assert(!missing.events.slice(second.events.length).some(({ contentText }) => contentText?.includes("ENOENT")));

    const ws = new WebSocket(daemon.url.replace(/^http/u, "ws") + "/ws?roomId=" + room.id);
    const timeout = AbortSignal.timeout(5000);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        timeout.addEventListener("abort", () => reject(timeout.reason), { once: true });
      });
      const received: WsEnvelope[] = [];
      ws.addEventListener("message", ({ data }) => received.push(JSON.parse(String(data)) as WsEnvelope));
      const unbound = await api<RoomRecord>(roomPath + "/task/reset", {});
      assert.equal(unbound.status, "idle");
      assert.equal(unbound.taskState.worktreePath, undefined);
      assert.equal(unbound.taskState.taskBranch, undefined);
      assert.equal(unbound.taskState.finalCommitSha, undefined);
      while (!received.some(({ type }) => type === "diff.updated")) await delay(20, undefined, { signal: timeout });
      assert.deepEqual(received.find(({ type }) => type === "diff.updated")?.payload, { files: [], stat: "", patch: "" });
    } finally {
      ws.close();
    }

    console.log("V5 diff decouple: working-tree and branch diffs, ref rejection, task diff, real merge, dirty reset rejection, missing worktree Q&A and reset, empty WebSocket diff, and fresh task branch passed.");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixture) await peer(process.argv[3]!);
else await verify();
