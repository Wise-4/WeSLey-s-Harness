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
import type { DeliveryPreview, DeliveryResult, DiffSourceResult } from "../../packages/shared/src/index.js";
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
        assert.equal(mode, "readonly");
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
    await git(repo, "add", "--all");
    await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");

    await git(repo, "worktree", "add", "-b", "feature", featurePath, "HEAD");
    await writeFile(join(featurePath, "feature.txt"), "feature\n");
    await git(featurePath, "add", "--all");
    await git(featurePath, "-c", "commit.gpgsign=false", "commit", "-m", "Feature");
    await git(repo, "worktree", "remove", featurePath);

    await writeFile(join(repo, "answer.ts"), "export const answer = 1; // local\n");
    await writeFile(join(repo, "tracked.txt"), "tracked staged\n");
    await git(repo, "add", "tracked.txt");
    await writeFile(join(repo, "untracked.txt"), "untracked\n");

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
    for (const path of ["answer.ts", "tracked.txt", "untracked.txt"]) assert(working.files.includes(path), JSON.stringify(working.files));
    assert(working.patch.includes("untracked.txt") && working.stat.includes("answer.ts"));

    const branch = await api<DiffSourceResult>(roomPath + "/diffs?" + new URLSearchParams({ source: "branch", ref: "feature" }));
    assert.equal(branch.source, "branch");
    assert.equal(branch.reviewable, false);
    assert(branch.files.includes("feature.txt"), JSON.stringify(branch.files));
    assert(branch.patch.includes("feature.txt"));

    for (const ref of ["--output=/tmp/v5", "main;touch /tmp/v5", "HEAD~1", "../main", "feature^{tree}", ""]) {
      assert.equal(await status(roomPath + "/diffs?" + new URLSearchParams({ source: "branch", ref })), 400, ref);
    }
    assert.equal(await status(roomPath + "/diffs?source=evil"), 400);
    assert.equal(await status(roomPath + "/diffs?" + new URLSearchParams({ source: "working_tree", ref: "main" })), 400);
    assert.equal(await status(roomPath + "/diffs?source=task"), 404);
    assert.equal(await status(roomPath + "/task/reset", "POST"), 409);

    await git(repo, "reset", "--hard", "HEAD");
    await git(repo, "clean", "-fd");
    for (const role of ["writer", "audit"]) {
      await api("/api/roles", { handle: role, displayName: role, rolePrompt: "V5 diff fixture", acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixture, role] }, 201);
    }

    const opening = await api<RoomView>(roomPath);
    await api(roomPath + "/messages", { text: "@writer 修改 answer.ts", auditHandle: "audit" }, 202);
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
    const reset = await api<RoomRecord>(roomPath + "/task/reset", {});
    assert.equal(reset.status, "idle");
    for (const field of ["taskBranch", "worktreePath", "baseCommitSha", "finalCommitSha", "lastAuditedTreeSha", "setup"] as const) {
      assert.equal(reset.taskState[field], undefined, field);
    }
    assert.equal(reset.taskState.activePlanVersion, 0);
    assert.equal(reset.taskState.activePlanSummary, "");
    assert(reset.taskState.mandateEpoch > beforeReset.taskState.mandateEpoch);
    const afterReset = await api<RoomView>(roomPath);
    assert.deepEqual(afterReset.events.map(({ id }) => id), beforeReset.events.map(({ id }) => id));
    assert.equal(await status(roomPath + "/task/reset", "POST"), 409);

    await api(roomPath + "/messages", { text: "@writer 修改 answer.ts 第二轮", auditHandle: "audit" }, 202);
    const second = await complete(roomPath, firstCommit);
    const secondBranch = second.taskState.taskBranch;
    const secondCommit = second.taskState.finalCommitSha;
    assert(secondBranch && secondCommit);
    assert.notEqual(secondBranch, firstBranch);
    assert.notEqual(secondCommit, firstCommit);
    assert.match(secondBranch, new RegExp("^feat/myharness-" + room.id + "-\\d+$", "u"));
    assert(first.events.every(({ id }) => second.events.some((event) => event.id === id)));
    assert.equal(await git(repo, "rev-parse", "refs/heads/" + firstBranch), firstCommit);
    const secondDiff = await api<DiffSourceResult>(roomPath + "/diffs?source=task");
    assert(secondDiff.files.includes("answer.ts"));

    console.log("V5 diff decouple: working-tree diff, local branch compare, malicious ref rejection, task diff, real merge, task reset with history preserved, and a fresh task branch passed.");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixture) await peer(process.argv[3]!);
else await verify();
