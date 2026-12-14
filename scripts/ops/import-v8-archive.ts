import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sensitive } from "../../packages/server/src/storage/memory-safety.js";
import { buildSearchMatch, indexSearchText } from "../../packages/server/src/storage/memory-tokenizer.js";

/**
 * 从指定 V8 SQLite 只读库生成独立的公开对话历史索引。
 *
 * 不写入 myHarness 主库，不注册工作区，不创建可执行会话，也不读取任务状态、
 * 凭据、模型状态或角色配置。只收录操作者消息、公开回复和公开简报；跳过进度、
 * 旁聊、内部记录、审批/回执载荷和敏感文本。重复执行按事件 ID 与内容哈希去重。
 *
 * 用法：
 *   tsx scripts/ops/import-v8-archive.ts --source <v8.sqlite> --output <archive.sqlite>
 *   tsx scripts/ops/import-v8-archive.ts --archive <archive.sqlite> --query <text>
 */
function argument(name: string): string | undefined {
  const index = process.argv.indexOf("--" + name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const sourcePath = argument("source");
const outputPath = argument("output");
const archivePath = argument("archive") ?? outputPath;
const query = argument("query");
const manifestPath = argument("manifest");

if (query) {
  if (!archivePath) throw new Error("--archive is required with --query");
  const archive = new DatabaseSync(resolve(archivePath), { readOnly: true });
  try {
    const match = buildSearchMatch(query);
    const rows = match ? archive.prepare(`SELECT m.room_id AS roomId, r.title, m.actor_type AS actorType, m.created_at AS createdAt,
      substr(m.content, 1, 400) AS snippet
      FROM archive_search JOIN archive_messages AS m ON m.id = archive_search.rowid
      JOIN archive_rooms AS r ON r.room_id = m.room_id
      WHERE archive_search MATCH ? ORDER BY rank LIMIT 20`).all(match) as Array<Record<string, unknown>>
      : archive.prepare(`SELECT m.room_id AS roomId, r.title, m.actor_type AS actorType, m.created_at AS createdAt,
        substr(m.content, 1, 400) AS snippet FROM archive_messages AS m JOIN archive_rooms AS r ON r.room_id = m.room_id
        WHERE m.content LIKE ? ORDER BY m.created_at DESC LIMIT 20`).all(`%${query}%`) as Array<Record<string, unknown>>;
    console.log(JSON.stringify({ query, hits: rows }, null, 2));
  } finally {
    archive.close();
  }
  process.exit(0);
}

if (!sourcePath) {
  console.error("Usage: tsx scripts/ops/import-v8-archive.ts --source <v8.sqlite> [--output <archive.sqlite>] [--manifest <json>]\n" +
    "       tsx scripts/ops/import-v8-archive.ts --archive <archive.sqlite> --query <text>");
  process.exit(2);
}

interface EventRow { id: number; kind: string; actorType: string; content: string; createdAt: number; payloadJson: string | null }
interface RoomRow { id: string; title: string; createdAt: number }
interface PlannedMessage { eventId: number; actorType: string; content: string; createdAt: number; contentHash: string }

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const unsafePayload = /(?:approval|authorization|receipt|credential|token|secret|cardId|instanceId|nodeId|withdraw|revoke|supersede|undo)/iu;

function publicEvents(source: DatabaseSync, roomId: string): EventRow[] {
  return source.prepare(`SELECT id, kind, actor_type AS actorType, content_text AS content, created_at AS createdAt,
    payload_json AS payloadJson FROM events
    WHERE room_id = ? AND content_text IS NOT NULL AND length(trim(content_text)) > 0
      AND json_extract(payload_json, '$.instanceId') IS NULL
      AND json_extract(payload_json, '$.nodeId') IS NULL
      AND (payload_json IS NULL OR (payload_json NOT LIKE '%"withdrawn"%' AND payload_json NOT LIKE '%"revoked"%'
        AND payload_json NOT LIKE '%"superseded"%' AND payload_json NOT LIKE '%"undo"%'))
      AND (
        kind = 'human_message'
        OR kind = 'answer'
        OR kind = 'briefing' AND coalesce(json_extract(payload_json, '$.audience'), '') <> 'progress'
        OR kind = 'agent_message'
          AND coalesce(json_extract(payload_json, '$.audience'), '') NOT IN ('progress', 'internal')
          AND coalesce(json_extract(payload_json, '$.sideDiscussion'), 0) = 0
          AND coalesce(json_extract(payload_json, '$.externalHistory'), 0) = 0
      )
    ORDER BY id`).all(roomId) as unknown as EventRow[];
}

function sanitized(row: EventRow): boolean {
  if (sensitive(row.content)) return false;
  if (!row.payloadJson) return true;
  try {
    const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
    return !Object.keys(payload).some(key => unsafePayload.test(key));
  } catch {
    return false;
  }
}

const source = new DatabaseSync(resolve(sourcePath), { readOnly: true });
try {
  const tables = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String((row as { name: unknown }).name)));
  for (const required of ["rooms", "events"]) if (!tables.has(required)) throw new Error(`Source is missing ${required}`);
  const rooms = source.prepare("SELECT id, title, created_at AS createdAt FROM rooms ORDER BY created_at, id").all() as unknown as RoomRow[];
  const plans = rooms.flatMap((room) => {
    if (sensitive(room.title)) return [];
    const messages: PlannedMessage[] = publicEvents(source, room.id).filter(sanitized).map((row) => ({
      eventId: row.id, actorType: row.actorType, content: row.content.trim(), createdAt: row.createdAt,
      contentHash: hash(row.content.trim()),
    }));
    return messages.length ? [{ room, messages }] : [];
  });
  const summary = {
    source: resolve(sourcePath), archive: outputPath ? resolve(outputPath) : undefined,
    rooms: plans.length, messages: plans.reduce((total, plan) => total + plan.messages.length, 0),
    bytes: plans.reduce((total, plan) => total + plan.messages.reduce((sum, message) => sum + Buffer.byteLength(message.content), 0), 0),
    entries: plans.map((plan) => ({ roomId: plan.room.id, title: plan.room.title, messages: plan.messages.length })),
  };
  if (!outputPath) {
    console.log(JSON.stringify({ ...summary, dryRun: true }, null, 2));
  } else {
    const output = resolve(outputPath);
    if (output === resolve(sourcePath)) throw new Error("Output must differ from the read-only source");
    if (manifestPath && (resolve(manifestPath) === resolve(sourcePath) || resolve(manifestPath) === output)) {
      throw new Error("Manifest must differ from the source and archive index");
    }
    await mkdir(dirname(output), { recursive: true });
    const archive = new DatabaseSync(output);
    try {
      archive.exec(`PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS archive_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS archive_rooms (
          room_id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL,
          source_path TEXT NOT NULL, content_hash TEXT NOT NULL, imported_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS archive_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, event_id INTEGER NOT NULL,
          actor_type TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL,
          content_hash TEXT NOT NULL, UNIQUE (room_id, event_id)
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS archive_search USING fts5(content, indexed, tokenize='unicode61');`);
      const ftsSql = archive.prepare("SELECT sql FROM sqlite_master WHERE name = 'archive_search'").get() as { sql?: string } | undefined;
      if (ftsSql?.sql && !/indexed/u.test(ftsSql.sql)) {
        archive.exec(`DROP TABLE archive_search;
          CREATE VIRTUAL TABLE archive_search USING fts5(content, indexed, tokenize='unicode61');`);
        const rows = archive.prepare("SELECT id, content FROM archive_messages").all() as Array<{ id: number; content: string }>;
        const rebuild = archive.prepare("INSERT INTO archive_search (rowid, content, indexed) VALUES (?, ?, ?)");
        for (const row of rows) rebuild.run(row.id, row.content, indexSearchText(row.content));
      }
      const sourceMeta = archive.prepare("INSERT INTO archive_meta (key, value) VALUES ('source', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
      sourceMeta.run(resolve(sourcePath));
      archive.prepare("INSERT INTO archive_meta (key, value) VALUES ('sanitizer', 'public-dialogue-v1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
      const insertRoom = archive.prepare(`INSERT INTO archive_rooms (room_id, title, created_at, source_path, content_hash, imported_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (room_id) DO UPDATE SET title = excluded.title,
          content_hash = excluded.content_hash, imported_at = excluded.imported_at`);
      const insertMessage = archive.prepare(`INSERT OR IGNORE INTO archive_messages
        (room_id, event_id, actor_type, content, created_at, content_hash) VALUES (?, ?, ?, ?, ?, ?)`);
      const insertSearch = archive.prepare("INSERT INTO archive_search (rowid, content, indexed) VALUES (?, ?, ?)");
      const now = Date.now();
      const results = plans.map((plan) => {
        const roomHash = hash(JSON.stringify(plan.messages.map(({ eventId, contentHash }) => [eventId, contentHash])));
        insertRoom.run(plan.room.id, plan.room.title, plan.room.createdAt,
          `v8-archive://${basename(resolve(sourcePath))}/rooms/${plan.room.id}`, roomHash, now);
        let added = 0;
        for (const message of plan.messages) {
          const result = insertMessage.run(plan.room.id, message.eventId, message.actorType, message.content, message.createdAt, message.contentHash);
          if (result.changes) {
            insertSearch.run(result.lastInsertRowid, message.content, indexSearchText(message.content));
            added++;
          }
        }
        return { roomId: plan.room.id, title: plan.room.title, added, total: plan.messages.length };
      });
      const manifest = { ...summary, indexedAt: now, results };
      if (manifestPath) await writeFile(resolve(manifestPath), JSON.stringify(manifest, null, 2) + "\n", "utf8");
      console.log(JSON.stringify(manifest, null, 2));
    } finally {
      archive.close();
    }
  }
} finally {
  source.close();
}
