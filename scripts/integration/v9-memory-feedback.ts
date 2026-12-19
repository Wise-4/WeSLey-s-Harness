import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { summarizeWorkerAttempts, type MemoryEntryInput, type RoleProfile } from "../../packages/shared/src/index.js";
import { summarizeWorkerCombinations, type WorkerExecutionSnapshot } from "../../packages/shared/src/worker-evidence.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { MemoryProfiles } from "../../packages/server/src/storage/memory-profiles.js";
import { memoryProfileContext } from "../../packages/server/src/runtime/memory-context.js";
import { Retention } from "../../packages/server/src/runtime/retention.js";
import { workerExecutionSnapshot, workerSelectionEvidence } from "../../packages/server/src/storage/worker-attribution.js";

const command = { command: process.execPath, args: ["verify.mjs"] };
const role: RoleProfile = {
  id: "worker", handle: "worker", displayName: "Worker",
  acpCommand: process.execPath, acpArgs: [], model: "requested-model",
  effort: "high", profileVersion: 2, rolePrompt: "", defaultAccess: "code",
};
const execution: WorkerExecutionSnapshot = {
  executable: "node", host: "codex", adapter: "@agentclientprotocol/codex-acp", adapterVersion: "2.13.0",
  model: "actual-model", effort: "xhigh", speed: false, profileVersion: 2,
  sessionMode: "new", taskKind: "implementation",
};

const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-v9-memory-")));
const dbPath = join(root, "data.sqlite");
let store = new Store(dbPath);
try {
  store.roles.putRole(role);
  for (const workspaceId of ["primary", "other"]) {
    store.workspaces.putWorkspace({ id: workspaceId, name: workspaceId, repoRoot: join(root, workspaceId), defaultBranch: "main", createdAt: 1 });
  }
  function create(roomId: string, workspaceId = "primary"): RoomRecord {
    const room: RoomRecord = {
      id: roomId, workspaceId, title: roomId, status: "idle", createdAt: 1, updatedAt: 1,
      taskState: { roomId, mandateEpoch: 1, inboxGroup: "idle",
        organization: { phase: "astra", nodes: [], request: "Memory fixture", revisionCount: 0, flowVersion: 9 } },
    };
    store.rooms.createRoom(room);
    return room;
  }
  const room = create("room");
  const sibling = create("sibling");
  const foreign = create("foreign", "other");
  const statement = "请记住，Ferry 由公司免费提供。记住，慢任务可以排队，先保证验证。";
  const human = store.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: statement });
  const source = human.id;
  room.taskState.taskSourceEventId = source;
  store.rooms.updateRoom(room);
  const otherSource = store.roomEvents.appendEvent(foreign, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "其他工程私有约束" });
  const siblingSource = store.roomEvents.appendEvent(sibling, { kind: "human_message", actorType: "human", actorId: "operator", contentText: statement });
  const selfReport = store.roomEvents.appendEvent(room, { kind: "agent_message", actorType: "agent", actorId: role.id, contentText: "I think all checks pass." });
  const passed = store.roomEvents.appendEvent(room, { kind: "test_result", actorType: "system", actorId: "daemon",
    contentText: "The fixture confirms the build command.", payload: { code: 0, command, timedOut: false } });
  const failed = store.roomEvents.appendEvent(room, { kind: "test_result", actorType: "system", actorId: "daemon",
    contentText: "The fixture failed.", payload: { code: 1, command, timedOut: false } });
  const profiles = new MemoryProfiles(store, root);
  const write = (target: "preference" | "facts", key: string, content: string, extra: Partial<MemoryEntryInput> = {}): MemoryEntryInput => ({
    target, key, action: "upsert", section: "Pinned", content, reason: "Public evidence from the fixture", ...extra,
  });
  assert.throws(() => profiles.upsert(room, role.id, write("preference", "routing", "always use Ferry")), /source event/);
  assert.throws(() => profiles.upsert(room, role.id, write("preference", "routing", "always use Ferry", {
    provenance: { kind: "inferred", sourceEventId: source },
  })), /explicit statement/);
  assert.throws(() => profiles.upsert(room, role.id, write("preference", "routing", "always use Ferry", {
    provenance: { kind: "explicit", sourceEventId: source, quote: "Ferry 由公司免费提供。" },
  })), /exact excerpt/);
  for (const sourceEventId of [otherSource.id, siblingSource.id]) {
    assert.throws(() => profiles.upsert(room, role.id, write("preference", "routing", "Ferry 由公司免费提供。", {
      provenance: { kind: "explicit", sourceEventId, quote: "Ferry 由公司免费提供。" },
    })), /public event/);
  }
  const first = profiles.upsert(room, role.id, write("preference", "cost", "Ferry 由公司免费提供。", {
    provenance: { kind: "explicit", sourceEventId: source, quote: "Ferry 由公司免费提供。" },
  })).event!;
  const initial = profiles.read("preference");
  assert.equal(initial.evidence?.[0]?.provenance.sourceEventId, source);
  assert.equal(initial.evidence?.[0]?.updateEventId, first.id);
  assert.match(memoryProfileContext(profiles, "primary", true), /operator excerpt/);
  assert.equal(profiles.upsert(room, role.id, write("preference", "cost", "Ferry 由公司免费提供。", {
    provenance: { kind: "explicit", sourceEventId: source, quote: "Ferry 由公司免费提供。" },
  })).changed, false);
  const revised = profiles.upsert(room, role.id, write("preference", "cost", "慢任务可以排队，先保证验证。", {
    provenance: { kind: "explicit", sourceEventId: source, quote: "慢任务可以排队，先保证验证。" },
  })).event!;
  profiles.undo(room, revised.id);
  assert.deepEqual(profiles.read("preference"), initial);
  assert.throws(() => profiles.undo(room, revised.id), /already been undone/);
  for (const [text,excerpt,action] of [
    ["我不喜欢用英文回复","用英文回复","upsert"],
    ["以后回复能用英语吗，先帮我分析一下","以后回复能用英语吗，先帮我分析一下","upsert"],
    ["删除临时日志文件","删除临时日志文件","remove"],
    ["不要删除费用偏好","删除费用偏好","remove"],
    ["不要删除费用偏好","不要删除费用偏好","remove"],
  ] as const) {
    const statement = store.roomEvents.appendEvent(room,{kind:"human_message",actorType:"human",actorId:"operator",contentText:text});
    assert.throws(()=>profiles.upsert(room,role.id,write("preference","cost",excerpt,{action,
      provenance:{kind:"explicit",sourceEventId:statement.id,quote:excerpt}})),/complete operator statement/u);
  }
  assert.deepEqual(profiles.read("preference"),initial);
  assert.throws(()=>profiles.upsert(room,role.id,write("facts","stale","",{action:"remove"})),/source event/u);
  for (const [target, key, text] of [
    ["preference", "cost", "删除项目事实 stale"],
    ["facts", "stale", "删除刚才记录的费用偏好"],
    ["preference", "cost", "删除偏好 reply-language"],
    ["preference", "cost", "删除偏好：报告和项目事实"],
    ["preference", "cost", "删除偏好：reply-language"],
    ["facts", "stale", "删除项目事实 other"],
  ] as const) {
    const request = store.roomEvents.appendEvent(room, {kind:"human_message",actorType:"human",actorId:"operator",contentText:text});
    assert.throws(()=>profiles.upsert(room,role.id,write(target,key,"",{action:"remove",
      provenance:{kind:"explicit",quote:text,sourceEventId:request.id}})),/complete operator statement/u);
  }
  assert.deepEqual(profiles.read("preference"),initial);
  const sharedSource = (key:string,quote:string) => profiles.upsert(sibling,role.id,write("preference",key,quote,{
    provenance:{kind:"explicit",sourceEventId:siblingSource.id,quote},
  })).event!;
  const one=sharedSource("cost-2","Ferry 由公司免费提供。");
  const two=sharedSource("queue-2","慢任务可以排队，先保证验证。");
  profiles.undo(sibling,two.id);
  assert(store.memory.withdrawnMessage(siblingSource),"A complete message contains the revoked sentence");
  assert(profiles.read("preference").evidence?.some(e=>e.updateEventId===one.id),"Keep the valid preference from that same message");
  profiles.undo(sibling,one.id);
  const remove = write("preference", "cost", "", { action: "remove" });
  assert.throws(() => profiles.upsert(room, role.id, remove), /source event/);
  const quote = "删除刚才记录的费用偏好";
  const removal = store.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: quote });
  const deletion = profiles.upsert(room, role.id, { ...remove, provenance: { kind: "explicit", sourceEventId: removal.id, quote } }).event!;
  assert(!profiles.read("preference").markdown.includes("Ferry"));
  assert.equal(profiles.upsert(room, role.id, { ...remove, provenance: { kind: "explicit", sourceEventId: removal.id, quote } }).changed, false);
  profiles.undo(room, deletion.id);
  assert.deepEqual(profiles.read("preference"), initial);

  for (const sourceEventId of [selfReport.id, failed.id]) {
    assert.throws(() => profiles.upsert(room, role.id, write("facts", "build", "Verified build command", {
      provenance: { kind: "observed", sourceEventId },
    })), /successful independent verification/);
  }
  const observed = profiles.upsert(room, role.id, write("facts", "build", "Entire product verified", {
    provenance: { kind: "observed", sourceEventId: passed.id },
  })).event!;
  const inference = profiles.upsert(room, role.id, write("facts", "routing", "Ferry should be the default", {
    provenance: { kind: "inferred", sourceEventId: selfReport.id },
  }));
  const factProfile = profiles.read("facts", "primary");
  assert(factProfile.markdown.includes("verify.mjs") && !factProfile.markdown.includes("Entire product verified"));
  assert.deepEqual(inference,{ changed: false, pending: true });
  assert(!memoryProfileContext(profiles,"primary",false).includes("Ferry"));
  const hits = store.memory.searchScopedMemory({ workspaceId: "primary", roomId: room.id }, "Ferry", "workspace");
  assert.equal(hits.length,0);
  const [candidate] = store.memory.candidates(room.workspaceId);
  assert.equal(candidate!.target,"facts");
  assert.deepEqual(store.memory.candidates(foreign.workspaceId),[]);
  const approval = new Retention(store,profiles,()=>{}).resolve(room,candidate!.id,"accept","Use Ferry for this project");
  assert(memoryProfileContext(profiles,"primary",false).includes("Use Ferry for this project"));
  assert.equal(store.memory.searchScopedMemory({ workspaceId: "other", roomId: foreign.id }, "Ferry", "workspace").length, 0);
  profiles.undo(room,approval.updateEventId!);
  assert(!memoryProfileContext(profiles,"primary",false).includes("Ferry"));
  assert.deepEqual(profiles.read("facts", "primary").evidence?.map(e => e.updateEventId), [observed.id]);
  const beforeEdit = profiles.read("facts", "primary");
  profiles.save("facts", "primary", beforeEdit.markdown.replace("verify.mjs", "changed.mjs"), beforeEdit.revision);
  assert.equal(profiles.read("facts", "primary").evidence, undefined);
  assert.throws(() => profiles.upsert(room, role.id, write("facts", "unverified", "Unsourced fact")), /source event/);

  const attempt = (nodeId: string, turnId: string, startedAt: number, snapshot?: WorkerExecutionSnapshot) => {
    store.workers.startWorkerAttempt(room, role.id, { nodeId, turnId, startedAt });
    if (snapshot) store.workers.recordWorkerExecution(turnId, snapshot);
  };
  attempt("same-node", "timed-1", 10, execution);
  store.workers.finishWorkerAttempt("timed-1", "timeout", 20);
  store.workers.recordWorkerTest("timed-1", { command, tree: "never-verified", exitCode: 0, timedOut: false });
  attempt("same-node", "done-2", 40, { ...execution, sessionMode: "load" });
  store.workers.recordWorkerExecution("done-2", { ...execution, model: "must-not-overwrite" });
  store.workers.finishWorkerAttempt("done-2", "completed", 12);
  store.workers.recordWorkerTest("done-2", { command, tree: "tree-v2", exitCode: 0, timedOut: false });
  store.workers.recordWorkerConflict(room.id, "same-node");
  attempt("model-changed", "changed-3", 60, { ...execution, model: "replacement" });
  store.workers.finishWorkerAttempt("changed-3", "completed", 5);
  attempt("legacy-node", "unknown-4", 80);
  store.workers.finishWorkerAttempt("unknown-4", "completed", 5);
  const feedback = store.workers.workerFeedback("primary", role.id);
  const timed = feedback.attempts.find(a => a.turnId === "timed-1")!;
  const done = feedback.attempts.find(a => a.turnId === "done-2")!;
  assert.equal(timed.test, undefined);
  assert.equal(timed.conflict, false);
  assert.equal(done.execution?.model, "actual-model");
  const total = summarizeWorkerAttempts([timed, done,
    { ...done, roomId: sibling.id, test: { ...done.test!, timedOut: true } }]);
  assert.deepEqual(total.tests, { passed: 1, failed: 1, unknown: 0 });
  assert.equal(total.nodes, 2);
  assert.equal(total.turns, 3);
  assert.equal(done.test?.tree, "tree-v2");
  assert.equal(done.taskSourceEventId, source);
  assert.equal(done.conflict, true);
  const firstGroup = feedback.combinations!.find(c => c.execution?.model === "actual-model")!;
  assert.equal(firstGroup.nodes, 1);
  assert.equal(firstGroup.turns, 2);
  assert.equal(firstGroup.timeoutTurns, 1);
  assert.deepEqual(firstGroup.tests, { passed: 1, failed: 0, unknown: 0 });
  assert.deepEqual(firstGroup.sessions, { new: 1, load: 1, unknown: 0 });
  assert.equal(feedback.combinations!.find(c => c.execution === null)?.tests.unknown, 1);
  assert.deepEqual(summarizeWorkerCombinations([...feedback.attempts].reverse()), feedback.combinations!.slice().reverse());
  assert.deepEqual(store.workers.workerFeedback("other", role.id), { experience: { note: "", revision: 0 }, attempts: [] });

  const packageRoot = join(root, "adapter");
  const entry = join(packageRoot, "dist", "index.js");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "@agentclientprotocol/codex-acp", version: "1.2.3" }));
  await writeFile(entry, "");
  const observedConfig = await workerExecutionSnapshot({ ...role, acpArgs: [entry] }, [
    { id: "model", key: "model", name: "Model", currentValue: "confirmed-model", options: [] },
    { id: "reasoning_effort", key: "effort", name: "Effort", currentValue: "xhigh", options: [] },
  ], { sessionMode: "load", taskKind: "review" });
  assert.equal(observedConfig.model, "confirmed-model");
  assert.equal(observedConfig.effort, "xhigh");
  assert.equal(observedConfig.adapterVersion, "1.2.3");
  assert.equal(observedConfig.host, "codex");
  assert.equal(observedConfig.taskKind, "review");
  const unknown = await workerExecutionSnapshot(role, [], { sessionMode: "new", taskKind: "unknown" });
  assert.equal(unknown.model, null);
  assert.equal(unknown.effort, null);

  const worker: RoleProfile = { ...role, acpArgs: [entry], routing: { cost: "metered" } };
  const settings = { model: "actual-model", effort: "xhigh", speedTier: "standard" } as const;
  const changedAdapter = await workerSelectionEvidence(worker, settings, feedback);
  assert.deepEqual(changedAdapter.combinations, [], "A changed adapter version invalidates historical comparisons");
  assert.equal(changedAdapter.excludedTurns, 4);
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: execution.adapter, version: execution.adapterVersion }));
  const selected = await workerSelectionEvidence(worker, settings, feedback);
  assert.equal(selected.host, "codex");
  assert.equal(selected.cost, "metered");
  assert.equal(selected.model, settings.model);
  assert.equal(selected.effort, settings.effort);
  assert.equal(selected.speedTier, "standard");
  const noSpeed = await workerSelectionEvidence(worker, { model: settings.model, effort: settings.effort }, feedback);
  assert.equal(noSpeed.speedTier, null);
  assert.deepEqual(noSpeed.combinations, [], "Unconfirmed speed must not inherit results from explicit tiers");
  assert.equal(selected.profileVersion, worker.profileVersion);
  assert.equal(selected.excludedTurns, 2, "Unattributed history and the previous model must not count");
  assert.equal(selected.combinations.length, 1);
  assert.equal(selected.combinations[0]!.totalDurationMs, 32);
  assert.equal(selected.implementationAdvice,undefined);
  const proven = {...firstGroup,tests:{passed:3,failed:0,unknown:4},conflicts:0};
  const hints = async (group:typeof proven)=> (await workerSelectionEvidence(worker,settings,{...feedback,combinations:[group]})).implementationAdvice;
  assert.match((await hints(proven))!,/通过 3\/3.*优先/u);
  assert.match((await hints({...proven,tests:{passed:3,failed:1,unknown:0}}))!,/分步验证/u);
  assert.equal(await hints({...proven,execution:{...execution,taskKind:"review"}}), undefined);
  assert.equal((await workerSelectionEvidence(worker, role, feedback)).combinations.length, 0);
  assert.equal((await workerSelectionEvidence(worker, { model: settings.model }, feedback)).combinations.length, 0);
  assert.equal((await workerSelectionEvidence({ ...worker, profileVersion: 3 }, settings, feedback)).combinations.length, 0);
  assert.equal((await workerSelectionEvidence(worker, { ...settings, speedTier: "fast" }, feedback)).combinations.length, 0);

  for (const [id, changes] of [
    ["other-host", { host: "antigravity" }], ["other-effort", { effort: "high" }], ["unknown-kind", { taskKind: "unknown" }],
    ["review", { taskKind: "review" }], ["investigation", { taskKind: "investigation" }],
  ] as const) {
    attempt(id, id, 100, { ...execution, ...changes });
    store.workers.finishWorkerAttempt(id, "completed", 5);
  }
  // The same node ID in another room is a separate result. A retry in this room is one result and two costs.
  store.workers.startWorkerAttempt(sibling, role.id, { nodeId: "same-node", turnId: "sibling-turn", startedAt: 110, reworkOf: "prior" });
  store.workers.recordWorkerExecution("sibling-turn", execution);
  store.workers.finishWorkerAttempt("sibling-turn", "completed", 3);
  store.workers.recordWorkerTest("sibling-turn", { command, tree: "failed", exitCode: 1, timedOut: false });
  for (const [id, started, durationMs, timedOut] of [["timeout-test", 120, 8, true], ["passed-retry", 130, 4, false]] as const) {
    attempt("retry", id, started, execution);
    store.workers.finishWorkerAttempt(id, "completed", durationMs);
    store.workers.recordWorkerTest(id, { command, tree: id, exitCode: timedOut ? -1 : 0, timedOut });
  }
  for (const [outcome, duration] of [["empty_reply", 6], ["failed", 7], ["cancelled", 3]] as const) {
    attempt(outcome, outcome, 140, execution);
    store.workers.finishWorkerAttempt(outcome, outcome, duration, outcome === "failed" ? "provider_error" : outcome === "empty_reply" ? "tool_denied" : undefined);
  }
  attempt("pending", "pending", 150, execution);
  const mixed = await workerSelectionEvidence(worker, settings, store.workers.workerFeedback("primary", role.id));
  assert.equal(mixed.excludedTurns, 5);
  assert.match(mixed.implementationAdvice!, /通过 2\/3.*冲突 1.*分步验证/u);
  attempt("offline", "setup-failed", 170);
  store.workers.finishWorkerAttempt("setup-failed", "failed", 2400, "provider_error");
  const afterFailure = await workerSelectionEvidence(worker, settings, store.workers.workerFeedback("primary", role.id));
  assert.equal(afterFailure.unconfiguredFailures, 1);
  assert.equal(afterFailure.implementationAdvice, mixed.implementationAdvice);
  assert.deepEqual(mixed.combinations.map(group => group.kind).sort(), ["implementation", "investigation", "review"]);
  assert.deepEqual(mixed.combinations.find(group => group.kind === "implementation"), {
    kind: "implementation", speed: false, nodes: 7, turns: 9, completedTurns: 4, errorTurns: 1,
    failureCauses: { provider_error: 1, tool_denied: 1 },
    timeoutTurns: 1, emptyReplyTurns: 1, cancelledTurns: 1, timedTurns: 8, totalDurationMs: 63,
    tests: { passed: 2, failed: 1, unknown: 4 }, testedNodes: 3, failedTestTurns: 2, testTimeouts: 1, reworks: 1, conflicts: 1,
  });
  assert.deepEqual(mixed.combinations.find(group => group.kind === "review")!.tests, { passed: 0, failed: 0, unknown: 1 });
  const fresh = await workerSelectionEvidence(role, settings, store.workers.workerFeedback("other", role.id));
  assert.equal(fresh.cost, null);
  assert.deepEqual(fresh.combinations, []);

  store.close();
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec("ALTER TABLE worker_attempts DROP COLUMN execution_json; ALTER TABLE worker_attempts DROP COLUMN task_source_event_id; ALTER TABLE worker_attempts DROP COLUMN failure_kind;");
  legacyDb.close();
  store = new Store(dbPath);
  assert(store.workers.workerFeedback("primary", role.id).attempts.every(a => a.execution === undefined && a.taskSourceEventId === undefined && a.failure === undefined));
  assert.equal(store.workers.workerFeedback("primary", role.id).combinations?.length, 1);
  assert.deepEqual((await workerSelectionEvidence(worker, settings, store.workers.workerFeedback("primary", role.id))).combinations, []);
  const reopenedProfiles = new MemoryProfiles(store, root);
  assert.equal(reopenedProfiles.read("preference").evidence?.[0]?.provenance.sourceEventId, source);
  assert.equal((await readFile(join(root, "memory", "preference.md"), "utf8")), initial.markdown);
  console.log("PASS V9 memory provenance, workspace isolation, model-specific routing evidence, independent node outcomes, retry costs and legacy migration.");
} finally {
  store.close();
  await rm(root, { recursive: true, force: true });
}
