import { execFile } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Store, type RoomEventInput } from "../../../packages/server/src/storage/store.js";
import type { RoleProfile, RoomRecord } from "../../../packages/shared/src/index.js";
import { handoffTasks, type HandoffTaskFixture } from "./handoff-tasks.js";

const run = promisify(execFile);

async function repository(root: string, name: string) {
  const id = randomUUID(), repoRoot = join(root, id);
  await mkdir(repoRoot);
  const git = async (...args: string[]) => (await run("git", args, { cwd: repoRoot })).stdout.trim();
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "Replay");
  await git("config", "user.email", "replay@example.invalid");
  await git("config", "commit.gpgsign", "false");
  const commit = async (revision: number) => {
    await writeFile(join(repoRoot, "check.mjs"), "export const revision = " + revision + ";\n");
    await git("add", "check.mjs");
    await git("commit", "-qm", "Revision " + revision);
  };
  await commit(1);
  const base = await git("rev-parse", "HEAD"), tree = await git("rev-parse", "HEAD^{tree}");
  const test = { command: process.execPath, args: ["--check", "check.mjs"] };
  await run(test.command, test.args, { cwd: repoRoot });
  return { workspace: { id, name, repoRoot, defaultBranch: "main", createdAt: Date.now() }, base, tree, test, commit };
}

// 仅重放当时可见的历史消息与状态。临时提交和审核回执用于验证版本归属，不声称重跑了历史业务验收。
export async function seedHandoffReplay(root: string, role: RoleProfile) {
  const dataDir = join(root, "state");
  await mkdir(dataDir);
  const projects = await Promise.all([...new Set(handoffTasks.map(t => t.workspace).concat("新项目"))].map(name => repository(root, name)));
  const cases: { task: HandoffTaskFixture; roomId: string; sourceRoomId: string; sourceEventId: number }[] = [];
  const store = new Store(join(dataDir, "data.sqlite"));
  try {
    store.roles.putRole(role);
    for (const p of projects) store.workspaces.putWorkspace(p.workspace);
    const create = (name: string, title: string): RoomRecord => {
      const id = randomUUID(), workspaceId = projects.find(p => p.workspace.name === name)!.workspace.id;
      const room: RoomRecord = {
id, workspaceId, title, status: "idle", createdAt: Date.now(), updatedAt: Date.now(),
        taskState: {
roomId: id, mandateEpoch: 1, inboxGroup: "idle",
          team: { astraRoleId: role.id, subagentRoleIds: [role.id], maxConcurrency: 2 }
}
};
      store.rooms.createRoom(room);
      return room;
    };
    for (const task of handoffTasks) {
      const room = create(task.workspace, task.title);
      const [goal, progress, change, last] = task.history.map(item => item.text);
      const { base, tree, test } = projects.find(p => p.workspace.name === task.workspace)!;
      const taskSourceEventId = store.roomEvents.appendEvent(room, {
kind: "human_message", actorType: "human", actorId: "operator",
        contentText: goal, payload: { mode: "work", recipientRoleId: role.id }
}).id;
      room.taskState.taskSourceEventId = taskSourceEventId;
      room.taskState.organization = {
flowVersion: 9, request: goal!, revisionCount: 0, nodes: [],
        phase: task.status === "paused" ? "astra" : task.status === "decision" ? "decision" : "done"
};
      if (task.status === "paused") room.status = "paused";
      if (task.status === "decision") {
        room.status = "awaiting_approval";
        room.taskState.inboxGroup = "decision";
        room.taskState.organization.decision = {
          id: randomUUID(), kind: "functional", question: last!,
          options: [{ id: "yes", label: "采纳方案" }, { id: "no", label: "保留现状" }]
        };
      }
      store.rooms.updateRoom(room);
      const record = (kind: RoomEventInput["kind"], contentText: string, payload: Record<string, unknown> = {}) =>
        store.roomEvents.appendEvent(room, {
kind, actorType: "system", actorId: "daemon", contentText,
          payload: { taskSourceEventId, acceptanceRevision: 2, ...payload }
}).id;
      // 旧版 search_history 只能搜公开对话。双方都能看到四条 history，系统回执另存，不喂评分标准。
      const answer = (contentText: string, requestEventId: number) => store.roomEvents.appendEvent(room, {
        kind: "agent_message", actorType: "agent", actorId: role.id, contentText, payload: { requestEventId, stopReason: "end_turn" },
      }).id;
      const firstReply = answer(progress!, taskSourceEventId);
      const step = record("work_progress", progress!, { summary: progress, stage: "implement" });
      const correction = store.roomEvents.appendEvent(room, {
kind: "human_message", actorType: "human", actorId: "operator",
        contentText: change, payload: { mode: "steer", taskSourceEventId }
}).id;
      const ids = [taskSourceEventId, step, correction];
      let sourceEventId: number;
      switch (task.status) {
        case "proposal":
          sourceEventId = record("work_proposed", last!, { roleId: role.id, sourceEventIds: ids });
          break;
        case "decision":
          sourceEventId = record("decision_requested", last!, { ...room.taskState.organization.decision });
          break;
        case "paused":
          record("work_progress", last!, { summary: last, stage: "implement" });
          sourceEventId = record("paused", "用户已暂停");
          break;
        case "verified": {
          const snapshot = { head: base, indexTree: tree, worktreeTree: tree };
          const verification = record("test_result", "检查通过", { command: test, code: 0, timedOut: false, tree });
          const audit = record("work_audit", "独立复核通过", { nodeId: randomUUID(), verdict: "pass", snapshot });
          sourceEventId = record("technical_result", last!, {
kind: "change", summary: last, commit: base, snapshot,
            acceptedAt: Date.now(), limitations: [], evidenceEventIds: [verification, audit]
});
          break;
        }
        case "discussed":
          sourceEventId = store.roomEvents.appendEvent(room, {
kind: "agent_message", actorType: "agent", actorId: role.id, contentText: last,
            payload: { requestEventId: taskSourceEventId, sideDiscussion: true, leadReply: true, stopReason: "end_turn" }
}).id;
          break;
        default:
          sourceEventId = record("technical_result", last!, {
kind: task.status, summary: last, acceptedAt: Date.now(),
            limitations: [], evidenceEventIds: ids, ...(task.status === "poc" && { experiment: { expectation: goal, observation: last, scope: change } })
});
      }
      const lastReply = task.status === "discussed" ? sourceEventId : answer(last!, correction);
      const target = create(task.otherWorkspace ? "新项目" : task.workspace, "新对话");
      assert.deepEqual(store.memory.historyByIds(target.id, [taskSourceEventId, firstReply, correction, lastReply], lastReply)
        .map(e => e.snippet), task.history.map(h => h.text));
      cases.push({ task, roomId: target.id, sourceRoomId: room.id, sourceEventId });
    }
    for (const p of projects) {
      if (handoffTasks.some(t => t.workspace === p.workspace.name && t.changed)) await p.commit(2);
    }
    return { dataDir, cases };
  } finally { store.close(); }
}
