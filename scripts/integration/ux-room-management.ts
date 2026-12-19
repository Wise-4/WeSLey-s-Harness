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
import type { LiveTurn, RoleProfile, ScopedMemoryHit } from "../../packages/shared/src/index.js";
import { createTaskWorktree } from "../../packages/server/src/git/git-guard.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomEvent, type RoomRecord, type RoomRoleSessionRecord, type WorkspaceRecord } from "../../packages/server/src/storage/store.js";

const fixtureFlag = "--room-management-acp";

async function fixture(): Promise<void> {
  const sessionId = randomUUID();
  let acknowledge!: () => void;
  const cancelled = new Promise<void>((resolve) => { acknowledge = resolve; });
  const connection = agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } } }))
    .onRequest(methods.agent.session.new, () => ({
      sessionId, modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }] },
    }))
    .onRequest(methods.agent.session.prompt, async ({ client }) => {
      await client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "management fixture is active" } },
      });
      await cancelled;
      return { stopReason: "cancelled" };
    })
    .onNotification(methods.agent.session.cancel, () => acknowledge())
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await connection.closed;
}

type RoomView = RoomRecord & { events: RoomEvent[]; sessions: RoomRoleSessionRecord[]; liveTurns: LiveTurn[] };

async function verify(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "myharness-v1-management-"));
  const repo = join(root, "source repository");
  const data = join(root, "data");
  const run = promisify(execFile);
  const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await git(repo, "config", "user.name", "myHarness fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await git(repo, "config", "core.autocrlf", "false");
    const commit = (cwd: string, message: string, amendTracked = false) => git(cwd,
      "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}`, "commit", amendTracked ? "-am" : "-m", message);
    await writeFile(join(repo, "source.txt"), "main contents\n");
    await git(repo, "add", "--all");
    await commit(repo, "Baseline");

    daemon = await startDaemon(data, 0);
    const base = daemon.url + "/api";
    async function request<T>(path: string, method = "GET", status = 200, body?: unknown): Promise<T> {
      const response = await fetch(base + path, {
        method,
        signal: AbortSignal.timeout(10_000),
        ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      const text = await response.text();
      assert.equal(response.status, status, `${method} ${path}: ${text}`);
      return JSON.parse(text) as T;
    }

    const workspace = await request<WorkspaceRecord>("/workspaces", "POST", 201, { name: "Management fixture", repoRoot: repo });
    const workspacePath = `/workspaces/${workspace.id}`;
    const newRoom = (title: string) => request<RoomRecord>(workspacePath + "/rooms", "POST", 201, { title });
    const roomPath = (id: string) => "/rooms/" + id;
    const getRoom = (id: string) => request<RoomView>(roomPath(id) + "?diff=0");
    const roleInput = { handle: "审计员", displayName: "Fixture role", acpCommand: process.execPath, acpArgs: [], rolePrompt: "Review" };
    const role = await request<RoleProfile>("/roles", "POST", 201, { ...roleInput, avatar: "🧪" });
    const rolePath = "/roles/" + role.id;
    assert.equal(role.handle, "审计员");
    assert.equal(role.avatar, "🧪");
    assert.equal((await request<RoleProfile>(rolePath, "PUT", 200, roleInput)).avatar, role.avatar);
    assert.equal((await request<RoleProfile>(rolePath, "PUT", 200, { ...roleInput, avatar: null })).avatar, undefined);

    const clean = await newRoom("Clean room");
    const dirty = await newRoom("Before rename");
    const renamed = await request<RoomRecord>(roomPath(dirty.id), "PATCH", 200, { title: "After rename" });
    assert.equal(renamed.id, dirty.id);
    assert.equal((await getRoom(dirty.id)).title, "After rename");
    const makeWorktree = (room: RoomRecord) => {
      const name = room.id + "-1";
      return createTaskWorktree(repo, join(data, "worktrees", name), "feat/myharness-" + name);
    };
    const cleanTask = await makeWorktree(clean);
    const dirtyTask = await makeWorktree(dirty);
    const mergedBranch = `feat/myharness-${clean.id}-2`;
    const similarBranch = mergedBranch + "-manual";
    await git(repo, "branch", mergedBranch);
    await git(repo, "branch", similarBranch);
    await writeFile(join(cleanTask.worktreePath, "source.txt"), "audited delivery\n");
    await commit(cleanTask.worktreePath, "Delivery", true);
    const delivered = await git(cleanTask.worktreePath, "rev-parse", "HEAD");
    await writeFile(join(dirtyTask.worktreePath, "source.txt"), "uncommitted user changes\n");

    // Populate persisted history without contacting a model. Reads and deletions still go through HTTP.
    const store = new Store(join(data, "data.sqlite"));
    let source: RoomEvent;
    try {
      source = store.roomEvents.appendEvent(clean, { kind: "agent_message", actorType: "agent", actorId: role.id, contentText: "空表结论" });
      store.sessions.putRoomRoleSession({ roomId: clean.id, roleId: role.id, profileVersion: 1, lastSeenEventId: source.id,
        sessionStatus: "idle", updatedAt: 1 });
      store.memory.indexMemory({ workspaceId: workspace.id, sourceEventId: source.id, sourceKind: "conclusion", title: "导出空表", rawText: "空表处理已验证" });
    } finally {
      store.close();
    }
    const memoryPath = "/memory?" + new URLSearchParams({ scope: "workspace", workspaceId: workspace.id, query: "空表" });
    const sourcePath = workspacePath + "/events/" + source.id;
    assert.equal((await request<{ hits: ScopedMemoryHit[] }>(memoryPath)).hits[0]?.sourceEventId, source.id);
    assert.deepEqual(await request(rolePath, "DELETE"), { id: role.id, deleted: true });
    assert(!(await request<RoleProfile[]>("/roles")).some(({ id }) => id === role.id));
    assert.equal((await request<RoomEvent>(sourcePath)).actorId, role.id);
    assert.deepEqual((await getRoom(clean.id)).sessions, []);

    await request(roomPath(dirty.id), "DELETE", 409);
    assert.equal((await getRoom(dirty.id)).title, "After rename");
    assert.equal(await readFile(join(dirtyTask.worktreePath, "source.txt"), "utf8"), "uncommitted user changes\n");
    assert.deepEqual(await request(roomPath(clean.id), "DELETE"), { id: clean.id, deleted: true });
    await request(roomPath(clean.id), "GET", 404);
    await request(sourcePath, "GET", 404);
    assert.deepEqual((await request<{ hits: ScopedMemoryHit[] }>(memoryPath)).hits, []);
    await assert.rejects(readFile(join(cleanTask.worktreePath, "source.txt")), { code: "ENOENT" });
    assert.equal(await git(repo, "rev-parse", `refs/heads/${cleanTask.branch}`), delivered);
    assert.equal(await git(repo, "branch", "--list", mergedBranch), "");
    assert.equal(await git(repo, "rev-parse", similarBranch), await git(repo, "rev-parse", "HEAD"));
    assert.equal(await readFile(join(repo, "source.txt"), "utf8"), "main contents\n");

    const active = await newRoom("Live ACP room");
    const activeRole = await request<RoleProfile>("/roles", "POST", 201, {
      ...roleInput, handle: "active", acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag],
    });
    const activePath = roomPath(active.id);
    await request(activePath + "/messages", "POST", 202, { text: "@active 请检查 fixture。" });
    const deadline = Date.now() + 12_000;
    let live: RoomView;
    do {
      live = await getRoom(active.id);
      if (live.liveTurns.some(({ text }) => text === "management fixture is active")) break;
      await delay(40);
    } while (Date.now() < deadline);
    assert(live.liveTurns.some(({ roleId, text }) => roleId === activeRole.id && text === "management fixture is active"));
    await request(activePath, "DELETE", 409);
    await request("/roles/" + activeRole.id, "DELETE", 409);
    await request(activePath + "/stop", "POST", 200, {});
    assert.deepEqual(await request(activePath, "DELETE"), { id: active.id, deleted: true });

    console.log("V1 management HTTP OK: avatar save/preserve/clear, room rename, historical authors, clean deletion, dirty and live guards");
  } finally {
    try {
      await daemon?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

if (process.argv[2] === fixtureFlag) await fixture();
else await verify();
