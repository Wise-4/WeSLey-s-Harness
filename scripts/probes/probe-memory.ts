import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

function tokenizeForMemory(text: string) {
  const runs = text.toLowerCase().match(/\p{Script=Han}+|[a-z0-9_$]+/gu) ?? [];
  return runs.map((run) => {
    const chars = [...run];
    if (chars.length === 1 || !/\p{Script=Han}/u.test(run)) {
      return { indexed: run, match: `"${run}"` };
    }

    const bigrams = chars.slice(1).map((_, index) => chars.slice(index, index + 2).join(""));
    // Ordered bigrams use an FTS phrase so longer queries still require adjacency.
    return {
      indexed: [...chars, ...bigrams].join(" "),
      match: `"${bigrams.join(" ")}"`,
    };
  });
}

const db = new DatabaseSync(":memory:");
try {
  db.exec(`
    CREATE TABLE memory_items (
      id INTEGER PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      source_event_id INTEGER NOT NULL,
      raw_text TEXT NOT NULL,
      indexed_text TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE memory_fts USING fts5(
      indexed_text, content='memory_items', content_rowid='id', tokenize='unicode61'
    );
  `);

  const insertItem = db.prepare(`
    INSERT INTO memory_items (workspace_id, room_id, source_event_id, raw_text, indexed_text)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare("INSERT INTO memory_fts (rowid, indexed_text) VALUES (?, ?)");
  function insert(workspaceId: string, roomId: string, eventId: number, rawText: string) {
    const indexedText = tokenizeForMemory(rawText).map(({ indexed }) => indexed).join(" ");
    const result = insertItem.run(workspaceId, roomId, eventId, rawText, indexedText);
    insertFts.run(result.lastInsertRowid, indexedText);
  }

  const searchItems = db.prepare(`
    SELECT item.room_id, item.source_event_id
    FROM memory_fts
    JOIN memory_items AS item ON item.id = memory_fts.rowid
    WHERE memory_fts MATCH ? AND item.workspace_id = ?
    ORDER BY item.id
  `);
  function search(workspaceId: string, query: string) {
    const match = tokenizeForMemory(query).map((token) => token.match).join(" AND ");
    if (!match) return [];
    return searchItems.all(match, workspaceId).map(({ room_id, source_event_id }) => (
      [room_id, source_event_id]
    ));
  }

  const rawText = "导出空表时会报错，函数 exportEmptySheet 返回 null";
  insert("workspace-a", "room-a", 101, rawText);
  insert("workspace-b", "room-b", 202, `${rawText}，另有 betaOnlyMarker`);
  insert("workspace-a", "room-a-decoy", 303, "空纸和表格，冒号和号角，函数 exportFullSheet");

  const positiveQueries = ["导", "空表", "导出", "出空表", "exportEmptySheet", "EXPORTEMPTYSHEET"];
  for (const query of positiveQueries) {
    assert.deepEqual(search("workspace-a", query), [["room-a", 101]], query);
    assert.deepEqual(search("workspace-b", query), [["room-b", 202]], query);
    assert.deepEqual(search("workspace-missing", query), [], query);
  }
  assert.deepEqual(search("workspace-b", "betaOnlyMarker"), [["room-b", 202]]);
  assert.deepEqual(search("workspace-a", "betaOnlyMarker"), []);
  assert.deepEqual(search("workspace-a", "冒号角"), []);
  assert.deepEqual(search("workspace-a", "？！"), []);

  const version = db.prepare("SELECT sqlite_version() AS version").get()?.version;
  console.log(`[memory] PASS SQLite ${version} FTS5: ${positiveQueries.join(", ")}`);
  console.log("[memory] PASS workspace isolation, source room/event, and nonadjacent terms");
} finally {
  db.close();
}
