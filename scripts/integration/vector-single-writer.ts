import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Recall } from "../../packages/server/src/runtime/recall.js";
import type { VectorCandidate } from "../../packages/server/src/storage/memory-store.js";
import { MemoryProfiles } from "../../packages/server/src/storage/memory-profiles.js";
import { Store, type RoomRecord } from "../../packages/server/src/storage/store.js";

// 固定测试向量只验证主连接校验与落库边界，不加载模型，也不验证相关性。
const vector = (seed: number) => Float32Array.from([seed, -seed, seed / 2, 0.25]);
const candidate = (kind: VectorCandidate["kind"], sourceId: number, text: string, seed = sourceId): VectorCandidate => ({
  kind, sourceId, model: "fixed-vector-test-v1", digest: createHash("sha256").update(text).digest("hex"),
  dimensions: 4, embedding: vector(seed),
});
const itemText = (title: string, rawText: string) => `${title}\n${rawText}`;

type VectorRow = { model: string; digest: string; dimensions: number; embedding: Uint8Array };
function readVector(dbPath: string, kind: VectorCandidate["kind"], sourceId: number) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT model,digest,dimensions,embedding FROM memory_vectors WHERE kind=? AND source_id=?")
      .get(kind, sourceId) as VectorRow | undefined;
  } finally { db.close(); }
}
function readMemoryItem(dbPath: string, docId: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT id,title,raw_text AS rawText FROM memory_items WHERE doc_id=? ORDER BY id LIMIT 1")
      .get(docId) as { id: number; title: string; rawText: string } | undefined;
  } finally { db.close(); }
}
function assertStored(dbPath: string, value: VectorCandidate) {
  const row = readVector(dbPath, value.kind, value.sourceId);
  assert(row, `missing vector ${value.kind}:${value.sourceId}`);
  assert.equal(row.model, value.model);
  assert.equal(row.digest, value.digest);
  assert.equal(row.dimensions, value.dimensions);
  assert.deepEqual(Buffer.from(row.embedding),
    Buffer.from(value.embedding.buffer, value.embedding.byteOffset, value.embedding.byteLength));
}

async function verify() {
  const root = await mkdtemp(join(tmpdir(), "vector-single-writer-"));
  const data = join(root, "data");
  await mkdir(data, { recursive: true });
  const dbPath = join(data, "data.sqlite");
  const previousModelDir = process.env.MYHARNESS_EMBEDDING_DIR;
  delete process.env.MYHARNESS_EMBEDDING_DIR;
  let db: Store | undefined;
  try {
    const store = db = new Store(dbPath);
    const workspaceId = "vector-workspace";
    const roomId = "vector-room";
    const now = Date.now();
    const room: RoomRecord = { id: roomId, workspaceId, title: "向量单写者", status: "idle", createdAt: now, updatedAt: now,
      taskState: { roomId, mandateEpoch: 0, inboxGroup: "idle" } };
    store.workspaces.putWorkspace({ id: workspaceId, name: "Vector", repoRoot: join(root, "repo"), defaultBranch: "main", createdAt: now });
    store.rooms.createRoom(room);

    const itemId = store.memory.indexMemory({ workspaceId, roomId, sourceKind: "conclusion", title: "合法条目", rawText: "固定向量合法写入" });
    const itemCandidate = candidate("item", itemId, itemText("合法条目", "固定向量合法写入"));
    assert.deepEqual(store.memory.storeVectors([itemCandidate]), { accepted: 1, rejected: 0 });
    assertStored(dbPath, itemCandidate);

    const secretText = "密码是 synthetic-secret";
    const secretId = store.memory.indexMemory({ workspaceId, roomId, sourceKind: "conclusion", title: "敏感条目", rawText: secretText });
    const secretCandidate = candidate("item", secretId, itemText("敏感条目", secretText));
    assert.deepEqual(store.memory.storeVectors([secretCandidate]), { accepted: 0, rejected: 1 });
    assert.equal(readVector(dbPath, "item", secretId), undefined);

    const updateSource = store.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "更新来源" });
    const updateId = store.memory.indexMemory({ workspaceId, roomId, sourceEventId: updateSource.id, sourceKind: "conclusion", title: "更新条目", rawText: "旧正文" });
    const staleUpdate = candidate("item", updateId, itemText("更新条目", "旧正文"));
    assert.deepEqual(store.memory.storeVectors([staleUpdate]), { accepted: 1, rejected: 0 });
    assertStored(dbPath, staleUpdate);
    const updatedId = store.memory.indexMemory({ workspaceId, roomId, sourceEventId: updateSource.id, sourceKind: "conclusion", title: "更新条目", rawText: "新正文" });
    assert.equal(updatedId, updateId);
    assert.equal(readVector(dbPath, "item", updateId), undefined);
    assert.deepEqual(store.memory.storeVectors([staleUpdate]), { accepted: 0, rejected: 1 });
    assert.equal(readVector(dbPath, "item", updateId), undefined);
    const freshUpdate = candidate("item", updateId, itemText("更新条目", "新正文"));
    assert.deepEqual(store.memory.storeVectors([freshUpdate]), { accepted: 1, rejected: 0 });
    assertStored(dbPath, freshUpdate);

    const deleteSource = store.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "删除来源" });
    const deleteId = store.memory.indexMemory({ workspaceId, roomId, sourceEventId: deleteSource.id, sourceKind: "conclusion", title: "删除条目", rawText: "删除前正文" });
    const staleDelete = candidate("item", deleteId, itemText("删除条目", "删除前正文"));
    assert.deepEqual(store.memory.storeVectors([staleDelete]), { accepted: 1, rejected: 0 });
    assertStored(dbPath, staleDelete);
    assert.equal(store.memory.deleteMemoryItem({ workspaceId, roomId }, deleteId), true);
    assert.equal(readVector(dbPath, "item", deleteId), undefined);
    assert.deepEqual(store.memory.storeVectors([staleDelete]), { accepted: 0, rejected: 1 });
    assert.equal(readVector(dbPath, "item", deleteId), undefined);

    const quote = "以后所有项目先给结论。";
    const revokedEvent = store.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: quote });
    const eventCandidate = candidate("event", revokedEvent.id, quote);
    assert.deepEqual(store.memory.storeVectors([eventCandidate]), { accepted: 1, rejected: 0 });
    assertStored(dbPath, eventCandidate);

    const profiles = new MemoryProfiles(store, data);
    const updated = profiles.upsert(room, "astra", { target: "preference", key: "vector-revoke", action: "upsert",
      section: "偏好", content: quote, reason: "固定测试来源", provenance: { kind: "explicit", quote, sourceEventId: revokedEvent.id } });
    assert(updated.event);
    assert.equal(readVector(dbPath, "event", revokedEvent.id), undefined);
    assert.deepEqual(store.memory.storeVectors([eventCandidate]), { accepted: 0, rejected: 1 });
    assert.equal(readVector(dbPath, "event", revokedEvent.id), undefined);

    const profile = profiles.read("preference");
    assert(profile.docId);
    const profileItem = readMemoryItem(dbPath, profile.docId);
    assert(profileItem);
    const profileCandidate = candidate("item", profileItem.id, itemText(profileItem.title, profileItem.rawText));
    assert.deepEqual(store.memory.storeVectors([profileCandidate]), { accepted: 1, rejected: 0 });
    assertStored(dbPath, profileCandidate);

    profiles.undo(room, updated.event.id);
    assert.equal(readVector(dbPath, "item", profileItem.id), undefined);
    assert.deepEqual(store.memory.storeVectors([profileCandidate]), { accepted: 0, rejected: 1 });
    assert.equal(readVector(dbPath, "item", profileItem.id), undefined);

    const fallbackPhrase = "离线检索回退标记";
    const fallbackId = store.memory.indexMemory({ workspaceId, roomId, sourceKind: "conclusion", title: "回退条目", rawText: fallbackPhrase });
    const recall = new Recall(store, data);
    try {
      assert.equal(recall.state, "off");
      const hits = await recall.search({ workspaceId, roomId }, fallbackPhrase, "all", 10);
      assert(hits.some(hit => hit.id === fallbackId));
      assert.equal(recall.semanticQueries, 0);
    } finally { await recall.close(); }

    const check = new DatabaseSync(dbPath, { readOnly: true });
    try { assert.deepEqual(check.prepare("PRAGMA foreign_key_check").all(), []); } finally { check.close(); }
    console.log("PASS vector single-writer storage validation (fixed vectors only; no model/relevance claims) and no-model FTS fallback");
  } finally {
    db?.close();
    if (previousModelDir === undefined) delete process.env.MYHARNESS_EMBEDDING_DIR;
    else process.env.MYHARNESS_EMBEDDING_DIR = previousModelDir;
    await rm(root, { recursive: true, force: true });
  }
}

await verify();
