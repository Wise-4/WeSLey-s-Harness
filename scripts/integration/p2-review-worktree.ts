import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const fixture = "--p2-review-agent";
const base = "export const answer = 1;\n";
const first = "export const answer = 2;\n";
const revised = "export const answer = 3;\n";

async function peer(role: string) {
  const sessionId = randomUUID();
  let cwd: string;
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      cwd = params.cwd;
      return { sessionId, modes: { currentModeId: role === "writer" ? "edit" : "readonly",
        availableModes: [{ id: "edit", name: "Edit" }, { id: "readonly", name: "Read only" }] } };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const target = join(cwd, "answer.ts");
      const actual = await readFile(target, "utf8");
      const reviewing = params.prompt.some((block) => block.type === "text" && block.text.endsWith("REVIEW_REWRITE"));
      if (role === "writer") {
        assert.equal(actual, reviewing ? first : base);
        await writeFile(target, reviewing ? revised : first);
      } else assert(actual === first || actual === revised);
      await client.notify(methods.client.session.update, { sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: role === "writer" ? "Applied the specified change" : "AUDIT_PASS" } } });
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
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
    const deadline = Date.now() + 15_000;
    for (;;) {
      const room = await api<RoomRecord & { hasActiveJob: boolean }>(path);
      if (room.status === "idle" && !room.hasActiveJob && room.taskState.finalCommitSha && room.taskState.finalCommitSha !== except) return room.taskState;
      assert(Date.now() < deadline && !["paused", "awaiting_approval", "needs_check"].includes(room.status), JSON.stringify(room.taskState));
      await delay(25);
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
    for (const role of ["writer", "audit"]) await api("/api/roles", { handle: role, displayName: role,
      rolePrompt: "Inline review lifecycle fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixture, role] }, 201);
    const path = `/api/rooms/${room.id}`;
    await api(path + "/messages", { text: "@writer 修复初始值", auditHandle: "audit" }, 202);
    const delivered = await complete(path);
    const { finalCommitSha: reviewed, taskBranch, worktreePath } = delivered;
    assert(reviewed && taskBranch && worktreePath);
    const fix = { text: "@writer 修复以下行级批注\nanswer.ts:1\nREVIEW_REWRITE", auditHandle: "audit", reviewTaskHead: reviewed };
    for (const anchor of [reviewed, original]) {
      const rejected = await api<{ error: string }>(path + "/messages", { ...fix, text: "@writer 看看这条批注", reviewTaskHead: anchor }, 400);
      assert.match(rejected.error, /需要直接开工/u);
      assert.doesNotMatch(rejected.error, /已变更|已清理/u);
    }
    assert.match((await api<{ error: string }>(path + "/messages", { ...fix, reviewTaskHead: original }, 409)).error, /任务提交已变更/u);
    const ref = "refs/heads/" + taskBranch;
    const extra = await git(worktreePath, "commit-tree", "--no-gpg-sign", reviewed + "^{tree}", "-p", reviewed, "-m", "Externally moved ref");
    await git(worktreePath, "update-ref", ref, extra, reviewed);
    await api(path + "/messages", fix, 409);
    await git(worktreePath, "update-ref", ref, reviewed, extra);
    await api(path + "/messages", fix, 202);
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

if (process.argv[2] === fixture) await peer(process.argv[3]!);
else await verify();
