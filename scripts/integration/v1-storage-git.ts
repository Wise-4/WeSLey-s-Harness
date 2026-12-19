import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { createTaskWorktree, GitConflictError, removeRoomWorktrees } from "../../packages/server/src/git/git-guard.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { allRoomEvents } from "./fixtures/room-events.js";

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
}

function verifyStorage(root: string): void {
  const dbPath = join(root, "legacy.sqlite");
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec(`
      CREATE TABLE roles (
        id TEXT PRIMARY KEY NOT NULL,
        handle TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        acp_command TEXT NOT NULL,
        acp_args_json TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        speed_tier TEXT,
        role_prompt TEXT NOT NULL,
        profile_version INTEGER NOT NULL,
        default_access TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    legacy.prepare("INSERT INTO roles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("prior-role", "previous", "Previous role", "node", '["acp.js"]', "model", null, null, "review", 2, "audit", 1);
  } finally {
    legacy.close();
  }

  const migrated = new Store(dbPath);
  try {
    const [previous] = migrated.roles.listRoles();
    assert(previous);
    assert.deepEqual(previous, {
      id: "prior-role", handle: "previous", displayName: "Previous role", acpCommand: "node", acpArgs: ["acp.js"], model: "model",
      rolePrompt: "review", profileVersion: 2, defaultAccess: "audit",
    });
    migrated.roles.putRole({ ...previous, avatar: "🧪" });
    migrated.roles.putRole({ ...previous, id: "other-role", handle: "other", avatar: "robot" });
  } finally {
    migrated.close();
  }

  const store = new Store(dbPath);
  const database = new DatabaseSync(dbPath);
  try {
    const previous = store.roles.getRole("prior-role");
    assert.equal(previous?.avatar, "🧪");
    const other = store.roles.getRole("other-role");
    assert(other);
    store.roles.putRole({ ...other, avatar: undefined });
    assert.equal(store.roles.getRole(other.id)?.avatar, undefined);
    for (const id of ["alpha", "beta"]) {
      store.workspaces.putWorkspace({ id, name: id, repoRoot: join(root, id), defaultBranch: "main", createdAt: 1 });
    }
    function create(id: string, workspaceId: string): RoomRecord {
      const room = {
        id, workspaceId, title: id, status: "idle" as const, createdAt: 1, updatedAt: 1,
        taskState: { roomId: id, mandateEpoch: 1, inboxGroup: "idle" as const },
      };
      store.rooms.createRoom(room);
      return room;
    }
    const removed = create("remove-room", "alpha");
    const retained = create("retain-room", "alpha");
    const foreign = create("other-workspace", "beta");
    const events = [removed, retained, foreign].map((room) => {
      const event = store.roomEvents.appendEvent(room, { actorType: "agent", actorId: "prior-role", kind: "agent_message", contentText: "空表结论" });
      for (const roleId of ["prior-role", "other-role"]) {
        store.sessions.putRoomRoleSession({ roomId: room.id, roleId, profileVersion: 1, lastSeenEventId: event.id, sessionStatus: "idle", updatedAt: 1 });
      }
      store.memory.indexMemory({ workspaceId: room.workspaceId, sourceEventId: event.id, title: "空表", rawText: "空表结论", sourceKind: "plan" });
      return event;
    });
    const erased = store.memory.indexMemory({ workspaceId: removed.workspaceId, roomId: removed.id, title: "待抹除", rawText: "待抹除", sourceKind: "imported" });
    const workspaceOnly = store.memory.indexMemory({ workspaceId: removed.workspaceId, title: "空表资料", rawText: "共享记录", sourceKind: "imported" });
    const ftsRows = () => database.prepare("SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?").all('"抹除"').map(({ rowid }) => rowid);
    assert.deepEqual(ftsRows(), [erased]);

    const decision = store.roomEvents.appendEvent(removed, { kind: "decision_requested", actorType: "system", actorId: "daemon",
      contentText: "请选择兼容范围" });

    store.roles.deleteRole("prior-role");
    store.roles.deleteRole("prior-role");
    assert.equal(store.roles.getRole("prior-role"), undefined);
    for (const room of [removed, retained, foreign]) {
      assert.deepEqual(store.sessions.listRoomRoleSessions(room.id).map(({ roleId }) => roleId), ["other-role"]);
      assert.equal(allRoomEvents(store, room.id)[0]?.actorId, "prior-role");
    }

    database.exec(`CREATE TRIGGER reject_room_delete BEFORE DELETE ON rooms
      WHEN old.id = 'remove-room' BEGIN SELECT RAISE(ABORT, 'test rollback'); END;`);
    assert.throws(() => store.rooms.deleteRoom(removed.id), /test rollback/u);
    assert.deepEqual(store.rooms.getRoom(removed.id), { ...removed, stateRevision: 0, archivedAt: null, projectRoot: join(root, "alpha") });
    assert.deepEqual(ftsRows(), [erased]);
    assert.deepEqual(allRoomEvents(store, removed.id).at(-1), decision);
    database.exec("DROP TRIGGER reject_room_delete");

    store.rooms.deleteRoom(removed.id);
    store.rooms.deleteRoom(removed.id);
    assert.equal(store.rooms.getRoom(removed.id), undefined);
    assert.deepEqual(store.sessions.listRoomRoleSessions(removed.id), []);
    assert.deepEqual(allRoomEvents(store, removed.id), []);
    assert.deepEqual(ftsRows(), []);
    assert.deepEqual(store.workspaces.listWorkspaces().map(({ id }) => id), ["alpha", "beta"]);
    assert.equal(store.roomEvents.getEvent("alpha", events[1]!.id)?.actorId, "prior-role");
    const alphaMemory = store.memory.searchScopedMemory({ workspaceId: "alpha" }, "空表", "workspace");
    assert.deepEqual(alphaMemory.map(({ sourceEventId }) => sourceEventId).sort(), [events[1]!.id, undefined]);
    assert.deepEqual(store.memory.searchScopedMemory({ workspaceId: "beta" }, "空表", "workspace").map(({ sourceEventId }) => sourceEventId), [events[2]!.id]);
    assert.equal(alphaMemory.find(({ roomId }) => roomId === undefined)?.id, workspaceOnly);
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database.close();
    store.close();
  }
}

async function verifyArchiveIsolation(root: string) {
  for (const fixture of ["old-schema", "unversioned-task", "unrouted-queue"]) {
    const dir = join(root, fixture);
    const path = join(dir, "data.sqlite");
    const seed = new Store(path);
    let sourceId: number;
    try {
      seed.workspaces.putWorkspace({ id: "ws", name: "Workspace", repoRoot: root, defaultBranch: "main", createdAt: 1 });
      const room: RoomRecord = { id: "old", workspaceId: "ws", title: "旧任务", status: "idle", createdAt: 1, updatedAt: 2,
        taskState: { roomId: "old", mandateEpoch: 12, inboxGroup: "idle" } };
      seed.rooms.createRoom(room);
      sourceId = seed.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "空表兼容" }).id;
      seed.memory.indexMemory({ workspaceId: "ws", roomId: "old", sourceEventId: sourceId, sourceKind: "conclusion", title: "旧结论", rawText: "空表兼容" });
      const queuedRoute = fixture === "unrouted-queue" ? undefined : { kind: "direct", roleId: "astra" };
      seed.queue.enqueueMessage(room.id, { id: "queued", text: "旧指令", roleIds: [], createdAt: 2 }, JSON.stringify({ text: "旧指令", queuedRoute }), 0);
    } finally { seed.close(); }

    const old = new DatabaseSync(path);
    try {
      if (fixture === "old-schema") old.exec("DROP TABLE room_dialogue_sessions");
      if (fixture === "unversioned-task") old.prepare("UPDATE rooms SET status = 'paused', task_state_json = json_set(task_state_json, '$.organization', json(?))")
        .run(JSON.stringify({ phase: "astra", request: "旧工程", revisionCount: 0, nodes: [] }));
    } finally { old.close(); }

    const before = await readFile(path);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(startDaemon(dir, 0).then(daemon => daemon.close()), /旧版数据仅供独立查阅/u);
      assert.deepEqual(await readFile(path), before);
      await assert.rejects(readFile(join(dir, "daemon.lock.sqlite")), { code: "ENOENT" });
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT content_text FROM events WHERE id = ?").get(sourceId)?.content_text, "空表兼容");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events").get()?.n, 1);
      assert.equal(db.prepare("SELECT source_event_id FROM memory_fts JOIN memory_items ON memory_items.id = memory_fts.rowid WHERE memory_fts MATCH '空表'")
        .get()?.source_event_id, sourceId);
      assert.equal(db.prepare("SELECT text FROM room_message_queue WHERE id = 'queued'").get()?.text, "旧指令");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { db.close(); }
  }
}

async function verifyGit(root: string): Promise<void> {
  const main = join(root, "main repository");
  const data = join(root, "data directory");
  const worktrees = join(data, "worktrees");
  await mkdir(main);
  await mkdir(data);
  await git(main, "init", "--initial-branch=main", "--template=");
  await git(main, "config", "user.name", "myHarness V1 regression");
  await git(main, "config", "user.email", "v1@example.invalid");
  await git(main, "config", "core.autocrlf", "false");
  await writeFile(join(main, ".gitignore"), "ignored.txt\n");
  await writeFile(join(main, "tracked.txt"), "base\n");
  await git(main, "add", "--all");
  await git(main, "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}`, "commit", "-m", "base");
  const head = await git(main, "rev-parse", "HEAD");
  await writeFile(join(main, "tracked.txt"), "main uncommitted\n");

  await removeRoomWorktrees(main, data, "never-had-a-worktree");
  const make = async (name: string, location = join(worktrees, name)) =>
    (await createTaskWorktree(main, location, `feat/myharness-${name}`)).worktreePath;
  const first = await make("room-1");
  const second = await make("room-2");
  const unrelated = await make("other-room-1");
  const deleteRoom = () => removeRoomWorktrees(main, data, "room");

  await writeFile(join(second, "tracked.txt"), "dirty latest\n");
  await assert.rejects(deleteRoom, GitConflictError);
  assert.equal(await readFile(join(first, "tracked.txt"), "utf8"), "base\n");
  assert.equal(await readFile(join(second, "tracked.txt"), "utf8"), "dirty latest\n");
  await writeFile(join(second, "tracked.txt"), "base\n");

  await writeFile(join(first, "ignored.txt"), "ignored sentinel\n");
  assert.equal(await git(first, "status", "--porcelain"), "");
  await assert.rejects(deleteRoom, GitConflictError);
  assert.equal(await readFile(join(first, "ignored.txt"), "utf8"), "ignored sentinel\n");
  await rm(join(first, "ignored.txt"));

  await git(first, "update-index", "--assume-unchanged", "tracked.txt");
  await writeFile(join(first, "tracked.txt"), "hidden sentinel\n");
  assert.equal(await git(first, "status", "--porcelain"), "");
  await assert.rejects(deleteRoom, GitConflictError);
  assert.equal(await readFile(join(first, "tracked.txt"), "utf8"), "hidden sentinel\n");
  await git(first, "update-index", "--no-assume-unchanged", "tracked.txt");
  await writeFile(join(first, "tracked.txt"), "base\n");

  await git(first, "switch", "-c", "feat/unrelated");
  await assert.rejects(deleteRoom, GitConflictError);
  await git(first, "switch", "feat/myharness-room-1");

  const unregistered = join(worktrees, "room-3");
  await mkdir(unregistered);
  await writeFile(join(unregistered, "sentinel.txt"), "unregistered sentinel\n");
  await assert.rejects(deleteRoom, GitConflictError);
  assert.equal(await readFile(join(unregistered, "sentinel.txt"), "utf8"), "unregistered sentinel\n");
  await rm(unregistered, { recursive: true });

  const outside = await make("room-3", join(root, "external worktree"));
  await assert.rejects(deleteRoom, GitConflictError);
  assert.equal(await readFile(join(outside, "tracked.txt"), "utf8"), "base\n");
  await git(main, "worktree", "remove", "--", outside);

  const movedRoot = join(root, "relocated worktree directory");
  await rename(worktrees, movedRoot);
  try {
    await symlink(movedRoot, worktrees, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(deleteRoom, GitConflictError);
    assert.equal(await readFile(join(movedRoot, "room-1", "tracked.txt"), "utf8"), "base\n");
  } finally {
    await rm(worktrees, { force: true });
    await rename(movedRoot, worktrees);
  }

  await writeFile(join(first, "tracked.txt"), "committed delivery\n");
  await git(first, "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}`, "commit", "-am", "delivery");
  const finalCommit = await git(first, "rev-parse", "HEAD");
  await deleteRoom();
  await deleteRoom();
  for (const removed of [first, second]) await assert.rejects(readFile(join(removed, "tracked.txt")), { code: "ENOENT" });
  assert.equal(await git(main, "rev-parse", "refs/heads/feat/myharness-room-1"), finalCommit);
  assert.equal(await git(main, "rev-parse", "refs/heads/feat/myharness-room-2"), head);
  assert.equal(await git(main, "rev-parse", "HEAD"), head);
  assert.equal(await readFile(join(main, "tracked.txt"), "utf8"), "main uncommitted\n");
  assert.equal(await readFile(join(unrelated, "tracked.txt"), "utf8"), "base\n");
}

const root = await mkdtemp(join(tmpdir(), "myharness-v1-regression-"));
try {
  verifyStorage(root);
  await verifyArchiveIsolation(root);
  console.log("V1 storage OK: legacy avatar migration, transactional dependency cleanup, FTS removal, archive and queue isolation, preserved history");
  await verifyGit(root);
  console.log("V1 Git OK: safe multi-worktree removal, preserved refs and unrelated paths, refused hidden and uncommitted data");
} finally {
  await rm(root, { recursive: true, force: true });
}
