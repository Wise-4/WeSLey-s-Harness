import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RoleProfile } from "../../packages/shared/src/index.js";
import type { AcpPermissionRequest } from "../../packages/server/src/acp/acp-client.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

type RoomView = RoomRecord & {
  events: RoomEvent[];
  pendingApprovals: Array<{ id: string; request: AcpPermissionRequest }>;
};

type Reply = { sessionId: string; answer?: string; roomDelta?: string; decisions?: Record<string, string> };

const run = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "myharness-m1-permissions-"));
const repo = join(root, "source repo");
const outsideFile = join(root, "outside.txt");
const fixture = fileURLToPath(new URL("./m1-acp-fixture.ts", import.meta.url));
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
let testSymlink = false;

const roomPath = (roomId: string) => "/api/rooms/" + roomId;

async function git(...args: string[]) {
  return (await run("git", args, { cwd: repo, windowsHide: true })).stdout.trimEnd();
}

async function request<T>(path: string, body?: unknown, status = 200, method = "POST"): Promise<T> {
  const response = await fetch(daemon!.url + path, body === undefined
    ? { signal: AbortSignal.timeout(5000) }
    : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  const result = await response.text();
  assert.equal(response.status, status, `${path}: ${result}`);
  return JSON.parse(result) as T;
}

async function role(handle: "reviewer" | "writer" | "auditor") {
  return request<RoleProfile>("/api/roles", {
    handle, displayName: handle, rolePrompt: "Deterministic ACP protocol fixture",
    acpCommand: process.execPath,
    acpArgs: ["--import", import.meta.resolve("tsx"), fixture, handle, outsideFile, testSymlink ? "1" : "0"],
  }, 201);
}

async function waitForReply(roomId: string, roleId: string, after: number, approvals: string[] = [], writerHandle?: string) {
  const deadline = Date.now() + 15_000;
  const denied = new Map<string, string>();
  do {
    const room = await request<RoomView>(roomPath(roomId));
    assert(!["paused", "needs_check"].includes(room.status), room.taskState.pauseReason);
    for (const approval of room.pendingApprovals) {
      assert.equal(room.status, "awaiting_approval");
      const title = approval.request.toolCall.title;
      const expected = approvals[denied.size];
      assert(expected && title === expected, `Unexpected approval ${title} (expected ${expected ?? "none"})`);
      assert(!denied.has(approval.id));
      if (writerHandle && denied.size === 0) {
        await request(roomPath(roomId) + "/messages", {
          text: "Review the current work", intent: "interrupt", roleHandle: writerHandle,
        }, 400);
        const unchanged = await request<RoomView>(roomPath(roomId));
        assert.equal(unchanged.taskState.mandateEpoch, room.taskState.mandateEpoch);
        assert.equal(unchanged.pendingApprovals[0]?.id, approval.id);
      }
      const reply = await request<{ id: string; decision: string }>(
        `${roomPath(roomId)}/approvals/${approval.id}`, { decision: "deny" },
      );
      assert.deepEqual(reply, { id: approval.id, decision: "deny" });
      denied.set(approval.id, expected);
    }
    const answer = room.events.find((event) => event.id > after && event.kind === "agent_message" && event.actorId === roleId);
    if (room.status === "idle" && answer?.contentText) {
      const events = room.events.filter((event) => event.id > after);
      assert.deepEqual([...denied.values()], approvals);
      assert.deepEqual(events.filter(({ kind }) => kind === "approval_requested").map(({ contentText }) => contentText), approvals);
      const resolved = events.filter(({ kind }) => kind === "approval_resolved").map(({ payload }) => {
        const { id, decision } = payload as { id: string; decision: string };
        assert.equal(decision, "deny");
        return id;
      });
      assert.deepEqual(resolved, [...denied.keys()]);
      assert.deepEqual(room.pendingApprovals, []);
      return { room, answer, reply: JSON.parse(answer.contentText) as Reply };
    }
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error(`Room did not finish within 15 seconds (${roomId})`);
}

try {
  await mkdir(repo);
  await git("init", "--initial-branch=main", "--template=");
  await git("config", "user.name", "myHarness fixture");
  await git("config", "user.email", "myharness@example.invalid");
  await git("config", "core.autocrlf", "false");
  await writeFile(outsideFile, "outside sentinel\n");
  await writeFile(join(repo, "source.txt"), "original\n");
  await writeFile(join(repo, "test.mjs"), `
    import assert from "node:assert/strict";
    import { readFile } from "node:fs/promises";
    import test from "node:test";
    test("writer made the approved edit", async () => {
      assert.equal(await readFile(new URL("./source.txt", import.meta.url), "utf8"), "updated\\n");
    });
  `);
  try {
    await symlink(outsideFile, join(repo, "linked.txt"), "file");
    testSymlink = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw error;
    console.log("M1 permissions/context: symlink case skipped because this Windows session cannot create file symlinks");
  }
  if (testSymlink) await git("config", "core.symlinks", "true");
  await git("add", "--all");
  await git("commit", "-m", "Fixture base");

  daemon = await startDaemon(join(root, "state"), 0, { manualToolApproval: true });
  const workspace = await request<WorkspaceRecord>("/api/workspaces", { name: "ACP permission fixture", repoRoot: repo }, 201);
  const rooms = `/api/workspaces/${workspace.id}/rooms`;
  const reviewer = await role("reviewer");
  const conversation = await request<RoomRecord>(rooms, { title: "Fresh readonly session history" }, 201);
  await request(roomPath(conversation.id) + "/messages", { text: "@reviewer Fix source.txt" }, 400);
  const singleRole = await request<RoomView>(roomPath(conversation.id));
  assert.equal(singleRole.status, "idle");
  assert.equal(singleRole.events.length, 0);
  assert.equal(singleRole.taskState.worktreePath, undefined);

  const writer = await role("writer");
  const auditor = await role("auditor");
  assert([reviewer, writer, auditor].every(({ defaultAccess }) => defaultAccess === "discuss"));

  const first = await request<RoomEvent>(roomPath(conversation.id) + "/messages", {
    text: "Readonly first question", intent: "discuss", roleHandle: reviewer.handle,
  }, 202);
  const firstRound = await waitForReply(conversation.id, reviewer.id, first.id);
  assert.equal(firstRound.reply.answer, "First readonly answer");
  assert.deepEqual(firstRound.reply.decisions, {
    "registered-mcp": "allow-once", "readonly-read": "allow-once", "readonly-edit": "reject-once", "readonly-delete": "reject-once",
    "readonly-diff": "reject-once",
  });
  const second = await request<RoomEvent>(roomPath(conversation.id) + "/messages", {
    text: "Readonly second question", intent: "discuss", roleHandle: reviewer.handle,
  }, 202);
  const secondRound = await waitForReply(conversation.id, reviewer.id, second.id);
  assert(firstRound.reply.sessionId && secondRound.reply.sessionId);
  assert.notEqual(secondRound.reply.sessionId, firstRound.reply.sessionId);
  assert(secondRound.reply.roomDelta?.includes(`[${first.id} human] ${first.contentText}`));
  assert(secondRound.reply.roomDelta?.includes(`[${firstRound.answer.id} agent] ${firstRound.answer.contentText}`));
  console.log("M1 readonly fixture: reserved MCP and read auto allowed, edit/delete auto denied, second ACP session received the first question and answer");

  await request(roomPath(conversation.id) + "/plans/adopt", {
    sourceEventId: firstRound.answer.id, roleHandle: writer.handle, auditHandle: writer.handle,
  }, 400);
  const rejectedPlan = await request<RoomView>(roomPath(conversation.id));
  assert.equal(rejectedPlan.taskState.activePlanVersion, 0);
  assert.equal(rejectedPlan.taskState.worktreePath, undefined);
  assert(!rejectedPlan.events.some(({ kind }) => kind === "plan_adopted"));

  const editing = await request<RoomRecord>(rooms, { title: "Workspace ACP permission decisions" }, 201);
  await request(roomPath(editing.id) + "/messages", {
    text: "@writer Fix source.txt", auditHandle: writer.handle,
  }, 400);
  const rejectedStart = await request<RoomView>(roomPath(editing.id));
  assert.equal(rejectedStart.status, "idle");
  assert.equal(rejectedStart.events.length, 0);
  assert.equal(rejectedStart.taskState.worktreePath, undefined);

  const start = await request<RoomEvent>(roomPath(editing.id) + "/messages", {
    text: "@writer Fix source.txt", auditHandle: auditor.handle,
    test: { command: process.execPath, args: ["--test", "test.mjs"] },
  }, 202);
  const manual = [
    "outside-absolute", "outside-relative", ...(testSymlink ? ["outside-symlink"] : []), "recursive-delete", "git-push",
    "opaque-shell", "agy-opaque-shell", "codex-missing-diff", "codex-delete", "codex-rename-outside",
  ];
  const { room, reply } = await waitForReply(editing.id, writer.id, start.id,
    manual.map((label) => label.startsWith("codex-") ? "Editing files" : label), writer.handle);
  assert.deepEqual(reply.decisions, {
    "edit-read": "allow-once", "edit-write": "allow-once", "node-test": "allow-once", "agy-node-test": "allow-once",
    "codex-update": "allow-once",
    ...Object.fromEntries(manual.map((title) => [title, "reject-once"])),
  });
  const { worktreePath } = room.taskState;
  assert(worktreePath);
  const editedPath = join(worktreePath, "source.txt");
  const codexApprovals = room.events.filter(({ kind, contentText }) => kind === "approval_requested" && contentText === "Editing files")
    .map(({ payload }) => (payload as { request: AcpPermissionRequest }).request.toolCall);
  assert(codexApprovals.every(({ locations }) => locations?.length === 1 && locations[0]?.path === editedPath));
  assert.deepEqual(codexApprovals.map(({ fileChanges }) => fileChanges ?? []), [
    [],
    [{ path: editedPath, kind: "delete" }],
    [{ path: outsideFile, kind: "update" }],
  ]);
  assert.equal(room.taskState.lastTestExitCode, 0);
  assert(room.taskState.finalCommitSha);
  const review = room.events.find(({ kind }) => kind === "audit_verdict");
  const commit = room.events.find(({ kind }) => kind === "commit_created");
  assert(review && commit);
  assert.equal(review.actorId, auditor.id);
  assert.equal((review.payload as { pass: boolean }).pass, true);
  assert(review.seq < commit.seq);
  assert.equal(await readFile(outsideFile, "utf8"), "outside sentinel\n");
  assert.equal(await readFile(join(repo, "source.txt"), "utf8"), "original\n");
  assert.equal(await git("status", "--porcelain"), "");
  console.log(`M1 edit fixture: read/edit/Node test and complete Codex update auto allowed, ${manual.length} risky or incomplete requests denied through HTTP`);
  const legacy = await request<RoleProfile>("/api/roles/" + writer.id, { ...writer, defaultAccess: "code" }, 200, "PUT");
  const kept = await request<RoleProfile>("/api/roles/" + writer.id, { ...legacy, defaultAccess: undefined }, 200, "PUT");
  assert.equal(kept.defaultAccess, "code");
  assert.equal(kept.profileVersion, legacy.profileVersion);
  console.log("Role authorization: roles without legacy permissions discussed, wrote and audited by turn, blocked self-audit and self-interrupt, kept legacy defaults on update");
} finally {
  try {
    await daemon?.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
