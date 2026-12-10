import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { ManagedWorktree, TaskCheckpoint, TerminalState, WorktreePruneResult, WsEnvelope } from "../../packages/shared/src/index.js";
import { createTaskWorktree } from "../../packages/server/src/git/git-guard.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { configureTestRoom, installShortTaskTeam } from "./short-task-peer.js";
import type { RoomRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout;
const fixture = "--v7-workbench-agent";

async function peer(gate: string) {
  const sessionId = randomUUID();
  let cwd = "";
  let mode = "edit";
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      cwd = params.cwd;
      return { sessionId, modes: { currentModeId: mode, availableModes: [
        { id: "edit", name: "Edit" }, { id: "readonly", name: "Read only" },
      ] } };
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const sample = join(cwd, "sample.txt");
      assert.equal(mode, "edit");
      const cancelled = params.prompt.some((block) => block.type === "text" && block.text.includes("cancelled-checkpoint"));
      if (cancelled) {
        await writeFile(sample, "cancelled staged\n");
        await git(cwd, "add", "--", "sample.txt");
        await writeFile(sample, "cancelled unstaged\n");
        // Keep the edit turn open while the real Stop path seals the worktree.
        await new Promise(() => setInterval(() => undefined, 1000));
      }
      const second = params.prompt.some((block) => block.type === "text" && block.text.includes("second-revision"));
      await writeFile(sample, second ? "staged two\n" : "staged one\n");
      await git(cwd, "add", "--", "sample.txt");
      await writeFile(sample, second ? "unstaged two\n" : "unstaged one\n");
      if (second) {
        await rm(join(cwd, "only-in-first.txt"));
        await writeFile(gate + ".ready", "");
        const deadline = Date.now() + 12_000;
        while (!(await access(gate).then(() => true, () => false))) {
          assert(Date.now() < deadline, "Operator never released the second writer turn");
          await delay(20);
        }
      } else await writeFile(join(cwd, "only-in-first.txt"), "untracked one\n");
      const text = second ? "Completed the second revision" : "Completed the first revision";
      await client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

function shellArg(value: string): string {
  return process.platform === "win32" ? '"' + value + '"' : "'" + value.replaceAll("'", "'\\''") + "'";
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 25_000;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    assert(Date.now() < deadline, JSON.stringify(value).slice(0, 1000));
    await delay(30);
  }
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-v7-tools-")));
  const repo = join(root, "repo");
  const data = join(root, "data");
  const operatorGate = join(root, "release-writer");
  const fixturePath = join(root, "terminal fixture.mjs");
  const pidPath = join(root, "descendant.pid");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let socket: WebSocket | undefined;
  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await git(repo, "config", "user.name", "Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "sample.txt"), "initial\n");
    await git(repo, "add", "--all");
    await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
    await writeFile(fixturePath, [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'const [mode, marker] = process.argv.slice(2);',
      'if (mode === "echo") { console.log("stdout-token"); console.error("stderr-token"); process.exitCode = 7; }',
      'if (mode === "flood") process.stdout.write("a".repeat(288 * 1024) + "end-of-stdout");',
      'if (mode === "wait") {',
      '  const child = spawn(process.execPath, [process.argv[1], "descendant"], { stdio: "ignore" });',
      '  writeFileSync(marker, String(child.pid));',
      '  console.log("descendant running");',
      '}',
      'if (mode === "wait" || mode === "descendant") setInterval(() => {}, 1000);',
    ].join("\n"));
    const terminalCommand = (...args: string[]) => [process.execPath, fixturePath, ...args].map(shellArg).join(" ");

    daemon = await startDaemon(data, 0);
    async function api<T>(path: string, body?: unknown, status = 200): Promise<T> {
      const response = await fetch(daemon!.url + "/api" + path, {
        signal: AbortSignal.timeout(15_000),
        ...(body !== undefined && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      const text = await response.text();
      assert.equal(response.status, status, path + ": " + text);
      return JSON.parse(text) as T;
    }
    const workspace = await api<{ id: string }>("/workspaces", { name: "Workbench", repoRoot: repo }, 201);
    const room = await api<RoomRecord>(`/workspaces/${workspace.id}/rooms`, { title: "Workbench test" }, 201);
    const roomPath = `/rooms/${room.id}`;
    const terminal = roomPath + "/terminal";
    assert.equal(await api<TerminalState | null>(terminal + "/state"), null);
    const frames: WsEnvelope[] = [];
    socket = new WebSocket(daemon.url.replace(/^http/u, "ws") + "/ws?roomId=" + room.id);
    socket.addEventListener("message", ({ data }: MessageEvent<string>) => frames.push(JSON.parse(data) as WsEnvelope));
    await new Promise<void>((resolve, reject) => {
      socket!.addEventListener("open", () => resolve(), { once: true });
      socket!.addEventListener("error", reject, { once: true });
    });
    for (const command of ["echo bad > .git/config", "rm -f .git/HEAD"]) {
      await api(terminal + "/run", { command }, 403);
    }
    const opened = await api<TerminalState>(terminal + "/run", { command: terminalCommand("echo") }, 202);
    assert.equal(opened.source, "repo");
    assert.equal(opened.cwd, repo);
    const state = () => api<TerminalState>(terminal + "/state");
    const exited = await until(state, (value) => value.status === "exited");
    assert.equal(exited.exitCode, 7);
    assert(exited.chunks.some((chunk) => chunk.stream === "stdout" && chunk.text.includes("stdout-token")));
    assert(exited.chunks.some((chunk) => chunk.stream === "stderr" && chunk.text.includes("stderr-token")));
    assert(frames.some((frame) => frame.type === "terminal.updated" && (frame.payload as TerminalState).status === "running"));

    const writer = await api<{ id: string }>("/roles", { handle: "writer", displayName: "writer", rolePrompt: "V7 workbench fixture",
      acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixture, operatorGate] }, 201);
    const team = await installShortTaskTeam(daemon.url, writer.id);
    await configureTestRoom(daemon.url, room.id, team);
    const delivery = () => until(() => api<RoomRecord & { hasActiveJob: boolean }>(roomPath),
      (value) => value.status === "idle" && !value.hasActiveJob && !!value.taskState.finalCommitSha);
    await api(roomPath + "/messages", { text: "Modify sample.txt first-revision" }, 202);
    const firstDelivery = await delivery();
    const checkpoints = () => api<TaskCheckpoint[]>(roomPath + "/checkpoints");
    const [first] = await until(checkpoints, (value) => value.length === 1);
    assert(first && first.id === first.eventId && first.summary.includes("first"));
    await api(roomPath + "/messages", { text: "Modify sample.txt second-revision", reviewTaskHead: firstDelivery.taskState.finalCommitSha }, 202);
    await until(() => access(operatorGate + ".ready").then(() => true, () => false), Boolean);
    await api(roomPath + `/checkpoints/${first.id}/restore`, {}, 409);
    await api(terminal + "/run", { command: terminalCommand("echo") }, 409);
    await writeFile(operatorGate, "");
    const delivered = await delivery();
    const cwd = delivered.taskState.worktreePath!;
    const deliveredHead = delivered.taskState.finalCommitSha!;
    assert.equal((await checkpoints()).length, 2);

    const flood = await api<TerminalState>(terminal + "/run", { command: terminalCommand("flood") }, 202);
    assert.equal(flood.source, "task");
    assert.equal(flood.cwd, cwd);
    const bounded = await until(state, (value) => value.id === flood.id && value.status === "exited");
    assert(bounded.truncated && (bounded.chunkOffset ?? 0) > 0);
    assert(bounded.chunks.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0) <= 200 * 1024);
    assert(bounded.chunks.filter(({ stream }) => stream === "stdout").map(({ text }) => text).join("").endsWith("end-of-stdout"));

    const long = await api<TerminalState>(terminal + "/run", { command: terminalCommand("wait", pidPath) }, 202);
    assert.equal(long.source, "task");
    const childPid = await until(async () => Number(await readFile(pidPath, "utf8").catch(() => "")), (pid) => pid > 0);
    assert.equal(process.kill(childPid, 0), true);
    await api(roomPath + `/checkpoints/${first.id}/restore`, {}, 409);
    const stopped = await api<TerminalState>(terminal + "/stop", {});
    assert.equal(stopped.status, "stopped");
    await until(async () => {
      try { process.kill(childPid, 0); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    }, (alive) => !alive);

    await git(repo, "gc", "--prune=now");
    await git(cwd, "cat-file", "-e", first.snapshot.worktreeTree);
    await git(cwd, "cat-file", "-e", first.snapshot.indexTree);
    const priorDiffs = frames.filter(({ type }) => type === "diff.updated").length;
    const restored = await api<RoomRecord>(roomPath + `/checkpoints/${first.id}/restore`, {});
    assert.equal(restored.status, "paused");
    assert.equal(restored.taskState.finalCommitSha, undefined);
    assert.equal((await git(cwd, "rev-parse", "HEAD")).trim(), deliveredHead);
    assert.equal(await git(cwd, "show", ":sample.txt"), "staged one\n");
    assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "unstaged one\n");
    assert.equal(await readFile(join(cwd, "only-in-first.txt"), "utf8"), "untracked one\n");
    await until(async () => frames.filter(({ type }) => type === "diff.updated").length, (count) => count > priorDiffs);

    const trees = await Promise.all(["idle", "dirty", "unmerged"].map(async (category) => {
      const id = `fixture-${category}-1`;
      return { id, ...await createTaskWorktree(repo, join(data, "worktrees", id), "feat/myharness-" + id) };
    }));
    await writeFile(join(trees[1]!.worktreePath, "draft.txt"), "keep this draft\n");
    await writeFile(join(trees[2]!.worktreePath, "unique.txt"), "keep this commit\n");
    await git(trees[2]!.worktreePath, "add", "--all");
    await git(trees[2]!.worktreePath, "-c", "commit.gpgsign=false", "commit", "-m", "Unmerged");
    const worktrees = `/workspaces/${workspace.id}/worktrees`;
    const listed = await api<ManagedWorktree[]>(worktrees);
    for (const [index, category] of ["idle", "dirty", "unmerged"].entries()) {
      assert.equal(listed.find(({ id }) => id === trees[index]!.id)?.category, category);
    }
    const pruned = await api<WorktreePruneResult>(worktrees + "/prune", {});
    assert.deepEqual(pruned.removed, [trees[0]!.id]);
    assert(pruned.skipped.some(({ id }) => id === trees[1]!.id));
    assert(pruned.skipped.some(({ id }) => id === trees[2]!.id));
    await git(repo, "show-ref", "--verify", "refs/heads/" + trees[0]!.branch);
    await assert.rejects(access(trees[0]!.worktreePath), { code: "ENOENT" });
    assert.equal(await readFile(join(trees[1]!.worktreePath, "draft.txt"), "utf8"), "keep this draft\n");
    assert.equal(await readFile(join(trees[2]!.worktreePath, "unique.txt"), "utf8"), "keep this commit\n");
    const cancelled = await api<RoomRecord>(`/workspaces/${workspace.id}/rooms`, { title: "Cancelled writer checkpoint" }, 201);
    const cancelledPath = `/rooms/${cancelled.id}`;
    await configureTestRoom(daemon.url, cancelled.id, team);
    await api(cancelledPath + "/messages", { text: "Modify sample.txt cancelled-checkpoint" }, 202);
    const running = await until(() => api<RoomRecord & { liveTurns: unknown[] }>(cancelledPath), (value) =>
      value.status === "coding" && !!value.taskState.worktreePath && value.liveTurns.length === 1);
    const cancelledCwd = running.taskState.worktreePath!;
    await until(() => readFile(join(cancelledCwd, "sample.txt"), "utf8"), (text) => text === "cancelled unstaged\n");
    const paused = await api<RoomRecord>(cancelledPath + "/stop", {});
    assert.equal(paused.status, "paused");
    const stoppedCheckpoints = await api<TaskCheckpoint[]>(cancelledPath + "/checkpoints");
    assert.equal(stoppedCheckpoints.length, 1);
    assert.equal(stoppedCheckpoints[0]!.snapshot.indexTree, paused.taskState.stoppedSnapshot?.indexTree);
    assert.equal(stoppedCheckpoints[0]!.snapshot.worktreeTree, paused.taskState.stoppedSnapshot?.worktreeTree);
    assert.equal(await git(cancelledCwd, "show", ":sample.txt"), "cancelled staged\n");

    const checkpointRefs = (id: string) => git(repo, "for-each-ref", "--format=%(refname)", "refs/myharness/checkpoints/" + id);
    const kept = await checkpointRefs(room.id);
    assert(kept.trim());
    const legacyRef = "refs/myharness/checkpoints/" + randomUUID() + "/worktree";
    await git(repo, "update-ref", legacyRef, stoppedCheckpoints[0]!.snapshot.worktreeTree);
    const deleteCancelled = () => fetch(daemon!.url + "/api" + cancelledPath, { method: "DELETE" });
    assert.equal((await deleteCancelled()).status, 409);
    assert.equal((await checkpointRefs(cancelled.id)).trim().split("\n").length, 2);
    await git(cancelledCwd, "restore", "--source=HEAD", "--staged", "--worktree", "--", "sample.txt");
    assert.equal((await deleteCancelled()).status, 200);
    assert.equal(await checkpointRefs(cancelled.id), "");
    assert.equal(await checkpointRefs(room.id), kept);
    assert.equal((await git(repo, "rev-parse", legacyRef)).trim(), stoppedCheckpoints[0]!.snapshot.worktreeTree);
    assert.equal((await git(repo, "branch", "--list", paused.taskState.taskBranch!)).trim(), "");

    console.log("V7 workbench: scoped shell output and exit, 200 KiB ring, process-tree Stop, exact checkpoint/index restore after GC, cancelled-writer checkpoint, and safe batch prune passed.");
  } finally {
    socket?.close();
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixture) await peer(process.argv[3]!);
else await verify();
