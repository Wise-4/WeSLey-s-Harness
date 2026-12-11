import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MemoryEntryInput, RoleProfile } from "../../packages/shared/src/index.js";
import { summarizeWorkerCombinations, type WorkerExecutionSnapshot } from "../../packages/shared/src/worker-evidence.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { MemoryProfiles } from "../../packages/server/src/storage/memory-profiles.js";
import { memoryProfileContext } from "../../packages/server/src/runtime/memory-context.js";
import { workerExecutionSnapshot } from "../../packages/server/src/storage/worker-attribution.js";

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
  store.putRole(role);
  for (const workspaceId of ["primary", "other"]) {
    store.putWorkspace({ id: workspaceId, name: workspaceId, repoRoot: join(root, workspaceId), defaultBranch: "main", createdAt: 1 });
  }
  function create(roomId: string, workspaceId = "primary", v9 = true): RoomRecord {
    const room: RoomRecord = {
      id: roomId, workspaceId, title: roomId, status: "idle", createdAt: 1, updatedAt: 1,
      taskState: { roomId, mandateEpoch: 1, inboxGroup: "idle",
        organization: { phase: "neon", nodes: [], request: "Memory fixture", revisionCount: 0, ...(v9 && { flowVersion: 9 }) } },
    };
    store.createRoom(room);
    return room;
  }
  const room = create("room");
  const sibling = create("sibling");
  const foreign = create("foreign", "other");
  const legacy = create("legacy", "primary", false);
  const statement = "Ferry 由公司免费提供。慢任务可以排队，先保证验证。";
  const human = store.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: statement });
  const source = human.id;
  room.taskState.taskSourceEventId = source;
  store.updateRoom(room);
  const otherSource = store.appendEvent(foreign, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "其他工程私有约束" });
  const siblingSource = store.appendEvent(sibling, { kind: "human_message", actorType: "human", actorId: "operator", contentText: statement });
  const selfReport = store.appendEvent(room, { kind: "agent_message", actorType: "agent", actorId: role.id, contentText: "I think all checks pass." });
  const passed = store.appendEvent(room, { kind: "test_result", actorType: "system", actorId: "daemon",
    contentText: "The fixture confirms the build command.", payload: { code: 0, command, timedOut: false } });
  const failed = store.appendEvent(room, { kind: "test_result", actorType: "system", actorId: "daemon",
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

  for (const sourceEventId of [selfReport.id, failed.id]) {
    assert.throws(() => profiles.upsert(room, role.id, write("facts", "build", "Verified build command", {
      provenance: { kind: "observed", sourceEventId },
    })), /successful independent verification/);
  }
  const observed = profiles.upsert(room, role.id, write("facts", "build", "Verified build command", {
    provenance: { kind: "observed", sourceEventId: passed.id },
  })).event!;
  const inference = profiles.upsert(room, role.id, write("facts", "routing", "Ferry should be the default", {
    provenance: { kind: "inferred", sourceEventId: source },
  })).event!;
  const factProfile = profiles.read("facts", "primary");
  assert.match(factProfile.markdown, /\[待验证推断\] Ferry should be the default/);
  assert.match(memoryProfileContext(profiles, "primary", false), /unverified inference/);
  const hits = store.searchScopedMemory({ workspaceId: "primary", roomId: room.id }, "Ferry", "workspace");
  assert(hits.some(hit => hit.snippet.includes("[待验证推断]")));
  assert.equal(store.searchScopedMemory({ workspaceId: "other", roomId: foreign.id }, "Ferry", "workspace").length, 0);
  profiles.undo(room, inference.id);
  assert.deepEqual(profiles.read("facts", "primary").evidence?.map(e => e.updateEventId), [observed.id]);
  const beforeEdit = profiles.read("facts", "primary");
  profiles.save("facts", "primary", beforeEdit.markdown.replace("Verified build command", "Operator corrected the command"), beforeEdit.revision);
  assert.equal(profiles.read("facts", "primary").evidence, undefined);
  profiles.upsert(legacy, role.id, write("facts", "legacy", "Legacy notes remain supported"));
  assert.match(profiles.read("facts", "primary").markdown, /Legacy notes remain supported/);

  const attempt = (nodeId: string, turnId: string, startedAt: number, snapshot?: WorkerExecutionSnapshot) => {
    store.startWorkerAttempt(room, role.id, { nodeId, turnId, startedAt });
    if (snapshot) store.recordWorkerExecution(turnId, snapshot);
  };
  attempt("same-node", "timed-1", 10, execution);
  store.finishWorkerAttempt("timed-1", "timeout", 20);
  store.recordWorkerTest("timed-1", { command, tree: "never-verified", exitCode: 0, timedOut: false });
  attempt("same-node", "done-2", 40, { ...execution, sessionMode: "load" });
  store.recordWorkerExecution("done-2", { ...execution, model: "must-not-overwrite" });
  store.finishWorkerAttempt("done-2", "completed", 12);
  store.recordWorkerTest("done-2", { command, tree: "tree-v2", exitCode: 0, timedOut: false });
  store.recordWorkerConflict(room.id, "same-node");
  attempt("model-changed", "changed-3", 60, { ...execution, model: "replacement" });
  store.finishWorkerAttempt("changed-3", "completed", 5);
  attempt("legacy-node", "unknown-4", 80);
  store.finishWorkerAttempt("unknown-4", "completed", 5);
  const feedback = store.workerFeedback("primary", role.id);
  const timed = feedback.attempts.find(a => a.turnId === "timed-1")!;
  const done = feedback.attempts.find(a => a.turnId === "done-2")!;
  assert.equal(timed.test, undefined);
  assert.equal(timed.conflict, false);
  assert.equal(done.execution?.model, "actual-model");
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
  assert.deepEqual(store.workerFeedback("other", role.id), { experience: { note: "", revision: 0 }, attempts: [] });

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

  store.close();
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec("ALTER TABLE worker_attempts DROP COLUMN execution_json; ALTER TABLE worker_attempts DROP COLUMN task_source_event_id;");
  legacyDb.close();
  store = new Store(dbPath);
  assert(store.workerFeedback("primary", role.id).attempts.every(a => a.execution === undefined && a.taskSourceEventId === undefined));
  assert.equal(store.workerFeedback("primary", role.id).combinations?.length, 1);
  const reopenedProfiles = new MemoryProfiles(store, root);
  assert.equal(reopenedProfiles.read("preference").evidence?.[0]?.provenance.sourceEventId, source);
  assert.equal((await readFile(join(root, "memory", "preference.md"), "utf8")), initial.markdown);
  console.log("PASS V9 evidence provenance, explicit preference boundary, inference labeling/search, undo, manual correction, workspace isolation, immutable configured execution identity, independent node statistics and legacy migration.");
} finally {
  store.close();
  await rm(root, { recursive: true, force: true });
}

