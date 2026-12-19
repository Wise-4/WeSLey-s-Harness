import assert from "node:assert/strict";
import { RoomCommandQueue } from "../../packages/server/src/runtime/room-queue.js";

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
console.log("Room command queue: same-room order, cross-room parallelism, failure isolation, overlapping groups, and idle cleanup passed.");
