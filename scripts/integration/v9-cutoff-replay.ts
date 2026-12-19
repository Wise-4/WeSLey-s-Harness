import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoleProfile, CommandSpec } from "../../packages/shared/src/index.js";
import type { WorkAttemptReceipt, WorkContextSource } from "../../packages/shared/src/work-context.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { prepareWorkContext } from "../../packages/server/src/runtime/work-context.js";
import { allRoomEvents } from "./fixtures/room-events.js";

interface Packet { throughEventId: number; sources: WorkContextSource[]; attempts: WorkAttemptReceipt[] }
const readPacket = (prompt: string): Packet => JSON.parse(/<work_context>\n[^\n]+\n([^\n]+)\n<\/work_context>/u.exec(prompt)![1]!);

/**
 * A small synthetic equivalent of Mine's three evidence boundaries. The expected answers
 * below are assertions outside the input handed to a model; no private conversation is copied.
 */
async function verify() {
  const root = await mkdtemp(join(tmpdir(), "myharness-cutoff-replay-"));
  const store = new Store(join(root, "replay.sqlite"));
  try {
    const workspaceId = randomUUID();
    await mkdir(join(root, "repo"));
    store.workspaces.putWorkspace({ id: workspaceId, name: "Replay", repoRoot: join(root, "repo"), defaultBranch: "main", createdAt: Date.now() });
    const role = (handle: string): RoleProfile => ({
      id: randomUUID(), handle, displayName: handle, acpCommand: process.execPath, acpArgs: [],
      profileVersion: 1, defaultAccess: "code", rolePrompt: "",
    });
    const neon = role("neon");
    const astra = role("astra");
    const worker = role("worker");
    for (const selected of [neon, astra, worker]) store.roles.putRole(selected);
    const room: RoomRecord = {
      id: randomUUID(), workspaceId, title: "Synthetic three-wave discussion", status: "idle", createdAt: 0, updatedAt: 0,
      taskState: { roomId: "", mandateEpoch: 1, inboxGroup: "idle",
        team: { neonRoleId: neon.id, astraRoleId: astra.id, subagentRoleIds: [worker.id], maxConcurrency: 4 } },
    };
    room.taskState.roomId = room.id;
    store.rooms.createRoom(room);
    const human = (text: string, payload?: unknown) => store.roomEvents.appendEvent(room, {
      kind: "human_message", actorType: "human", actorId: "operator", contentText: text, payload,
    });
    const publicReply = (text: string, payload: unknown, actorId = astra.id) => store.roomEvents.appendEvent(room, {
      kind: "agent_message", actorType: "agent", actorId, contentText: text, payload,
    });
    const system = (kind: "test_result" | "decision_requested" | "agent_artifact" | "commit_created" | "work_audit" | "technical_result" | "work_proposed", text: string, payload: unknown) =>
      store.roomEvents.appendEvent(room, { kind, contentText: text, payload, actorType: "system", actorId: "daemon" });
    const stable = human("双工作树开发；稳定版本应继续可用。");
    const history = human("每位代理的历史必须可查，原文应能精确定位。");
    for (let i = 0; i < 45; i++) human("无关讨论 filler item " + i);
    const source = publicReply("第三波范围：双工作树中修复超时、纠偏、拍板、批注、环境、归档与历史定位，并续接主会话。", { turnId: "proposal" }, neon.id);
    const continuity = human("主脑跨波次需要复用会话和相关历史。");
    const go = human("go");
    room.taskState.taskSourceEventId = go.id;
    room.taskState.organization = {
      flowVersion: 9, nodes: [], sourceEventIds: [source.id, continuity.id], phase: "astra", request: "go", revisionCount: 0,
    };
    store.rooms.updateRoom(room);
    const nodeId = randomUUID();
    const command: CommandSpec = { command: process.execPath, args: ["--version"] };
    const attempt = (turnId: string, outcome: "timeout" | "completed") => {
      store.workers.startWorkerAttempt(room, worker.id, { nodeId, turnId, startedAt: Date.now() });
      store.workers.finishWorkerAttempt(turnId, outcome, 10);
      return publicReply("Public worker response", {
        requestEventId: go.id, nodeId, turnId, stopReason: outcome === "completed" ? "end_turn" : "timeout",
        activity: { thought: "private-analysis-marker" },
      }, worker.id);
    };
    const timedOut = attempt("first", "timeout");
    const passed = attempt("second", "completed");
    const independent = system("test_result", "子任务验证通过", {
      taskSourceEventId: go.id, turnId: "second", nodeId, command, code: 0, tree: "child-tree", timedOut: false,
    });
    store.workers.recordWorkerTest("second", { command, tree: "child-tree", exitCode: 0, timedOut: false });
    const firstRegression = system("test_result", "38/38 passed", {
      taskSourceEventId: go.id, command, code: 0, tree: "pre-decision-tree", acceptanceRevision: 1,
    });
    const conflict = publicReply("整合时有四项变更重叠，由工程主脑处理。", { requestEventId: go.id, turnId: "integration" });
    const question = system("decision_requested", "归档后的新消息应当怎么处理？", {
      id: "archive-behavior", kind: "functional", question: "归档后的新消息应当怎么处理？",
      options: [{ id: "readonly", label: "先恢复，再继续" }, { id: "auto", label: "发送后自动恢复" }],
    });
    const answer = human("归档保持只读，显式恢复后继续。", { cardId: "archive-behavior", optionId: "readonly" });
    const secondRegression = system("test_result", "38/38 passed", {
      taskSourceEventId: go.id, command, code: 0, tree: "post-decision-tree", acceptanceRevision: 2,
    });
    const commit = system("commit_created", "delivered-commit", { summary: "归档只读已验收", tree: "post-decision-tree", testExitCode: 0 });
    const allEvents = allRoomEvents(store, room.id);
    function fixedWindowAt(cutoff: number): string {
      return allEvents.filter(event => event.id <= cutoff &&
        event.kind !== "agent_assigned" && event.kind !== "agent_artifact" && event.contentText)
        .slice(-20).map(event => "[" + event.id + " " + event.actorType + "] " + event.contentText).join("\n").slice(-24000);
    }
    function reconstructed(cutoff: number) {
      const value = prepareWorkContext(store, room, { throughEventId: cutoff, requestEventId: go.id });
      const packet = readPacket(value.prompt);
      const ids = new Set(packet.sources.map(item => item.eventId));
      assert(packet.sources.every(item => item.eventId <= cutoff));
      assert(packet.attempts.every(item => item.replyEventId <= cutoff && (item.verification.eventId ?? 0) <= cutoff));
      assert(ids.has(stable.id), "The older stable-worktree constraint must be recoverable");
      assert(ids.has(history.id), "The older history/location intent must be recoverable");
      assert(!value.prompt.includes("private-analysis-marker"));
      assert(value.delivery.inputBytes <= 25 * 1024);
      const old = fixedWindowAt(cutoff);
      const required = [stable.id, history.id, source.id, continuity.id, go.id];
      console.log(JSON.stringify({
        cutoff, fixedWindowBytes: Buffer.byteLength(old), contextBytes: value.delivery.inputBytes,
        fixedWindowSourceHits: required.filter(id => old.includes("[" + id + " ")).length,
        contextSourceHits: required.filter(id => ids.has(id)).length, requiredSources: required.length,
        replyEvents: packet.attempts.map(item => item.replyEventId),
      }));
      return { packet, ids, prompt: value.prompt };
    }

    const atGo = reconstructed(go.id);
    assert(!atGo.ids.has(conflict.id));
    assert(!atGo.prompt.includes("四项变更重叠"));
    assert(!atGo.prompt.includes("pre-decision-tree"));
    assert.equal(atGo.packet.attempts.length, 0);
    const atQuestion = reconstructed(question.id);
    assert(atQuestion.ids.has(firstRegression.id));
    assert(atQuestion.ids.has(question.id));
    assert(!atQuestion.ids.has(answer.id));
    assert(!atQuestion.prompt.includes("post-decision-tree"));
    assert.equal(atQuestion.packet.attempts.find(item => item.replyEventId === timedOut.id)?.verification.state, "unknown");
    assert.equal(atQuestion.packet.attempts.find(item => item.replyEventId === passed.id)?.verification.eventId, independent.id);
    const atDelivery = reconstructed(commit.id);
    assert(atDelivery.ids.has(answer.id));
    assert(atDelivery.ids.has(secondRegression.id));
    assert(atDelivery.ids.has(commit.id));
    assert(atDelivery.prompt.includes("pre-decision-tree"));
    assert(atDelivery.prompt.includes("post-decision-tree"));
    assert.equal(store.roomEvents.workVerificationEvent(room.id, go.id, "post-decision-tree", 1, command), undefined);
    assert.equal(store.roomEvents.workVerificationEvent(room.id, go.id, "post-decision-tree", 2, command)?.id, secondRegression.id);
    const coverage = {
      functional: { status: "passed", detail: "Verified against the supplied task" },
      quality: { status: "passed", detail: "Scoped change" },
      performance: { status: "unverified", detail: "No same-load measurement" },
    };
    const snapshot = { head: "delivered-commit", worktreeTree: "post-decision-tree", indexTree: "post-decision-tree" };
    const audit = system("work_audit", "Independent audit", {
      taskSourceEventId: go.id, snapshot, acceptanceRevision: 2, verdict: "pass", coverage, findings: ["Performance remains unmeasured"],
    });
    const technical = system("technical_result", "Technical result", {
      taskSourceEventId: go.id, kind: "change", snapshot, evidenceEventIds: [audit.id, secondRegression.id],
      limitations: ["No measured long-task speedup"], acceptedAt: 1,
    });
    const formal = readPacket(prepareWorkContext(store, room, { throughEventId: technical.id, requestEventId: go.id }).prompt);
    assert.equal(formal.sources.find(item => item.eventId === audit.id)?.evidence?.coverage?.performance.status, "unverified");
    assert.deepEqual(formal.sources.find(item => item.eventId === audit.id)?.evidence?.findings, ["Performance remains unmeasured"]);
    assert.deepEqual(formal.sources.find(item => item.eventId === technical.id)?.evidence?.limitations, ["No measured long-task speedup"]);
    assert.equal(formal.sources.find(item => item.eventId === technical.id)?.evidence?.snapshot?.worktreeTree, "post-decision-tree");
    const oldInputs = Array.from({ length: 28 }, (_, index) =>
      human("Old explicit reference " + index + "\n" + "既有的详细背景".repeat(650)).id);
    const followup = human("@astra 核对刚补充的要求");
    const correction = human("这次仅修复选择的那一行，保留其他改动");
    const material = human("来自原始文件的补充", {
      fileReferences: [{ source: "repo", path: "source.ts" }],
      diffReview: { noteIds: ["selected-note"], version: "selected-diff", head: "selected-head" },
    });
    room.taskState.organization.sourceEventIds = oldInputs;
    room.taskState.organization.steeringEventIds = [correction.id];
    room.taskState.organization.materialEventIds = [material.id];
    const packed = prepareWorkContext(store, room, { throughEventId: material.id, requestEventId: followup.id });
    const compacted = readPacket(packed.prompt);
    for (const required of [followup.id, correction.id, material.id]) {
      assert(compacted.sources.some(item => item.eventId === required), "Current input and correction must precede older explicit references");
    }
    assert.equal(compacted.sources.find(item => item.eventId === material.id)?.references?.diffReview?.head, "selected-head");
    assert(packed.delivery.inputBytes <= 25 * 1024);
    console.log("V9 cutoff replay passed: original constraints at go, no future decisions/trees/conflicts, exact attempt receipt and acceptance-revision evidence.");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

await verify();
