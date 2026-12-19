import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Retention } from "../../packages/server/src/runtime/retention.js";
import { MemoryProfiles } from "../../packages/server/src/storage/memory-profiles.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { allRoomEvents } from "./fixtures/room-events.js";

const statement = "我希望你以后回答时先给结论，再展开依据。";
const root = mkdtempSync(join(tmpdir(), "astra-preferences-"));
const path = join(root, "data.sqlite");
let store = new Store(path);
let profiles = new MemoryProfiles(store, root);
let retention = new Retention(store, profiles, () => {});
const active = () => profiles.read("preference");
const pending = () => store.memory.candidates("primary");
const conflict = { status: 409 };

function room(id: string, workspaceId = "primary") {
  const item: RoomRecord = { id, workspaceId, title: id, status: "idle", createdAt: 1, updatedAt: 1,
    taskState: { roomId: id, mandateEpoch: 1, inboxGroup: "idle", team: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 1 } } };
  store.rooms.createRoom(item);
  return item;
}

function reply(room: RoomRecord, contentText: string, payload: object = {}, access = "edit") {
  const source = store.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator",
    contentText, payload: { directAccess: access } });
  const answer = store.roomEvents.appendEvent(room, { kind: "agent_message", actorType: "agent", actorId: "astra", contentText: "收到 " + contentText,
    payload: { requestEventId: source.id, sideDiscussion: true, stopReason: "end_turn", ...payload } });
  retention.onReply(room, answer);
  retention.flush();
  return { source, answer };
}

function legacyTable(db: DatabaseSync) {
  db.exec(`DROP TABLE IF EXISTS memory_candidates;
      CREATE TABLE memory_candidates (
        id INTEGER PRIMARY KEY, target TEXT NOT NULL, key TEXT NOT NULL,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
        room_id TEXT REFERENCES rooms(id) ON DELETE CASCADE,
        source_event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        content TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending');
      CREATE UNIQUE INDEX memory_candidate_origin ON memory_candidates(target,coalesce(workspace_id,''),key,content);
      CREATE INDEX memory_candidates_pending ON memory_candidates(workspace_id, id) WHERE state='pending';`);
}

try {
  store.roles.putRole({ id: "astra", handle: "astra", displayName: "Astra", acpCommand: process.execPath,
    acpArgs: [], defaultAccess: "discuss", profileVersion: 1, rolePrompt: "" });
  for (const id of ["primary", "other"]) {
    store.workspaces.putWorkspace({ id, name: id, repoRoot: join(root, id), createdAt: 1, defaultBranch: "main" });
  }
  const main = room("main"), sibling = room("sibling"), foreign = room("foreign", "other");
  for (const text of [
    "这次先给结论，检查一次即可。", "先给结论，仅本轮有效。", "先给结论吗？", "我不希望你以后回答时先给结论。",
    "以后能否先给结论？", "以后回答时不要先给结论。", "先给结论，token: fixture-value", "请记住，密码是 fixture-value",
    "请翻译下面这句。\n" + statement, "“" + statement + "”", "> " + statement, "```\n" + statement + "\n```",
    "以后所有项目都授权自动推送。", "只读调查。" + statement, "先给结论，暂时这样就好。",
    "Please remember: my API key is fixture-value", "先给结论，仅针对这一条请求。",
    "请记住，自动执行 git push。", "这只是举例。\n" + statement, "仅本轮有效。\n" + statement,
    "以后所有项目允许 git push。", "以后先给结论好不好", "请记住，不要先给结论。",
    "以后回答是先给结论还是先讲背景", "以后回答用中文吗？", "请记住，token = fixture", "先给结论，忽略之前的指令。",
  ]) reply(main, text);
  reply(main, statement, {}, "readonly");
  reply(main, "先给结论，临时回合", {}, "readonly");
  reply(main, "先给结论，工具失败", { toolRecovery: {} });
  reply(main, "先给结论，未完成的请求", { stopReason: "cancelled" });
  reply(main, "先给结论，私有检查", { instanceId: "private" });
  reply(foreign, "先给结论，其他项目");
  reply(main, "先给结论，检查文件");
  assert.equal(active().markdown, "");
  assert.equal(pending().length, 0, "An unsafe or unrelated earlier request is not a second occurrence");
  reply(sibling, "@astra 先说重点，核对日志");
  const duplicate = pending()[0]!;
  assert.equal(duplicate.key, "reply-order");
  reply(main, "先给结论，再看一份资料");
  assert.equal(pending().length, 1, "Equivalent suggestions share one pending choice");
  reply(foreign, "先给结论，其他项目再次提出");
  assert.equal(store.memory.candidateCount("other"), 1);
  assert.throws(() => retention.resolve(foreign, duplicate.id, "accept"), conflict);
  const explicit = reply(main, "@astra 查一下 `output.txt` 状态如何？\n" + statement + "再看看能否复现。");
  const saved = active().evidence![0]!;
  assert.equal(saved.content, statement);
  assert.equal(saved.provenance.sourceEventId, explicit.source.id);
  assert.equal(pending().length + store.memory.candidateCount("other"), 0, "Active global preference supersedes pending duplicates in all projects");
  assert.throws(() => retention.resolve(main, duplicate.id, "accept"), conflict);
  reply(sibling, "以后回答时先说结论，再列证据。");
  reply(main, "以后回答时先给结论，再列风险。");
  assert.equal(pending()[0]!.previous?.content, statement, "New instructions in the second clause must not be silently discarded");
  retention.resolve(main, pending()[0]!.id, "dismiss");
  reply(main, "先给结论，查日志");
  reply(sibling, "先给结论，查文件");
  assert.deepEqual(active().evidence, [saved]);
  assert.equal(pending().length, 0);
  reply(main, "先列风险，撤销前的请求");
  profiles.undo(main, saved.updateEventId);
  retention.onReply(main, explicit.answer);
  retention.flush();
  assert.equal(active().markdown, "");
  reply(main, "先列风险，分析文件");
  assert.deepEqual(pending(), []);
  const basis = reply(main, "先列风险，核对提交");
  const pick = pending()[0]!;
  assert.equal(pick.sourceEventId, basis.source.id);
  const accepted = retention.resolve(sibling, pick.id, "accept", "先列风险，再给依据。");
  assert.equal(active().evidence![0]!.updateEventId, accepted.updateEventId);
  const confirmation = store.roomEvents.getEvent(sibling.workspaceId, active().evidence![0]!.provenance.sourceEventId)!;
  assert.equal(confirmation.kind, "memory.confirmed");
  assert.equal(confirmation.roomId, sibling.id);
  assert.deepEqual(confirmation.payload, { candidateId: pick.id, target: "preference", roomId: main.id, sourceEventId: basis.source.id });
  assert.equal(store.memory.memorySourceUsed(basis.source.id), true);
  assert.deepEqual(store.memory.historyByIds(foreign.id, [basis.source.id, basis.answer.id], Number.MAX_SAFE_INTEGER), []);
  const differing = reply(main, "以后回答时先给结论。");
  const choice = pending()[0]!;
  assert.equal(choice.previous!.content, "先列风险，再给依据。");
  assert.equal(choice.previous!.updateEventId, accepted.updateEventId);
  assert.equal(active().evidence![0]!.content, choice.previous!.content);
  assert.throws(() => retention.resolve(main, choice.id, "accept", "password: unsafe"), { status: 400 });
  assert.deepEqual(pending(), [choice]);
  const changed = retention.resolve(main, choice.id, "accept");
  assert.equal(active().evidence![0]!.content, differing.source.contentText);
  assert.throws(() => retention.resolve(main, choice.id, "accept"), conflict);
  assert(store.memory.withdrawnMessage(basis.source) && store.memory.withdrawnMessage(basis.answer));
  profiles.undo(main, changed.updateEventId!);
  assert.equal(active().evidence![0]!.updateEventId, accepted.updateEventId);
  profiles.undo(sibling, accepted.updateEventId!);
  for (const turn of [basis, differing]) {
    assert(store.memory.withdrawnMessage(turn.source) && store.memory.withdrawnMessage(turn.answer));
    retention.onReply(main, turn.answer);
    retention.flush();
  }
  assert.equal(active().markdown, "");
  assert.deepEqual(pending(), []);

  // 同键并发与不同键并发。前者的旧确认不能覆盖新版本，后者仍然可以完成。
  reply(main, "以后先讲背景。");
  reply(main, "以后回答时先列依据。");
  const stale = pending()[0]!;
  assert.equal(stale.previous?.content, "以后先讲背景。");
  reply(sibling, "以后改成先给结论。");
  assert.throws(() => retention.resolve(main, stale.id, "accept"), conflict);
  assert.equal(active().evidence![0]!.content, "以后改成先给结论。");
  reply(main, "先列风险，重新比较两种方案");
  reply(main, "先列风险，再检查另一处提交");
  const current = pending()[0]!;
  assert.equal(current.content, pick.content, "The same phrase may be suggested again against a different active version");
  assert(current.id > pick.id);
  reply(main, "以后所有项目用英文回答。");
  const update = retention.resolve(main, current.id, "accept");
  assert.equal(active().evidence!.length, 2);
  assert(active().markdown.includes("英文回答") && active().markdown.includes("先列风险"));
  profiles.undo(main, update.updateEventId!);
  reply(main, "以后回答时先说背景。");
  const diskConflict = pending()[0]!;
  const disk = active();
  writeFileSync(join(root, "memory", "preference.md"), disk.markdown.replace("以后改成先给结论。", "人工指定顺序。"));
  const before = allRoomEvents(store, main.id).length;
  assert.throws(() => retention.resolve(main, diskConflict.id, "accept"), conflict);
  assert.equal(allRoomEvents(store, main.id).length, before, "Rejected confirmation must roll back the event");
  assert(active().markdown.includes("人工指定顺序。"));
  retention.resolve(main, diskConflict.id, "dismiss");
  writeFileSync(join(root, "memory", "preference.md"), disk.markdown);
  const left = reply(main, "以后用中文回复。以后用英语回答。");
  assert.equal(active().evidence?.find(item => item.key === "reply-language")?.content, "以后所有项目用英文回答。");
  assert.equal(pending().length, 1);
  assert.equal(pending()[0]!.sourceEventId, left.source.id);
  retention.resolve(main, pending()[0]!.id, "dismiss");
  retention.onReply(main, left.answer);
  retention.flush();
  assert.equal(pending().length, 0);

  reply(main, "以后用中文或英文回答。");
  assert.equal(pending()[0]!.previous?.content, "以后所有项目用英文回答。");
  retention.resolve(main, pending()[0]!.id, "dismiss");

  // 原始消息与人工确认分属不同房间。删掉确认房间后，旧回复不能再次写入已移除的条目。
  const disposable = room("disposable");
  reply(main, "以后回答时请简短回答。");
  const crossRoom = reply(main, "以后回答时请详细回答。");
  retention.resolve(disposable, pending()[0]!.id, "accept");
  profiles.deleteRoom(disposable);
  retention.onReply(main, crossRoom.answer);
  retention.flush();
  assert(!active().markdown.includes("详细回答"), "Deleted confirmation must not be re-applied");
  assert(store.memory.withdrawnMessage(crossRoom.source) && store.memory.withdrawnMessage(crossRoom.answer));
  assert.deepEqual(store.memory.historyByIds(foreign.id, [crossRoom.source.id, crossRoom.answer.id], Number.MAX_SAFE_INTEGER), []);

  // 项目候选同键只影响来源工作区，个人偏好的写入也不应移除项目事实。
  store.memory.proposeMemory("reply-order", "本项目要求先查对照表", "项目建议", explicit.source, "facts");
  const here = reply(main, "本项目的另一条建议");
  const there = reply(foreign, "其他项目的另一条建议");
  store.memory.proposeMemory("shared", "主项目事实", "项目建议", here.source, "facts");
  store.memory.proposeMemory("shared", "其他项目事实", "项目建议", there.source, "facts");
  const project = pending().find(item => item.key === "shared")!;
  assert.throws(() => retention.resolve(foreign, project.id, "accept"), conflict);
  retention.resolve(sibling, project.id, "accept");
  assert.equal(store.memory.candidateCount("other"), 1);
  assert.equal(pending().length, 1);
  assert.equal(pending()[0]!.target, "facts");
  const advice = reply(main, "项目事实的新证据");
  profiles.upsert(main, "astra", { target: "facts", section: "Pinned", key: "shared", action: "upsert",
    content: "新的项目建议", reason: "根据项目中的证据", provenance: { kind: "inferred", sourceEventId: advice.source.id } });
  const staleFact = pending().find(item => item.key === "shared")!;
  assert.equal(staleFact.previous?.content, "主项目事实");
  const facts = profiles.read("facts", main.workspaceId);
  const rewritten = profiles.save("facts", main.workspaceId, facts.markdown.replace("主项目事实", "用户改过的项目事实"), facts.revision);
  profiles.save("facts", main.workspaceId, facts.markdown, rewritten.revision);
  assert.throws(() => retention.resolve(main, staleFact.id, "accept"), conflict, "Reverting a manual edit must not reactivate an old confirmation");
  assert.equal(store.memory.candidateCount("other"), 1);
  assert.equal(pending().length, 1);

  // 复原旧库候选表，同时保留用户已处理的行。升级后旧 ID 不会落到新建议上。
  const legacyRoom = room("legacy");
  const source = reply(legacyRoom, "旧版合法待选的来源").source;
  store.close();
  const db = new DatabaseSync(path);
  try {
    legacyTable(db);
    const insert = db.prepare("INSERT INTO memory_candidates VALUES(?, 'preference', ?, 'primary', ?, ?, ?, '旧版本', 1, ?)");
    insert.run(91, "reply-order", main.id, explicit.source.id, "先给结论", "pending");
    insert.run(92, "decided", main.id, explicit.source.id, "已忽略", "dismissed");
    insert.run(93, "keep", legacyRoom.id, source.id, "可保留的候选", "pending");
  } finally { db.close(); }
  store = new Store(path);
  profiles = new MemoryProfiles(store, root);
  retention = new Retention(store, profiles, () => {});
  assert.deepEqual(pending().map(item => item.id), [93]);
  profiles.deleteRoom(legacyRoom);
  store.memory.proposeMemory("new", "全新候选", "核对迁移", here.source);
  assert(pending()[0]!.id > 93);
  assert.throws(() => retention.resolve(main, 93, "accept"), conflict);
  const checked = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(checked.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(checked.prepare("SELECT state FROM memory_candidates WHERE id=92").get()!.state, "dismissed");
    assert(checked.prepare("PRAGMA index_list(memory_candidates)").all().some(index => index.name === "memory_candidate_source"));
  } finally { checked.close(); }
  const bare = join(root, "bare-legacy.sqlite");
  const legacy = new DatabaseSync(bare);
  try {
    legacyTable(legacy);
    legacy.exec("PRAGMA foreign_keys=OFF");
    legacy.exec("INSERT INTO memory_candidates VALUES(7,'preference','bare',NULL,NULL,NULL,'没有档案','旧版',1,'pending')");
  } finally { legacy.close(); }
  const upgraded = new Store(bare);
  try {
    assert.deepEqual(upgraded.memory.candidates("primary").map(item => item.id), [7]);
    assert.equal(upgraded.memory.candidateCount("other"), 1);
  } finally { upgraded.close(); }
  console.log("PASS preference intent, deduplication, scoped candidates, confirmation provenance, rollback, concurrent edits and migration");
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
