import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExternalSessionView } from "../../packages/shared/src/index.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store } from "../../packages/server/src/storage/store.js";
import { startHttpServer } from "../../packages/server/src/transport/http-server.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";
import { checkReaderShutdown, expectOk, fixtureCalls, gitRepo, request, setStates, startExternalFixture,
  waitForFile, type FixtureMessage } from "./fixtures/external-session.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "straw-external-session-")));
const repo = join(root, "repo");
const stateFile = join(root, "fixture-state.json");
const callsFile = join(root, "fixture-calls.jsonl");
let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;
let runtime: RoomRuntime | undefined;
let store: Store | undefined;
try {
  await gitRepo(repo);
  const { reader, fixtureScript } = await startExternalFixture(root, stateFile, callsFile);
  store = new Store(join(root, "state.sqlite"));
  const mcp = new McpBridge();
  runtime = new RoomRuntime(store, root, mcp, reader);
  http = await startHttpServer(runtime, async () => assert.fail("Unexpected MCP request in external session fixture"), { port: 0 });
  const workspace = await runtime.registerWorkspace({ name: "fixture", repoRoot: repo });
  const roomA = runtime.createRoom(workspace.id, "External A");
  const roomB = runtime.createRoom(workspace.id, "External B");
  const pathA = "/rooms/" + roomA.id + "/external-session";
  const pathB = "/rooms/" + roomB.id + "/external-session";
  const roomPathA = "/rooms/" + roomA.id;
  const sessionA = randomUUID();
  const sessionB = randomUUID();
  const sessionC = randomUUID();

  const empty = await expectOk<ExternalSessionView>(http.url, pathA);
  assert.equal(empty.session, undefined);
  assert.deepEqual(empty.excerpts, []);

  const invalid = await request<{ error: string }>(http.url, pathA, "POST", { reference: "https://example.invalid/thread" });
  assert.equal(invalid.status, 400);
  const boundA = await expectOk<ExternalSessionView>(http.url, pathA, "POST", { reference: sessionA });
  assert.equal(boundA.session?.reference, "codex://threads/" + sessionA);
  assert.equal(boundA.session?.publicCount, 0);
  assert.equal((await fixtureCalls(callsFile)).length, 0, "binding must not read the external session");

  const initialMessages: FixtureMessage[] = [
    { role: "user", text: "Q1" }, { role: "assistant", text: "A1" },
  ];
  await setStates(stateFile, { [sessionA]: { messages: initialMessages } });
  const first = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(first.session?.publicCount, 2);
  assert.equal(first.session?.lastIncrement, 0);
  assert.ok(first.session?.lastSuccessAt);
  assert.deepEqual(first.excerpts.map(({ text }) => text), ["Q1", "A1"]);
  assert.ok(first.excerpts.every(({ text }) => !["PRIVATE THOUGHT", "Read", "OTHER THREAD"].includes(text)));
  const firstIds = first.excerpts.map(({ id }) => id);

  const second = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  const third = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  for (const view of [second, third]) {
    assert.equal(view.session?.publicCount, 2);
    assert.equal(view.session?.lastIncrement, 0);
    assert.deepEqual(view.excerpts.map(({ id }) => id), firstIds);
  }
  const callsAfterThree = await fixtureCalls(callsFile);
  assert.equal(callsAfterThree.filter(({ method }) => method === "_session/read").length, 3);
  assert.ok(callsAfterThree.every(({ method }) => method === "initialize" || method === "_session/read"));

  const rebound = await expectOk<ExternalSessionView>(http.url, pathA, "POST", { reference: "codex://threads/" + sessionA });
  assert.deepEqual(rebound.excerpts.map(({ id }) => id), firstIds);
  assert.equal((await fixtureCalls(callsFile)).filter(({ method }) => method === "_session/read").length, 3);

  const appended: FixtureMessage[] = [...initialMessages, { role: "user", text: "Q2" }, { role: "assistant", text: "A2" }];
  await setStates(stateFile, { [sessionA]: { messages: appended } });
  const incremental = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(incremental.session?.publicCount, 4);
  assert.equal(incremental.session?.lastIncrement, 2);
  assert.equal(incremental.session?.partial, false);
  assert.deepEqual(incremental.excerpts.slice(0, 2).map(({ id }) => id), firstIds);
  assert.deepEqual(incremental.excerpts.slice(-2).map(({ text }) => text), ["Q2", "A2"]);

  const unchangedAfterIncrement = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(unchangedAfterIncrement.session?.partial, false);
  assert.equal(unchangedAfterIncrement.session?.lastIncrement, 0);
  assert.equal(unchangedAfterIncrement.excerpts.length, 4);

  const successAt = unchangedAfterIncrement.session?.lastSuccessAt;
  await setStates(stateFile, { [sessionA]: { messages: appended, mode: "fail", error: "fixture failure" } });
  const failed = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.match(failed.session?.lastError ?? "", /已保留上次成功记录/u);
  assert.ok(!failed.session?.lastError?.includes(root));
  assert.equal(failed.session?.lastSuccessAt, successAt);
  assert.equal(failed.session?.publicCount, 4);
  assert.equal(failed.excerpts.length, 4);

  await setStates(stateFile, { [sessionA]: { messages: appended, mode: "fail", error: "module limit failure" } });
  const classifiedFailure = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(classifiedFailure.session?.lastError, "读取失败，已保留上次成功记录");
  assert.equal(classifiedFailure.session?.publicCount, 4);
  assert.deepEqual(classifiedFailure.excerpts, failed.excerpts);

  const recoveredMessages: FixtureMessage[] = [
    ...appended, { role: "user", text: "\u53bb\u5427" }, { role: "assistant", text: "A3" },
  ];
  await setStates(stateFile, { [sessionA]: { messages: recoveredMessages } });
  const recovered = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(recovered.session?.lastError, undefined);
  assert.equal(recovered.session?.lastIncrement, 2);
  assert.equal(recovered.session?.publicCount, 6);
  assert.equal(recovered.excerpts.at(-1)?.text, "A3");

  const tooMany: FixtureMessage[] = Array.from({ length: 13 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant", text: "L" + index,
  }));
  await setStates(stateFile, { [sessionA]: { messages: tooMany } });
  const limited = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(limited.session?.partial, true);
  assert.match(limited.session?.partialReason ?? "", /仅保留最近 12 条/u);
  assert.equal(limited.session?.publicCount, 13);
  assert.equal(limited.session?.lastIncrement, 0);
  assert.equal(limited.session?.historyChanged, true);
  assert.equal(limited.excerpts.length, 12);
  assert.deepEqual(limited.excerpts.map(({ text }) => text), tooMany.slice(1).map(({ text }) => text));
  assert.equal(limited.excerpts[0]?.position, 1);
  assert.equal(limited.excerpts.at(-1)?.position, 12);
  await setStates(stateFile, { [sessionA]: { messages: recoveredMessages } });
  const restoredAfterLimit = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(restoredAfterLimit.session?.lastError, undefined);
  assert.equal(restoredAfterLimit.session?.publicCount, 6);
  assert.equal(restoredAfterLimit.session?.partial, false);
  assert.equal(restoredAfterLimit.session?.historyChanged, true);
  assert.deepEqual(restoredAfterLimit.excerpts.map(({ text }) => text), recovered.excerpts.map(({ text }) => text));

  const roomView = await runtime.readRoom(roomA.id, false);
  assert.equal(roomView.events.length, 0, "external text must not become room events");
  assert.equal(roomView.hasActiveJob, false);
  assert.equal(roomView.queue?.length ?? 0, 0);

  await expectOk<ExternalSessionView>(http.url, pathB, "POST", { reference: "codex://threads/" + sessionB });
  const bInitial: FixtureMessage[] = [{ role: "user", text: "BQ1" }, { role: "assistant", text: "BA1" }];
  await setStates(stateFile, {
    [sessionA]: { messages: [...recoveredMessages, { role: "user", text: "AQ3" }, { role: "assistant", text: "AA4" }] },
    [sessionB]: { messages: bInitial },
  });
  const [concurrentA, concurrentB] = await Promise.all([
    expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {}),
    expectOk<ExternalSessionView>(http.url, pathB + "/refresh", "POST", {}),
  ]);
  assert.equal(concurrentA.session?.publicCount, 8);
  assert.equal(concurrentB.session?.publicCount, 2);
  assert.ok(concurrentA.excerpts.every(({ text }) => !text.startsWith("B")));
  assert.ok(concurrentB.excerpts.every(({ text }) => text.startsWith("B")));
  const viewB = await expectOk<ExternalSessionView>(http.url, pathB);
  assert.deepEqual(viewB.excerpts.map(({ text }) => text), ["BQ1", "BA1"]);
  await setStates(stateFile, { [sessionB]: { messages: [{ role: "assistant", text: "X".repeat(8_001) }] } });
  const partialB = await expectOk<ExternalSessionView>(http.url, pathB + "/refresh", "POST", {});
  assert.equal(partialB.session?.partial, true);
  assert.match(partialB.session?.partialReason ?? "", /单条公开文本超过读取上限/u);
  assert.equal(partialB.excerpts[0]?.truncated, true);
  assert.equal(partialB.excerpts[0]?.text.length, 4_000);

  await setStates(stateFile, {
    [sessionB]: { chunks: [
      { kind: "text", role: "assistant", messageId: "m1", text: "Hello" },
      { kind: "text", role: "assistant", messageId: "m1", text: " " },
      { kind: "text", role: "assistant", messageId: "m1", text: "world" },
      { kind: "text", role: "user", messageId: "m2", text: "  Q  " },
      { kind: "text", role: "assistant", text: "no-id-1" },
      { kind: "text", role: "assistant", text: " " },
      { kind: "text", role: "assistant", text: "no-id-2" },
      { kind: "tool", id: "chunk-tool" },
      { kind: "text", role: "assistant", text: "after-tool" },
      { kind: "thought", text: "PRIVATE CHUNK THOUGHT" },
      { kind: "text", role: "assistant", text: "after-thought" },
      { kind: "text", role: "user", text: "user-after" },
      { kind: "text", role: "assistant", text: "assistant-after" },
    ] },
  });
  const chunked = await expectOk<ExternalSessionView>(http.url, pathB + "/refresh", "POST", {});
  assert.equal(chunked.session?.publicCount, 7);
  assert.equal(chunked.session?.partial, false);
  assert.deepEqual(chunked.excerpts.map(({ text }) => text), [
    "Hello world", "  Q  ", "no-id-1 no-id-2", "after-tool", "after-thought", "user-after", "assistant-after",
  ]);
  assert.ok(chunked.excerpts.every(({ text }) => !text.includes("PRIVATE") && !text.includes("chunk-tool")));

  const sharedStarted = join(root, "wait-shared-started");
  const sharedRelease = join(root, "wait-shared-release");
  await rm(sharedStarted, { force: true });
  await rm(sharedRelease, { force: true });
  await setStates(stateFile, {
    [sessionA]: { mode: "delay", startedFile: sharedStarted, releaseFile: sharedRelease,
      messages: [...recoveredMessages, { role: "user", text: "AQ3" }, { role: "assistant", text: "AA4" },
        { role: "assistant", text: "SHARED-WAIT-END" }] },
  });
  const readsBeforeShared = (await fixtureCalls(callsFile)).filter(({ method }) => method === "_session/read").length;
  const sharedRefresh = request<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  await waitForFile(sharedStarted);
  let sharedWaitSettled = false;
  const sharedWait = request<ExternalSessionView>(http.url, pathA + "?wait=1");
  void sharedWait.then(() => { sharedWaitSettled = true; }, () => { sharedWaitSettled = true; });
  await delay(80);
  assert.equal(sharedWaitSettled, false, "wait=1 must wait for the existing in-flight read");
  const localSnapshot = await expectOk<ExternalSessionView>(http.url, pathA);
  assert.equal(localSnapshot.refreshing, true);
  assert.equal(localSnapshot.session?.publicCount, 8);
  await writeFile(sharedRelease, "release");
  const [sharedRefreshResult, sharedWaitResult] = await Promise.all([sharedRefresh, sharedWait]);
  assert.equal(sharedRefreshResult.status, 200, sharedRefreshResult.text);
  assert.equal(sharedWaitResult.status, 200, sharedWaitResult.text);
  assert.equal(sharedWaitResult.body.refreshing, false);
  assert.equal(sharedWaitResult.body.session?.publicCount, 9);
  assert.equal(sharedWaitResult.body.excerpts.at(-1)?.text, "SHARED-WAIT-END");
  assert.deepEqual(sharedWaitResult.body.excerpts.map(({ id }) => id), sharedRefreshResult.body.excerpts.map(({ id }) => id));
  const readsAfterShared = (await fixtureCalls(callsFile)).filter(({ method }) => method === "_session/read").length;
  assert.equal(readsAfterShared, readsBeforeShared + 1, "two clients must share one ACP read");
  const idleWait = await expectOk<ExternalSessionView>(http.url, pathA + "?wait=1");
  assert.equal(idleWait.refreshing, false);
  assert.equal(idleWait.session?.publicCount, 9);
  assert.equal((await fixtureCalls(callsFile)).filter(({ method }) => method === "_session/read").length, readsAfterShared,
    "wait=1 without an in-flight read must not start ACP");

  const cancelStarted = join(root, "wait-cancel-started");
  const cancelRelease = join(root, "wait-cancel-release");
  await rm(cancelStarted, { force: true });
  await rm(cancelRelease, { force: true });
  await setStates(stateFile, {
    [sessionA]: { mode: "delay", startedFile: cancelStarted, releaseFile: cancelRelease,
      messages: [{ role: "assistant", text: "LATE-WAIT-CANCEL" }] },
  });
  const readsBeforeCancel = (await fixtureCalls(callsFile)).filter(({ method }) => method === "_session/read").length;
  const cancelRefresh = request<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  await waitForFile(cancelStarted);
  let cancelWaitSettled = false;
  const cancelWait = request<ExternalSessionView>(http.url, pathA + "?wait=1");
  void cancelWait.then(() => { cancelWaitSettled = true; }, () => { cancelWaitSettled = true; });
  await delay(80);
  assert.equal(cancelWaitSettled, false, "wait=1 must stay attached to the in-flight read until cancellation");
  const canceledUnbind = await expectOk<ExternalSessionView>(http.url, pathA, "DELETE");
  assert.equal(canceledUnbind.session, undefined);
  const canceledRefreshResult = await cancelRefresh;
  assert.equal(canceledRefreshResult.status, 409, canceledRefreshResult.text);
  const canceledWaitResult = await cancelWait;
  assert.equal(canceledWaitResult.status, 200, canceledWaitResult.text);
  assert.equal(canceledWaitResult.body.session, undefined);
  assert.deepEqual(canceledWaitResult.body.excerpts, []);
  assert.equal(canceledWaitResult.body.refreshing, false);
  const readsAfterCancel = (await fixtureCalls(callsFile)).filter(({ method }) => method === "_session/read").length;
  assert.equal(readsAfterCancel, readsBeforeCancel + 1, "waiting and cancellation must not start another ACP read");
  const reboundAfterCancel = await expectOk<ExternalSessionView>(http.url, pathA, "POST", { reference: sessionC });
  assert.equal(reboundAfterCancel.session?.sessionId, sessionC);
  const waitedAfterRebind = await expectOk<ExternalSessionView>(http.url, pathA + "?wait=1");
  assert.equal(waitedAfterRebind.session?.sessionId, sessionC);
  assert.equal((await fixtureCalls(callsFile)).filter(({ method }) => method === "_session/read").length, readsAfterCancel,
    "wait=1 must never start ACP after a new binding");
  await writeFile(cancelRelease, "release");
  await expectOk<ExternalSessionView>(http.url, pathA, "POST", { reference: sessionA });

  const started = join(root, "unbind-started");
  const release = join(root, "unbind-release");
  await rm(started, { force: true });
  await rm(release, { force: true });
  await setStates(stateFile, {
    [sessionA]: { mode: "delay", startedFile: started, releaseFile: release,
      messages: [...recoveredMessages, { role: "assistant", text: "LATE-AFTER-UNBIND" }] },
  });
  const pendingUnbind = request<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  await waitForFile(started);
  const unbound = await expectOk<ExternalSessionView>(http.url, pathA, "DELETE");
  assert.equal(unbound.session, undefined);
  assert.deepEqual(unbound.excerpts, []);
  const reboundWhileReading = await expectOk<ExternalSessionView>(http.url, pathA, "POST", { reference: sessionC });
  assert.equal(reboundWhileReading.session?.sessionId, sessionC);
  assert.deepEqual(reboundWhileReading.excerpts, []);
  const lateUnbind = await pendingUnbind;
  assert.equal(lateUnbind.status, 409, lateUnbind.text);
  const afterRebind = await expectOk<ExternalSessionView>(http.url, pathA);
  assert.equal(afterRebind.session?.sessionId, sessionC);
  assert.deepEqual(afterRebind.excerpts, []);
  await writeFile(release, "release");

  await expectOk<ExternalSessionView>(http.url, pathA, "POST", { reference: sessionA });
  await setStates(stateFile, { [sessionA]: { messages: [{ role: "user", text: "Before archive" }, { role: "assistant", text: "Archive answer" }] } });
  const beforeArchive = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  await expectOk<unknown>(http.url, roomPathA + "/archive", "POST");
  const archivedView = await expectOk<ExternalSessionView>(http.url, pathA);
  assert.deepEqual(archivedView.excerpts.map(({ id }) => id), beforeArchive.excerpts.map(({ id }) => id));
  assert.equal((await request(http.url, pathA + "/refresh", "POST", {})).status, 409);
  assert.equal((await request(http.url, pathA, "DELETE")).status, 409);
  assert.equal((await request(http.url, pathA, "POST", { reference: sessionB })).status, 409);
  await expectOk<unknown>(http.url, roomPathA + "/restore", "POST");
  await setStates(stateFile, { [sessionA]: { messages: [
    { role: "user", text: "Before archive" }, { role: "assistant", text: "Archive answer" },
    { role: "assistant", text: "After restore" },
  ] } });
  const restored = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(restored.session?.lastIncrement, 1);
  assert.equal(restored.excerpts.at(-1)?.text, "After restore");

  const archiveStarted = join(root, "archive-started");
  const archiveRelease = join(root, "archive-release");
  await rm(archiveStarted, { force: true });
  await rm(archiveRelease, { force: true });
  await setStates(stateFile, {
    [sessionA]: { mode: "delay", startedFile: archiveStarted, releaseFile: archiveRelease,
      messages: [{ role: "assistant", text: "LATE-AFTER-ARCHIVE" }] },
  });
  const pendingArchive = request<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  await waitForFile(archiveStarted);
  await expectOk<unknown>(http.url, roomPathA + "/archive", "POST");
  const lateArchive = await pendingArchive;
  assert.equal(lateArchive.status, 409, lateArchive.text);
  const stillArchived = await expectOk<ExternalSessionView>(http.url, pathA);
  assert.ok(stillArchived.excerpts.every(({ text }) => text !== "LATE-AFTER-ARCHIVE"));
  await writeFile(archiveRelease, "release");
  await expectOk<unknown>(http.url, roomPathA + "/restore", "POST");

  const bulkStarted = join(root, "bulk-archive-started");
  const bulkRelease = join(root, "bulk-archive-release");
  const bulkStartedB = join(root, "bulk-archive-started-b");
  const bulkReleaseB = join(root, "bulk-archive-release-b");
  await rm(bulkStarted, { force: true });
  await rm(bulkRelease, { force: true });
  await rm(bulkStartedB, { force: true });
  await rm(bulkReleaseB, { force: true });
  await setStates(stateFile, {
    [sessionA]: { mode: "delay", startedFile: bulkStarted, releaseFile: bulkRelease,
      messages: [{ role: "assistant", text: "LATE-AFTER-BULK-ARCHIVE" }] },
    [sessionB]: { mode: "delay", startedFile: bulkStartedB, releaseFile: bulkReleaseB,
      messages: [{ role: "assistant", text: "LATE-B-AFTER-BULK-ARCHIVE" }] },
  });
  const pendingBulkArchive = request<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  const pendingBulkArchiveB = request<ExternalSessionView>(http.url, pathB + "/refresh", "POST", {});
  await Promise.all([waitForFile(bulkStarted), waitForFile(bulkStartedB)]);
  await expectOk<unknown>(http.url, "/maintenance/archive", "POST", {
    confirm: true, before: Date.now(), roomIds: [roomA.id, roomB.id],
  });
  await expectOk<unknown>(http.url, roomPathA + "/restore", "POST");
  await expectOk<unknown>(http.url, "/rooms/" + roomB.id + "/restore", "POST");
  const restoredDuringBulkRead = await expectOk<ExternalSessionView>(http.url, pathA);
  const restoredDuringBulkReadB = await expectOk<ExternalSessionView>(http.url, pathB);
  assert.equal(restoredDuringBulkRead.refreshing, false);
  assert.equal(restoredDuringBulkReadB.refreshing, false);
  await writeFile(bulkRelease, "release");
  await writeFile(bulkReleaseB, "release");
  const lateBulkArchive = await pendingBulkArchive;
  const lateBulkArchiveB = await pendingBulkArchiveB;
  assert.equal(lateBulkArchive.status, 409, lateBulkArchive.text);
  assert.equal(lateBulkArchiveB.status, 409, lateBulkArchiveB.text);
  const afterBulkArchive = await expectOk<ExternalSessionView>(http.url, pathA);
  const afterBulkArchiveB = await expectOk<ExternalSessionView>(http.url, pathB);
  assert.ok(afterBulkArchive.excerpts.every(({ text }) => text !== "LATE-AFTER-BULK-ARCHIVE"));
  assert.ok(afterBulkArchiveB.excerpts.every(({ text }) => text !== "LATE-B-AFTER-BULK-ARCHIVE"));

  const longCount = 10_005;
  const longChars = 850;
  const longPrefix = "LONG";
  const longText = (index: number) => longPrefix + index + ":" + "x".repeat(longChars);
  await setStates(stateFile, { [sessionA]: { longCount, longChars, longPrefix } });
  const longView = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(longView.session?.publicCount, longCount);
  assert.equal(longView.session?.lastIncrement, 0);
  assert.equal(longView.session?.historyChanged, true);
  assert.equal(longView.session?.partial, true);
  assert.match(longView.session?.partialReason ?? "", /仅保留最近 12 条/u);
  assert.equal(longView.excerpts.length, 12);
  assert.equal(longView.excerpts[0]?.position, longCount - 12);
  assert.equal(longView.excerpts.at(-1)?.position, longCount - 1);
  assert.equal(longView.excerpts.at(-1)?.text, longText(longCount - 1));

  const longAgain = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(longAgain.session?.publicCount, longCount);
  assert.equal(longAgain.session?.lastIncrement, 0);
  assert.equal(longAgain.session?.historyChanged, false);
  assert.equal(longAgain.session?.partial, true);
  assert.deepEqual(longAgain.excerpts.map(({ id }) => id), longView.excerpts.map(({ id }) => id));

  await setStates(stateFile, { [sessionA]: { longCount: longCount + 1, longChars, longPrefix } });
  const longAppend = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(longAppend.session?.publicCount, longCount + 1);
  assert.equal(longAppend.session?.lastIncrement, 1);
  assert.equal(longAppend.session?.historyChanged, false);
  assert.equal(longAppend.session?.partial, true);
  assert.equal(longAppend.excerpts.length, 12);
  assert.equal(longAppend.excerpts[0]?.position, longCount + 1 - 12);
  assert.equal(longAppend.excerpts[0]?.id, longAgain.excerpts[1]?.id);
  assert.equal(longAppend.excerpts.at(-1)?.position, longCount);
  assert.equal(longAppend.excerpts.at(-1)?.text, longText(longCount));

  await setStates(stateFile, {
    [sessionA]: { longCount: longCount + 1, longChars, longPrefix, longRewriteIndex: 10, longRewriteText: "REWRITTEN-EARLY" },
  });
  const longRewriteEarly = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(longRewriteEarly.session?.publicCount, longCount + 1);
  assert.equal(longRewriteEarly.session?.lastIncrement, 0);
  assert.equal(longRewriteEarly.session?.historyChanged, true);
  assert.deepEqual(longRewriteEarly.excerpts.map(({ text }) => text), longAppend.excerpts.map(({ text }) => text));
  assert.deepEqual(longRewriteEarly.excerpts.map(({ id }) => id), longAppend.excerpts.map(({ id }) => id));

  await setStates(stateFile, {
    [sessionA]: { longCount: longCount + 1, longChars, longPrefix, longRewriteIndex: longCount, longRewriteText: "REWRITTEN-TAIL" },
  });
  const longRewriteTail = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  assert.equal(longRewriteTail.session?.publicCount, longCount + 1);
  assert.equal(longRewriteTail.session?.historyChanged, true);
  assert.equal(longRewriteTail.excerpts.at(-1)?.text, "REWRITTEN-TAIL");

  const envFile = join(root, "fixture-env.json");
  const fakeBin = join(root, "fake-bin");
  const fakeCodex = join(fakeBin, process.platform === "win32" ? "codex.exe" : "codex");
  await mkdir(fakeBin, { recursive: true });
  await writeFile(fakeCodex, "", { mode: 0o700 });
  const secretKey = "STRAW_EXTERNAL_SESSION_TEST_SECRET";
  const originalPath = process.env.PATH;
  const originalExecutable = process.env.MYHARNESS_CODEX_EXECUTABLE;
  const originalCodexPath = process.env.CODEX_PATH;
  const originalSecret = process.env[secretKey];
  process.env[secretKey] = "must-not-pass";
  process.env.PATH = fakeBin + delimiter + (originalPath ?? "");
  delete process.env.MYHARNESS_CODEX_EXECUTABLE;
  delete process.env.CODEX_PATH;
  try {
    await setStates(stateFile, { [sessionA]: { envFile, messages: [{ role: "assistant", text: "ENV-PATH" }] } });
    const envFromPathView = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
    assert.equal(envFromPathView.excerpts.at(-1)?.text, "ENV-PATH");
    const envFromPath = JSON.parse(await readFile(envFile, "utf8")) as Record<string, string | undefined>;
    assert.equal(envFromPath.CODEX_PATH, fakeCodex);
    assert.ok(envFromPath.PATH?.includes(fakeBin));
    assert.equal(envFromPath[secretKey], undefined);
    assert.equal(envFromPath.MYHARNESS_CODEX_EXECUTABLE, undefined);

    const customCodex = join(root, process.platform === "win32" ? "custom-codex.exe" : "custom-codex");
    process.env.MYHARNESS_CODEX_EXECUTABLE = customCodex;
    await setStates(stateFile, { [sessionA]: { envFile, messages: [{ role: "assistant", text: "ENV-OVERRIDE" }] } });
    const envFromOverrideView = await expectOk<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
    assert.equal(envFromOverrideView.excerpts.at(-1)?.text, "ENV-OVERRIDE");
    const envFromOverride = JSON.parse(await readFile(envFile, "utf8")) as Record<string, string | undefined>;
    assert.equal(envFromOverride.CODEX_PATH, customCodex);
    assert.equal(envFromOverride[secretKey], undefined);
    assert.equal(envFromOverride.MYHARNESS_CODEX_EXECUTABLE, undefined);
  } finally {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    if (originalExecutable === undefined) delete process.env.MYHARNESS_CODEX_EXECUTABLE;
    else process.env.MYHARNESS_CODEX_EXECUTABLE = originalExecutable;
    if (originalCodexPath === undefined) delete process.env.CODEX_PATH; else process.env.CODEX_PATH = originalCodexPath;
    if (originalSecret === undefined) delete process.env[secretKey]; else process.env[secretKey] = originalSecret;
  }

  const repoTwo = join(root, "repo-two");
  await gitRepo(repoTwo);
  const workspaceTwo = await runtime.registerWorkspace({ name: "fixture-two", repoRoot: repoTwo });
  const roomC = runtime.createRoom(workspaceTwo.id, "External C");
  const roomD = runtime.createRoom(workspaceTwo.id, "External D");
  const pathC = "/rooms/" + roomC.id + "/external-session";
  const pathD = "/rooms/" + roomD.id + "/external-session";
  const sessionSoftC = randomUUID();
  const sessionSoftD = randomUUID();
  await expectOk<ExternalSessionView>(http.url, pathC, "POST", { reference: sessionSoftC });
  await expectOk<ExternalSessionView>(http.url, pathD, "POST", { reference: sessionSoftD });
  await setStates(stateFile, {
    [sessionSoftC]: { messages: [{ role: "assistant", text: "C initial" }] },
    [sessionSoftD]: { messages: [{ role: "assistant", text: "D initial" }] },
  });
  await expectOk<ExternalSessionView>(http.url, pathC + "/refresh", "POST", {});
  await expectOk<ExternalSessionView>(http.url, pathD + "/refresh", "POST", {});

  const softStartedC = join(root, "soft-started-c");
  const softReleaseC = join(root, "soft-release-c");
  const softStartedD = join(root, "soft-started-d");
  const softReleaseD = join(root, "soft-release-d");
  const softStartedA = join(root, "soft-started-a");
  const softReleaseA = join(root, "soft-release-a");
  await Promise.all([softStartedC, softReleaseC, softStartedD, softReleaseD, softStartedA, softReleaseA]
    .map(file => rm(file, { force: true })));
  await setStates(stateFile, {
    [sessionSoftC]: { mode: "delay", startedFile: softStartedC, releaseFile: softReleaseC,
      messages: [{ role: "assistant", text: "LATE-SOFT-C" }] },
    [sessionSoftD]: { mode: "delay", startedFile: softStartedD, releaseFile: softReleaseD,
      messages: [{ role: "assistant", text: "LATE-SOFT-D" }] },
    [sessionA]: { mode: "delay", startedFile: softStartedA, releaseFile: softReleaseA,
      messages: [{ role: "assistant", text: "UNRELATED-A" }] },
  });
  const pendingSoftC = request<ExternalSessionView>(http.url, pathC + "/refresh", "POST", {});
  const pendingSoftD = request<ExternalSessionView>(http.url, pathD + "/refresh", "POST", {});
  const pendingUnrelatedA = request<ExternalSessionView>(http.url, pathA + "/refresh", "POST", {});
  await Promise.all([waitForFile(softStartedC), waitForFile(softStartedD), waitForFile(softStartedA)]);
  const deletedWorkspace = await expectOk<{ id: string; deletedAt: number }>(http.url, "/workspaces/" + workspaceTwo.id, "DELETE");
  assert.ok(deletedWorkspace.deletedAt);
  const [lateSoftC, lateSoftD] = await Promise.all([pendingSoftC, pendingSoftD]);
  assert.equal(lateSoftC.status, 409, lateSoftC.text);
  assert.equal(lateSoftD.status, 409, lateSoftD.text);
  assert.equal((await request(http.url, pathC)).status, 404);
  await expectOk<unknown>(http.url, "/workspaces/" + workspaceTwo.id + "/restore", "POST");
  const restoredSoftC = await expectOk<ExternalSessionView>(http.url, pathC);
  const restoredSoftD = await expectOk<ExternalSessionView>(http.url, pathD);
  assert.deepEqual(restoredSoftC.excerpts.map(({ text }) => text), ["C initial"]);
  assert.deepEqual(restoredSoftD.excerpts.map(({ text }) => text), ["D initial"]);
  await writeFile(softReleaseA, "release");
  const unrelatedA = await pendingUnrelatedA;
  assert.equal(unrelatedA.status, 200, unrelatedA.text);
  assert.equal(unrelatedA.body.excerpts.at(-1)?.text, "UNRELATED-A");
  await writeFile(softReleaseC, "release");
  await writeFile(softReleaseD, "release");
  await setStates(stateFile, {
    [sessionSoftC]: { messages: [{ role: "assistant", text: "C initial" }, { role: "assistant", text: "C after restore" }] },
  });
  const refreshedSoftC = await expectOk<ExternalSessionView>(http.url, pathC + "/refresh", "POST", {});
  assert.equal(refreshedSoftC.session?.lastIncrement, 1);
  assert.equal(refreshedSoftC.excerpts.at(-1)?.text, "C after restore");

  const core = runtime["core"];
  const deleteStarted = join(root, "delete-conflict-started");
  const deleteRelease = join(root, "delete-conflict-release");
  await rm(deleteStarted, { force: true });
  await rm(deleteRelease, { force: true });
  await setStates(stateFile, {
    [sessionB]: { mode: "delay", startedFile: deleteStarted, releaseFile: deleteRelease,
      messages: [{ role: "assistant", text: "LATE-AFTER-REJECTED-DELETE" }] },
  });
  const pendingRejectedDelete = request<ExternalSessionView>(http.url, pathB + "/refresh", "POST", {});
  await waitForFile(deleteStarted);
  let releaseJob!: () => void;
  const jobGate = new Promise<void>((resolve) => { releaseJob = resolve; });
  const activeJob = core.begin(roomB, async () => { await jobGate; }, []);
  const rejectedDelete = await request<unknown>(http.url, "/rooms/" + roomB.id, "DELETE");
  assert.equal(rejectedDelete.status, 409, rejectedDelete.text);
  await writeFile(deleteRelease, "release");
  const afterRejectedDelete = await pendingRejectedDelete;
  assert.equal(afterRejectedDelete.status, 200, afterRejectedDelete.text);
  assert.equal(afterRejectedDelete.body.excerpts.at(-1)?.text, "LATE-AFTER-REJECTED-DELETE");
  releaseJob();
  await activeJob;

  const maintStarted = join(root, "delete-maint-started");
  const maintRelease = join(root, "delete-maint-release");
  await rm(maintStarted, { force: true });
  await rm(maintRelease, { force: true });
  await setStates(stateFile, {
    [sessionB]: { mode: "delay", startedFile: maintStarted, releaseFile: maintRelease,
      messages: [{ role: "assistant", text: "LATE-DURING-DELETE" }] },
  });
  const pendingDuringDelete = request<ExternalSessionView>(http.url, pathB + "/refresh", "POST", {});
  await waitForFile(maintStarted);
  const originalDeleteAttachments = core.attachments.deleteRoom;
  let deleteHookReached!: () => void;
  const hookReached = new Promise<void>((resolve) => { deleteHookReached = resolve; });
  let releaseDeleteHook!: () => void;
  const deleteHookGate = new Promise<void>((resolve) => { releaseDeleteHook = resolve; });
  core.attachments.deleteRoom = async (roomId) => {
    await originalDeleteAttachments.call(core.attachments, roomId);
    if (roomId === roomB.id) {
      deleteHookReached();
      await deleteHookGate;
    }
  };
  try {
    const deleting = request<{ id: string; deleted: boolean }>(http.url, "/rooms/" + roomB.id, "DELETE");
    await hookReached;
    assert.equal((await request(http.url, pathB + "/refresh", "POST", {})).status, 409);
    assert.equal((await request(http.url, pathB, "POST", { reference: sessionA })).status, 409);
    assert.equal((await request(http.url, pathB, "DELETE")).status, 409);
    await writeFile(maintRelease, "release");
    const lateDuringDelete = await pendingDuringDelete;
    assert.equal(lateDuringDelete.status, 409, lateDuringDelete.text);
    releaseDeleteHook();
    const deleted = await deleting;
    assert.equal(deleted.status, 200, deleted.text);
    assert.deepEqual(deleted.body, { id: roomB.id, deleted: true });
  } finally {
    releaseDeleteHook();
    core.attachments.deleteRoom = originalDeleteAttachments;
  }
  assert.equal((await request(http.url, pathB)).status, 404);
  assert.equal(runtime.store.externalSessions.get(roomB.id), undefined);

  await checkReaderShutdown(root, fixtureScript, stateFile, callsFile);
  const calls = await fixtureCalls(callsFile);
  assert.ok(calls.length >= 6);
  assert.ok(calls.every(({ method }) => method === "initialize" || method === "_session/read"));
  assert.ok(calls.filter(({ method }) => method === "_session/read").length >= 3);
  console.log("external-session integration fixture passed", { rooms: 4, reads: calls.filter(({ method }) => method === "_session/read").length });
} finally {
  await runtime?.close().catch(() => undefined);
  await http?.close().catch(() => undefined);
  store?.close();
  await rm(root, { recursive: true, force: true });
}
