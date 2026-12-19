import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { HttpError } from "../../packages/server/src/errors.js";
import { RoomCommandQueue } from "../../packages/server/src/runtime/room-queue.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { receivesLeadInstructions } from "../../packages/server/src/runtime/turn-session.js";
import type { Job } from "../../packages/server/src/runtime/turn-types.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const queue = new RoomCommandQueue();
const events: string[] = [];
const gate = deferred();
const firstStarted = deferred();
const first = queue.run("same-room", async () => {
  events.push("first:start");
  firstStarted.resolve();
  await gate.promise;
  events.push("first:end");
  return 1;
});
const second = queue.run("same-room", async () => {
  events.push("second");
  return 2;
});
await firstStarted.promise;
await Promise.resolve();
assert.deepEqual(events, ["first:start"], "same-room commands must wait for the previous command");
assert.equal(queue.size, 1);
gate.resolve();
assert.deepEqual(await Promise.all([first, second]), [1, 2]);
assert.deepEqual(events, ["first:start", "first:end", "second"]);

const held = deferred();
const heldStarted = deferred();
const heldRoom = queue.run("room-a", async () => {
  heldStarted.resolve();
  await held.promise;
  return "a";
});
await heldStarted.promise;
const otherRoom = queue.run("room-b", async () => "b");
assert.equal(await otherRoom, "b", "different rooms must run independently");
assert.equal(queue.size, 1);
held.resolve();
assert.equal(await heldRoom, "a");

const failGate = deferred();
const failStarted = deferred();
const failed = queue.run("failing-room", async () => {
  failStarted.resolve();
  await failGate.promise;
  throw new Error("expected failure");
});
const afterFailure = queue.run("failing-room", async () => "recovered");
await failStarted.promise;
failGate.resolve();
await assert.rejects(failed, /expected failure/);
assert.equal(await afterFailure, "recovered", "a failed command must not poison later commands");

const groupGate = deferred();
const group1Started = deferred();
const groupEvents: string[] = [];
const group1 = queue.runMany(["group-a", "group-b"], async () => {
  groupEvents.push("group1:start");
  group1Started.resolve();
  await groupGate.promise;
  groupEvents.push("group1:end");
  return "one";
});
const group2 = queue.runMany(["group-b", "group-c"], async () => {
  groupEvents.push("group2:start");
  groupEvents.push("group2:end");
  return "two";
});
await group1Started.promise;
await Promise.resolve();
assert.deepEqual(groupEvents, ["group1:start"], "overlapping groups must wait for earlier shared rooms");
assert.equal(await queue.run("group-free", async () => "free"), "free", "runMany must not block unrelated rooms");
assert.equal(queue.size, 3, "runMany must share one tail across reserved rooms");
groupGate.resolve();
assert.deepEqual(await Promise.all([group1, group2]), ["one", "two"]);
assert.deepEqual(groupEvents, ["group1:start", "group1:end", "group2:start", "group2:end"]);

const groupFailGate = deferred();
const groupFailStarted = deferred();
let afterGroupStarted = false;
const failedGroup = queue.runMany(["group-error-a", "group-error-b"], async () => {
  groupFailStarted.resolve();
  await groupFailGate.promise;
  throw new Error("group failure");
});
const afterGroup = queue.runMany(["group-error-b", "group-error-c"], async () => {
  afterGroupStarted = true;
  return "group recovered";
});
await groupFailStarted.promise;
await Promise.resolve();
assert.equal(afterGroupStarted, false, "overlapping groups must wait for the failing command");
groupFailGate.resolve();
await assert.rejects(failedGroup, /group failure/);
assert.equal(await afterGroup, "group recovered", "a failed group must not poison shared room tails");

await Promise.resolve();
assert.equal(queue.size, 0, "idle queue must release room tails");
const astra = { id: "astra", handle: "astra" };
const neon = { id: "neon", handle: "neon" };
const team = { astraRoleId: "astra", neonRoleId: "neon", subagentRoleIds: [], maxConcurrency: 2 };
assert.equal(receivesLeadInstructions(neon, undefined, "direct"), false, "unconfigured neon handle must not receive lead instructions");
assert.equal(receivesLeadInstructions(astra, undefined, "direct"), true, "unconfigured Astra retains lead instructions");
assert.equal(receivesLeadInstructions(neon, team, "direct"), true, "configured Neon retains lead instructions");
assert.equal(receivesLeadInstructions(astra, team, "direct"), true, "configured Astra retains lead instructions");
assert.equal(receivesLeadInstructions(neon, team, "subagent"), false, "subagents must not inherit lead instructions");
assert.equal(receivesLeadInstructions(astra, undefined, "astra"), true, "Astra engineering retains lead instructions");
console.log("Room command queue: same-room order, cross-room parallelism, failure isolation, overlapping groups, and idle cleanup passed.");

const run = promisify(execFile);
const httpStatus = (promise: Promise<unknown>) => promise.then(() => 200, (error: unknown) => error instanceof HttpError ? error.status : 0);
const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-room-command-queue-")));
const repo = join(root, "repo");
const dataDir = join(root, "data");
let store: Store | undefined;
let runtime: RoomRuntime | undefined;
try {
  await mkdir(repo);
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  await git("init", "--initial-branch=main", "--template=");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base");
  await mkdir(dataDir, { recursive: true });
  store = new Store(join(dataDir, "data.sqlite"));
  runtime = new RoomRuntime(store, dataDir, new McpBridge());
  await runtime.recover(); runtime.startQueuedMessages();
  const core = runtime["core"];
  const workspaceId = "room-command-queue-workspace";
  const now = Date.now();
  store.workspaces.putWorkspace({ id: workspaceId, name: "Command queue", repoRoot: repo, defaultBranch: "main", createdAt: now });
  const roomRecord = (id: string, title: string): RoomRecord => ({ id, workspaceId, projectRoot: repo, title, status: "idle", createdAt: now, updatedAt: now, archivedAt: null,
    taskState: { roomId: id, mandateEpoch: 0, inboxGroup: "idle" } });
  const room = roomRecord("room-command-queue-main", "Main task process");
  const other = roomRecord("room-command-queue-archive", "Archive race");
  store.rooms.createRoom(room); store.rooms.createRoom(other);

  // 删除进行中与解归档竞争：修复后解归档 409，删除完成且房间不会复活。
  await runtime.setRoomArchived(other.id, true);
  const reached = deferred(), release = deferred();
  const originalDeleteRoom = core.attachments.deleteRoom;
  core.attachments.deleteRoom = async (roomId) => {
    await originalDeleteRoom.call(core.attachments, roomId);
    reached.resolve();
    await release.promise;
  };
  try {
    const deleting = httpStatus(runtime.deleteRoom(other.id));
    await Promise.race([reached.promise, deleting]);
    const restore = await httpStatus(runtime.setRoomArchived(other.id, false).finally(() => release.resolve()));
    const removed = await deleting;
    assert.equal(restore, 409, "unarchive must be rejected while deletion is in flight");
    assert.equal(removed, 200, "in-flight deletion must complete after rejecting unarchive");
    assert.equal(store.rooms.getRoom(other.id), undefined, "deleted room must not be restored");
  } finally {
    release.resolve();
    core.attachments.deleteRoom = originalDeleteRoom;
  }

  // 未验证进程退出必须撤销主任务授权，旧结果不能覆盖 needs_check，recheck 后恢复。
  const pending = deferred(), active = deferred();
  let mainJob!: Job;
  const main = core.begin(room, async (job) => {
    mainJob = job;
    active.resolve();
    await pending.promise;
    if (core.active(job)) core.change(core.current(job), "idle", {});
  }, []);
  try {
    await active.promise;
    await assert.rejects(core.begin(room, async (job) => { job.unverified = true; }, [], undefined, true));
    const before = runtime.getRoom(room.id);
    assert.equal(before.status, "needs_check");
    assert(before.taskState.mandateEpoch > mainJob.epoch, "process failure must advance the main task epoch");
    assert(mainJob.controller.signal.aborted, "process failure must revoke the active main job");
    assert.equal(core.active(mainJob), false);
    pending.resolve();
    await main;
    const after = runtime.getRoom(room.id);
    assert.equal(after.status, "needs_check", "stale main job must not overwrite the process check");
    assert.equal(after.taskState.mandateEpoch, before.taskState.mandateEpoch);
    assert(after.taskState.processCheck, "process check must remain pending until recheck");
    const recovered = await runtime.recheckProcesses(room.id);
    assert.equal(recovered.status, "idle", "recheck must clear the verified process check");
    assert.equal(recovered.taskState.processCheck, undefined);
  } finally {
    pending.resolve();
    await main;
  }
  console.log("Room command queue: archive/delete race and unverified process cleanup passed.");
} finally {
  try { await runtime?.close(); } finally {
    store?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
