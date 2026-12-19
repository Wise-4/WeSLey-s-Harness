import { configureTestRoom, installShortTaskTeam, runTaskPeer } from "./short-task-peer.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RoomRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const fixture = "--p2-review-agent";
const base = "export const answer = 1;\n";
const first = "export const answer = 2;\n";
const revised = "export const answer = 3;\n";

async function peer() {
  await runTaskPeer(async (cwd, request) => {
    const target = join(cwd, "answer.ts");
    const reviewing = request.endsWith("REVIEW_REWRITE");
    assert.equal(await readFile(target, "utf8"), reviewing ? first : base);
    await writeFile(target, reviewing ? revised : first);
    return "Applied the specified change";
  });
}

async function verify() {
  const { startDaemon } = await import("../../packages/server/src/index.js");
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-p2-review-")));
  const repo = join(root, "repo");
  const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  async function api<T>(path: string, body?: unknown, status = 200): Promise<T> {
    const response = await fetch(daemon!.url + path, { signal: AbortSignal.timeout(5000),
      ...(body !== undefined && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const output = await response.text();
    assert.equal(response.status, status, `${path}: ${output}`);
    return JSON.parse(output) as T;
  }
  async function complete(path: string, except?: string) {
    const deadline = Date.now() + 45_000;
    for (;;) {
      const room = await api<RoomRecord & { hasActiveJob: boolean }>(path + "?diff=0");
      if (room.status === "idle" && !room.hasActiveJob && room.taskState.finalCommitSha && room.taskState.finalCommitSha !== except) return room.taskState;
      assert(Date.now() < deadline && !["paused", "awaiting_approval", "needs_check"].includes(room.status), JSON.stringify(room.taskState));
      await delay(150);
    }
  }
  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await git(repo, "config", "user.name", "Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "answer.ts"), base);
    await git(repo, "add", "--all");
    await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
    const original = await git(repo, "rev-parse", "HEAD");
    daemon = await startDaemon(join(root, "state"), 0);
    const workspace = await api<{ id: string }>("/api/workspaces", { name: "P2 review", repoRoot: repo }, 201);
    const room = await api<{ id: string }>(`/api/workspaces/${workspace.id}/rooms`, { title: "Review on the existing task" }, 201);
    const writer = await api<{id:string}>("/api/roles", { handle: "writer", displayName: "Writer",
      rolePrompt: "Inline review lifecycle fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixture] }, 201);
    await configureTestRoom(daemon.url, room.id, await installShortTaskTeam(daemon.url, writer.id));
    const path = `/api/rooms/${room.id}`;
    await api(path + "/messages", { text: "修复初始值", mode: "work" }, 202);
    const delivered = await complete(path);
    const { finalCommitSha: reviewed, taskBranch, worktreePath } = delivered;
    assert(reviewed && taskBranch && worktreePath);
    const fix = { text: "修复以下行级批注\nanswer.ts:1\nREVIEW_REWRITE", reviewTaskHead: reviewed };
    await api(path + "/messages", { ...fix, text: "@writer 看看这条批注" }, 409);
    await api(path + "/messages", { ...fix, reviewTaskHead: original }, 409);
    const ref = "refs/heads/" + taskBranch;
    const extra = await git(worktreePath, "commit-tree", "--no-gpg-sign", reviewed + "^{tree}", "-p", reviewed, "-m", "Externally moved ref");
    await git(worktreePath, "update-ref", ref, extra, reviewed);
    await api(path + "/messages", { ...fix, mode: "work" }, 409);
    await git(worktreePath, "update-ref", ref, reviewed, extra);
    await api(path + "/messages", { ...fix, mode: "work" }, 202);
    const final = await complete(path, reviewed);
    assert.equal(final.taskBranch, taskBranch);
    assert.equal(final.worktreePath, worktreePath);
    assert.equal(await git(worktreePath, "rev-parse", "HEAD^"), reviewed);
    assert.equal(await readFile(join(worktreePath, "answer.ts"), "utf8"), revised);
    assert.equal(await git(repo, "rev-parse", "HEAD"), original);
    assert.equal(await readFile(join(repo, "answer.ts"), "utf8"), base);
    console.log("P2 inline review: stale review and moved task HEAD rejected; revising produced a new audited commit on the same branch and left default HEAD untouched.");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixture) await peer();
else await verify();
