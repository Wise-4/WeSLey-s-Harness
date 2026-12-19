import { createHash, randomUUID } from "node:crypto";
import { dialogueText, type KnowledgeDoc, type KnowledgeDocIndex, type MemoryCandidate, type MemoryContext,
  type MemoryProfileEvidence, type MemoryScopeFilter, type MemorySectionResult, type MemorySectionSelector,
  type RoomEvent, type ScopedMemoryHit } from "@myharness/shared";
import { decodeKnowledgeDoc, decodeKnowledgeIndex, decodeKnowledgeSource, decodeScopedMemory, indexResult, memoryOwner,
  memoryProfileDocPrefix, sectionResult, visibleMemory, type KnowledgeDocInput, type KnowledgeDocRow, type KnowledgeDocSource,
  type ScopedMemoryRow, type SectionIndexItem } from "./knowledge.js";
import { buildSearchMatch, indexSearchText } from "./memory-tokenizer.js";
import { preferenceKind, repeatedPreference, samePreference, sensitive, reusableHistory, unrecorded } from "./memory-safety.js";
import type { StoreDatabase } from "./store-database.js";
import type { MemoryItemInput, StoreHooks } from "./store-types.js";

const pendingCandidate = `state='pending' AND (workspace_id=? OR
  target='preference' AND workspace_id IS NULL AND room_id IS NULL AND source_event_id IS NULL)`;
const candidateColumns = `id,target,key,content,reason,created_at AS createdAt,
  room_id AS roomId,source_event_id AS sourceEventId,previous_json AS previousJson`;
type CandidateRow = MemoryCandidate & { previousJson: string | null };
function decodeCandidate({ roomId, sourceEventId, previousJson, ...item }: CandidateRow): MemoryCandidate {
  return { ...item, ...(roomId && { roomId, sourceEventId }),
    ...(previousJson && { previous: JSON.parse(previousJson) as MemoryCandidate["previous"] }) };
}

const memoryHitColumns = `item.id, item.room_id AS roomId, item.source_event_id AS sourceEventId,
  item.source_kind AS sourceKind, item.title, substr(item.raw_text, 1, 240) AS snippet, item.created_at AS createdAt`;
const scopedMemoryColumns = `${memoryHitColumns}, item.scope, item.doc_id AS docId, item.section_path AS sectionPath`;
const knowledgeDocColumns = `doc.id AS docId, doc.scope, doc.workspace_id AS workspaceId, doc.room_id AS roomId, doc.title,
  doc.summary, doc.tags_json AS tagsJson, doc.source_path AS sourcePath, doc.import_root AS importRoot,
  doc.content_hash AS contentHash, doc.updated_at AS updatedAt, doc.archived_at AS archivedAt,
  (SELECT COUNT(*) FROM memory_items WHERE doc_id = doc.id) AS sectionCount`;
const memoryPageSize = (limit: number) => Math.max(0, Math.min(100, limit));

export interface VectorCandidate {
  kind: "item" | "event";
  sourceId: number;
  model: string;
  digest: string;
  dimensions: number;
  embedding: Float32Array;
}

export interface VectorStoreResult {
  accepted: number;
  rejected: number;
}

export class MemoryStore {
  constructor(private readonly database: StoreDatabase, private readonly hooks: StoreHooks) { }

  indexMemory(item: MemoryItemInput): number {
    let roomId = item.roomId;
    if (item.sourceEventId !== undefined) {
      const source = this.database.get<{ roomId: string }>("SELECT room_id AS roomId FROM events WHERE workspace_id = ? AND id = ?",
        item.workspaceId, item.sourceEventId);
      if (!source || (roomId !== undefined && roomId !== source.roomId)) {
        throw new Error("Memory source event must belong to the supplied workspace and room");
      }
      roomId = source.roomId;
    }
    const indexedText = indexSearchText(`${item.title}\n${item.rawText}`);
    const row = this.database.statement(`INSERT INTO memory_items (workspace_id, room_id, source_event_id, source_kind, title,
      raw_text, indexed_text, file_refs_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, source_event_id, source_kind) DO UPDATE SET title = excluded.title,
        raw_text = excluded.raw_text, indexed_text = excluded.indexed_text, file_refs_json = excluded.file_refs_json
      RETURNING id`).get(item.workspaceId, roomId ?? null, item.sourceEventId ?? null, item.sourceKind, item.title,
      item.rawText, indexedText, JSON.stringify(item.fileRefs ?? []), Date.now()) as { id: number };
    this.hooks.onKnowledgeChange?.(row.id);
    return row.id;
  }

  private knowledgeRows(context: MemoryContext, scope: MemoryScopeFilter, limit: number, offset: number,
    archive: "active" | "archived" | "all" = "active"): KnowledgeDocRow[] {
    const visible = visibleMemory(context, scope, "doc");
    const archived = archive === "active" ? " AND doc.archived_at IS NULL" : archive === "archived" ? " AND doc.archived_at IS NOT NULL" : "";
    return this.database.all<KnowledgeDocRow>(`SELECT ${knowledgeDocColumns} FROM knowledge_docs AS doc WHERE ${visible.sql}${archived}
      ORDER BY doc.updated_at DESC, doc.id LIMIT ? OFFSET ?`, ...visible.values, memoryPageSize(limit), Math.max(0, offset));
  }

  listKnowledge(context: MemoryContext, scope: MemoryScopeFilter, limit = 20, offset = 0,
    archive: "active" | "archived" | "all" = "active"): KnowledgeDoc[] {
    return this.knowledgeRows(context, scope, limit, offset, archive).map(decodeKnowledgeDoc);
  }

  listKnowledgeIndex(context: MemoryContext, scope: MemoryScopeFilter, limit = 20, offset = 0): KnowledgeDocIndex[] {
    return this.knowledgeRows(context, scope, limit, offset).map(decodeKnowledgeIndex);
  }

  knowledgeArchivePool(workspaceId?: string) {
    return this.database.all<{ docId: string; title: string; workspaceId: string; updatedAt: number }>(`SELECT doc.id AS docId, doc.title,
      doc.workspace_id AS workspaceId, doc.updated_at AS updatedAt FROM knowledge_docs AS doc
      WHERE doc.archived_at IS NULL AND doc.id NOT LIKE '${memoryProfileDocPrefix}%'
      ${workspaceId ? "AND doc.workspace_id = ?" : ""} ORDER BY doc.updated_at, doc.id`, ...(workspaceId ? [workspaceId] : []));
  }

  archiveKnowledgeDocs(docIds: readonly string[], archivedAt: number): number {
    if (!docIds.length) return 0;
    return Number(this.database.statement(`UPDATE knowledge_docs SET archived_at = ? WHERE archived_at IS NULL
      AND id IN (SELECT value FROM json_each(?))`).run(archivedAt, JSON.stringify(docIds)).changes);
  }

  setKnowledgeArchived(docId: string, archivedAt: number | null): boolean {
    return this.database.statement("UPDATE knowledge_docs SET archived_at = ? WHERE id = ?").run(archivedAt, docId).changes === 1;
  }

  private findKnowledge(context: MemoryContext, docId: string): KnowledgeDocRow | undefined {
    const visible = visibleMemory(context, "all", "doc");
    return this.database.get<KnowledgeDocRow>(`SELECT ${knowledgeDocColumns} FROM knowledge_docs AS doc
      WHERE doc.id = ? AND ${visible.sql}`, docId, ...visible.values);
  }

  getKnowledgeDocSource(context: MemoryContext, docId: string): KnowledgeDocSource | undefined {
    const row = this.findKnowledge(context, docId);
    return row && decodeKnowledgeSource(row);
  }

  memoryProfileRevision(docId: string): string | undefined {
    return this.database.get<{ revision: string }>("SELECT content_hash AS revision FROM knowledge_docs WHERE id = ?", docId)?.revision;
  }

  proposeMemory(key: string, content: string, reason: string, source?: RoomEvent,
    target: MemoryCandidate["target"] = "preference", previous?: MemoryCandidate["previous"]) {
    const snapshot = previous ? JSON.stringify(previous) : null;
    // 已经处理的旧请求不能换种说法再次弹出。原条目换版后的新请求仍可产生新选择。
    const alternatives = this.database.all<{ content: string; state: string }>(`SELECT content,state FROM memory_candidates
      WHERE target=? AND coalesce(workspace_id,'')=? AND key=?
        AND (state='pending' OR source_event_id=? OR previous_json IS ?)`,
      target, source?.workspaceId ?? "", key, source?.id ?? null, snapshot);
    const compare = target === "preference" && key.startsWith("reply-");
    const prior = alternatives.find(item => item.content === content || compare && samePreference(item.content, content));
    if (prior) return prior.state === "pending";
    const { changes } = this.database.statement(`INSERT INTO memory_candidates(target,key,workspace_id,room_id,source_event_id,content,reason,created_at,previous_json)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(target, key, source?.workspaceId ?? null,
      source?.roomId ?? null, source?.id ?? null, content, reason, Date.now(), snapshot);
    if (changes) this.hooks.onCandidatesChanged?.();
    return true;
  }

  // 候选只在来源项目展示。个人偏好一旦生效，各项目基于旧版本的建议一并失效。
  retireCandidates(target: MemoryCandidate["target"], workspaceId: string | undefined, key: string) {
    const { changes } = this.database.statement(`UPDATE memory_candidates SET state='dismissed'
      WHERE state='pending' AND target=? AND key=? AND (target='preference' OR workspace_id=?)`)
      .run(target, key, workspaceId ?? null);
    if (changes) this.hooks.onCandidatesChanged?.();
  }

  candidateCount(workspaceId: string) {
    return this.database.get<{ count: number }>(`SELECT count(*) AS count FROM memory_candidates
      WHERE ${pendingCandidate}`, workspaceId)!.count;
  }

  candidates(workspaceId: string): MemoryCandidate[] {
    return this.database.all<CandidateRow>(`SELECT ${candidateColumns} FROM memory_candidates
      WHERE ${pendingCandidate} ORDER BY id DESC`, workspaceId)
      .map(decodeCandidate);
  }

  decideCandidate(id: number, workspaceId: string, state: "accepted" | "dismissed") {
    const row = this.database.get<CandidateRow>(`UPDATE memory_candidates SET state=?
      WHERE id=? AND ${pendingCandidate}
      RETURNING ${candidateColumns}`, state, id, workspaceId);
    return row && decodeCandidate(row);
  }

  memorySourceUsed(sourceId: number): boolean {
    // 包括已经撤销的写入，防止重启或重复投递使它再次生效。
    return !!this.database.get(`SELECT 1 FROM events WHERE kind='memory.updated'
      AND json_extract(payload_json,'$.provenance.sourceEventId')=? UNION ALL
      SELECT 1 FROM memory_candidates WHERE source_event_id=? AND target='preference' AND state<>'pending' LIMIT 1`, sourceId, sourceId);
  }

  hasMemoryUndo(roomId: string, eventId: number): boolean {
    return this.database.get("SELECT 1 FROM events WHERE room_id = ? AND kind = 'memory.undone' AND json_extract(payload_json, '$.eventId') = ? LIMIT 1",
      roomId, eventId) !== undefined;
  }

  hasMemoryUpdate(id: number, entryId: string): boolean {
    return !!this.database.get(`SELECT 1 FROM events WHERE id=? AND kind='memory.updated'
      AND json_extract(payload_json,'$.entryId')=?`, id, entryId);
  }

  hasNewerMemoryUpdate(entryId: string, eventId: number): boolean {
    return this.database.get(`SELECT 1 FROM events AS update_event
      WHERE update_event.id > ? AND update_event.kind = 'memory.updated' AND json_extract(update_event.payload_json, '$.entryId') = ?
        AND NOT EXISTS (
          SELECT 1 FROM events AS undo_event
          WHERE undo_event.room_id = update_event.room_id AND undo_event.kind = 'memory.undone'
            AND json_extract(undo_event.payload_json, '$.eventId') = update_event.id
        )
      LIMIT 1`, eventId, entryId) !== undefined;
  }

  withdrawnSource(sourceId: number, wholeMessage = false): boolean {
    const writes = this.database.all<{ id: number; roomId: string; entryId: string }>(`SELECT id, room_id AS roomId,
      json_extract(payload_json,'$.entryId') AS entryId FROM events WHERE kind='memory.updated'
      AND json_extract(payload_json,'$.provenance.sourceEventId') IN (
        SELECT ? UNION ALL SELECT id FROM events WHERE kind='memory.confirmed'
          AND json_extract(payload_json,'$.sourceEventId')=?)`, sourceId, sourceId);
    // 同一条原话可明确保存多项。整段交接须避开任一已撤销项，其余条目仍可按键生效。
    const withdrawn = (write: typeof writes[number]) => this.hasMemoryUndo(write.roomId, write.id) || this.hasNewerMemoryUpdate(write.entryId, write.id);
    if (!wholeMessage) return writes.length > 0 && writes.every(withdrawn);
    // 跨房确认后若确认房间已删除，候选仍保留在原房间，不能把原话重新当作未处理的历史。
    return writes.some(withdrawn) || !!this.database.get(`SELECT 1 FROM memory_candidates c
      WHERE c.source_event_id=? AND c.state='accepted' AND NOT EXISTS (
        SELECT 1 FROM events confirmation WHERE confirmation.kind='memory.confirmed'
          AND json_extract(confirmation.payload_json,'$.sourceEventId')=c.source_event_id
          AND json_extract(confirmation.payload_json,'$.candidateId')=c.id) LIMIT 1`, sourceId);
  }

  revokedSince(workspaceId: string, after: number): boolean {
    // 新树的实测回执不否定旧树当时的结果。只有撤销、删除或更正条目才让宿主丢弃旧上下文。
    return !!this.database.get(`SELECT 1 FROM events WHERE id>? AND
      (kind='memory.undone' OR kind='memory.updated' AND json_type(payload_json,'$.before') IS NOT NULL
        AND json_extract(payload_json,'$.provenance.kind') IS NOT 'observed')
      AND (workspace_id=? OR json_extract(payload_json,'$.target')='preference') LIMIT 1`, after, workspaceId);
  }

  preferenceRevision(key: string) {
    // 撤销也划分版本。撤销前的一次要求不能和撤销后的新请求一起计为“反复提出”。
    return this.database.get<{ revision: number }>(`SELECT coalesce(max(coalesce(undone.id, saved.id)),0) AS revision
      FROM events saved LEFT JOIN events undone ON undone.room_id=saved.room_id AND undone.kind='memory.undone'
        AND json_extract(undone.payload_json,'$.eventId')=saved.id
      WHERE saved.kind='memory.updated' AND json_extract(saved.payload_json,'$.entryId')=?`,
      memoryProfileDocPrefix + "preference:" + key)!.revision;
  }

  previousPreference(source: RoomEvent, phrase: string): boolean {
    const { key, value } = preferenceKind(phrase);
    const variants: Record<string, string[]> = { 结论: ["结论", "重点"], 依据: ["依据", "证据"], 中文: ["中文", "汉语"],
      英文: ["英文", "英语"], 日文: ["日文", "日语"], 简短: ["简短", "简洁", "简明", "简要"], 详细: ["详细", "详尽"] };
    const match = (variants[value] ?? [value]).map(buildSearchMatch).join(" OR ");
    // FTS 仅用于缩小查询。回放原句，与本轮共用同一套临时、引述、疑问及凭据过滤。
    const rows = this.database.statement(`SELECT e.content_text AS text, r.handle FROM room_search_fts AS f
      JOIN room_search_entries AS item ON item.id=f.rowid JOIN events AS e ON e.id=item.event_id
      JOIN rooms AS room ON room.id=e.room_id
      JOIN roles AS r ON r.id IN (json_extract(room.task_state_json,'$.team.astraRoleId'), json_extract(room.task_state_json,'$.team.neonRoleId'))
      WHERE room_search_fts MATCH ? AND e.workspace_id=? AND e.kind='human_message' AND e.id<?
        AND e.id>?
        AND json_extract(e.payload_json,'$.directAccess')='edit' AND ${unrecorded}
        AND EXISTS (SELECT 1 FROM events reply WHERE reply.room_id=e.room_id AND reply.actor_id=r.id AND reply.kind='agent_message'
          AND json_extract(reply.payload_json,'$.sideDiscussion')=1 AND json_extract(reply.payload_json,'$.requestEventId')=e.id
          AND json_extract(reply.payload_json,'$.toolRecovery') IS NULL AND json_extract(reply.payload_json,'$.instanceId') IS NULL
          AND json_extract(reply.payload_json,'$.stopReason')='end_turn')`)
      .iterate(match, source.workspaceId, source.id, this.preferenceRevision(key));
    for (const row of rows) {
      const previous = repeatedPreference(dialogueText(row.text as string, row.handle as string));
      if (previous && preferenceKind(previous).value === value) return true;
    }
    return false;
  }

  memoryProfileEvidence(docId: string): MemoryProfileEvidence[] {
    const rows = this.database.all<Omit<MemoryProfileEvidence, "provenance"> & { provenanceJson: string }>(`
      WITH active AS (
        SELECT event.*, ROW_NUMBER() OVER (
          PARTITION BY json_extract(event.payload_json, '$.entryId') ORDER BY event.id DESC
        ) AS rank
        FROM events AS event
        WHERE event.kind = 'memory.updated'
          AND substr(json_extract(event.payload_json, '$.entryId'), 1, length(?) + 1) = ? || ':'
          AND NOT EXISTS (SELECT 1 FROM events AS undone WHERE undone.room_id = event.room_id
            AND undone.kind = 'memory.undone' AND json_extract(undone.payload_json, '$.eventId') = event.id)
      )
      SELECT json_extract(payload_json, '$.key') AS key,
        json_extract(payload_json, '$.after.section') AS section,
        json_extract(payload_json, '$.after.content') AS content,
        json_extract(payload_json, '$.provenance') AS provenanceJson,
        id AS updateEventId, workspace_id AS sourceWorkspaceId, room_id AS sourceRoomId
      FROM active WHERE rank = 1 AND json_extract(payload_json, '$.action') = 'upsert'
        AND json_extract(payload_json, '$.provenance') IS NOT NULL`, docId, docId);
    return rows.map(({ provenanceJson, ...row }) => ({ ...row, provenance: JSON.parse(provenanceJson) as MemoryProfileEvidence["provenance"] }));
  }

  putMemoryProfile(docId: string, input?: KnowledgeDocInput): void {
    if (!input) {
      this.database.statement("DELETE FROM knowledge_docs WHERE id = ?").run(docId);
      return;
    }
    this.writeKnowledgeDoc(input, docId);
  }

  putKnowledgeDoc(input: KnowledgeDocInput): { doc: KnowledgeDoc; status: "imported" | "updated" | "unchanged" } {
    return this.writeKnowledgeDoc(input);
  }

  private writeKnowledgeDoc(input: KnowledgeDocInput, managedId?: string): { doc: KnowledgeDoc; status: "imported" | "updated" | "unchanged" } {
    const [workspaceId, roomId] = memoryOwner(input);
    const { scope, title, summary, tags, sourcePath, contentHash, sections } = input;
    const tagsJson = JSON.stringify(tags);
    return this.database.transaction(() => {
      const prior = managedId ? this.database.get<KnowledgeDocRow>(`SELECT ${knowledgeDocColumns} FROM knowledge_docs AS doc WHERE doc.id = ?`, managedId)
        : sourcePath === undefined ? undefined : this.database.get<KnowledgeDocRow>(`SELECT ${knowledgeDocColumns}
        FROM knowledge_docs AS doc WHERE doc.scope = ? AND doc.workspace_id = ? AND doc.room_id IS ? AND doc.source_path = ?`,
        scope, workspaceId, roomId, sourcePath);
      const importRoot = input.importRoot ?? prior?.importRoot ?? null;
      const sameContent = prior?.contentHash === contentHash;
      if (sameContent && prior.title === title && prior.summary === summary && prior.tagsJson === tagsJson && prior.importRoot === importRoot) {
        return { doc: decodeKnowledgeDoc(prior), status: "unchanged" };
      }
      const docId = managedId ?? prior?.docId ?? randomUUID();
      const updatedAt = Date.now();
      this.database.statement(`INSERT INTO knowledge_docs (id, workspace_id, room_id, scope, title, summary, tags_json,
        source_path, import_root, content_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET title = excluded.title, summary = excluded.summary, tags_json = excluded.tags_json,
          import_root = excluded.import_root, content_hash = excluded.content_hash, updated_at = excluded.updated_at`)
        .run(docId, workspaceId, roomId, scope, title, summary, tagsJson, sourcePath ?? null, importRoot, contentHash, updatedAt);

      const keywords = `${title}\n${tags.join(" ")}\n`;
      const indexedSection = (path: string, heading: string, text: string) => indexSearchText(`${keywords}${path}\n${heading}\n${text}`);
      if (!sameContent) {
        if (prior) this.database.statement("DELETE FROM memory_items WHERE doc_id = ?").run(docId);
        const insert = this.database.statement(`INSERT INTO memory_items (workspace_id, room_id, source_kind, title, raw_text,
          indexed_text, file_refs_json, created_at, scope, doc_id, section_path, section_order, summary)
          VALUES (?, ?, 'imported', ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?)`);
        sections.forEach((item, order) => {
          insert.run(workspaceId, roomId, item.title, item.text, indexedSection(item.sectionPath, item.title, item.text),
            updatedAt, scope, docId, item.sectionPath, order, item.summary);
        });
      } else if (prior.title !== title || prior.tagsJson !== tagsJson) {
        const rows = this.database.all<{ id: number; path: string; title: string; text: string }>(`SELECT id, section_path AS path,
          title, raw_text AS text FROM memory_items WHERE doc_id = ?`, docId);
        const update = this.database.statement("UPDATE memory_items SET indexed_text = ? WHERE id = ?");
        for (const row of rows) update.run(indexedSection(row.path, row.title, row.text), row.id);
      }
      this.hooks.onKnowledgeChange?.();
      return { status: prior ? "updated" : "imported", doc: { docId, scope, title, summary, tags, updatedAt,
        sectionCount: sameContent ? prior.sectionCount : sections.length, ...(sourcePath !== undefined && { sourcePath }) } };
    });
  }

  deleteMissingKnowledge(context: MemoryContext, scope: "workspace" | "global", importRoot: string, sourcePaths: readonly string[]): number {
    const visible = visibleMemory(context, scope, "doc");
    const deleted = this.database.statement(`DELETE FROM knowledge_docs AS doc WHERE ${visible.sql} AND doc.import_root = ?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value = doc.source_path)`)
      .run(...visible.values, importRoot, JSON.stringify(sourcePaths));
    return Number(deleted.changes);
  }

  deleteKnowledgeDoc(context: MemoryContext, docId: string): boolean {
    if (docId.startsWith(memoryProfileDocPrefix)) return false;
    const visible = visibleMemory(context, "all", "doc");
    return !!this.database.statement(`DELETE FROM knowledge_docs AS doc WHERE doc.id = ? AND ${visible.sql}`).run(docId, ...visible.values).changes;
  }

  deleteMemoryItem(context: MemoryContext, id: number): boolean {
    const visible = visibleMemory(context, "all", "item");
    return !!this.database.statement(`DELETE FROM memory_items AS item WHERE item.id = ? AND ${visible.sql}
      AND (item.doc_id IS NULL OR item.doc_id NOT LIKE ?)`).run(id, ...visible.values, memoryProfileDocPrefix + "%").changes;
  }

  // Worker 只计算向量；主连接在同一事务内重新核对当前原文与可复用条件后再写缓存。
  storeVectors(candidates: readonly VectorCandidate[]): VectorStoreResult {
    for (const candidate of candidates) {
      if (!candidate || !Number.isSafeInteger(candidate.sourceId) || candidate.sourceId <= 0 ||
          (candidate.kind !== "item" && candidate.kind !== "event") ||
          typeof candidate.model !== "string" || !candidate.model || typeof candidate.digest !== "string" ||
          !Number.isSafeInteger(candidate.dimensions) || candidate.dimensions <= 0 ||
          !(candidate.embedding instanceof Float32Array) || candidate.embedding.length !== candidate.dimensions) {
        throw new Error("Invalid memory vector candidate");
      }
    }
    if (!candidates.length) return { accepted: 0, rejected: 0 };
    return this.database.transaction(() => {
      const insert = this.database.statement(`INSERT OR REPLACE INTO memory_vectors(kind, source_id, model, digest, dimensions, embedding)
        VALUES (?, ?, ?, ?, ?, ?)`);
      let accepted = 0, rejected = 0;
      for (const candidate of candidates) {
        const source = candidate.kind === "item"
          ? this.database.get<{ text: string }>("SELECT substr(title || char(10) || raw_text, 1, 2048) AS text FROM memory_items WHERE id = ?", candidate.sourceId)
          : this.database.get<{ text: string }>(`SELECT substr(e.content_text, 1, 2048) AS text FROM events AS e
            WHERE e.id = ? AND ${reusableHistory}`, candidate.sourceId);
        if (!source || sensitive(source.text) || createHash("sha256").update(source.text).digest("hex") !== candidate.digest) {
          rejected++;
          continue;
        }
        const embedding = new Uint8Array(candidate.embedding.buffer, candidate.embedding.byteOffset, candidate.embedding.byteLength);
        insert.run(candidate.kind, candidate.sourceId, candidate.model, candidate.digest, candidate.dimensions, embedding);
        accepted++;
      }
      return { accepted, rejected };
    });
  }

  searchScopedMemory(context: MemoryContext, query: string, scope: MemoryScopeFilter, limit = 20, offset = 0,
    throughEventId = Number.MAX_SAFE_INTEGER, archive: "active" | "archived" | "all" = "all"): ScopedMemoryHit[] {
    const match = buildSearchMatch(query);
    if (!match) return [];
    const visible = visibleMemory(context, scope, "item");
    const archived = archive === "all" ? "" : archive === "active"
      ? " AND (item.doc_id IS NULL OR NOT EXISTS (SELECT 1 FROM knowledge_docs AS doc WHERE doc.id = item.doc_id AND doc.archived_at IS NOT NULL))"
      : " AND EXISTS (SELECT 1 FROM knowledge_docs AS doc WHERE doc.id = item.doc_id AND doc.archived_at IS NOT NULL)";
    return this.database.all<ScopedMemoryRow>(`SELECT ${scopedMemoryColumns} FROM memory_fts
      JOIN memory_items AS item ON item.id = memory_fts.rowid WHERE memory_fts MATCH ? AND ${visible.sql}${archived}
        AND (item.source_event_id IS NULL OR item.source_event_id <= ?)
      ORDER BY bm25(memory_fts), item.id DESC LIMIT ? OFFSET ?`, match, ...visible.values, throughEventId, memoryPageSize(limit), Math.max(0, offset))
      .map(decodeScopedMemory);
  }

  memoryByIds(context: MemoryContext, scope: MemoryScopeFilter, ids: number[], through: number,
    archive: "active" | "archived" | "all" = "all") {
    const visible = visibleMemory(context, scope, "item");
    const archived = archive === "all" ? "" : archive === "active"
      ? " AND (item.doc_id IS NULL OR NOT EXISTS (SELECT 1 FROM knowledge_docs AS doc WHERE doc.id = item.doc_id AND doc.archived_at IS NOT NULL))"
      : " AND EXISTS (SELECT 1 FROM knowledge_docs AS doc WHERE doc.id = item.doc_id AND doc.archived_at IS NOT NULL)";
    return this.database.all<ScopedMemoryRow>(`SELECT ${scopedMemoryColumns} FROM memory_items AS item
      WHERE item.id IN (SELECT value FROM json_each(?)) AND ${visible.sql}${archived}
        AND (item.source_event_id IS NULL OR item.source_event_id <= ?)`, JSON.stringify(ids), ...visible.values, through)
      .map(decodeScopedMemory);
  }

  historyMatches(roomId: string, query: string, through: number, limit: number) {
    const match = buildSearchMatch(query);
    if (!match) return [];
    const rows = this.database.all<{ id: number }>(`SELECT e.id FROM room_search_fts f
      JOIN room_search_entries hit ON f.rowid=hit.id JOIN events e ON e.id=hit.event_id
      WHERE room_search_fts MATCH ? AND e.room_id<>? AND e.id<=? AND ${reusableHistory}
      ORDER BY bm25(room_search_fts),e.id DESC LIMIT ?`, match, roomId, through, limit * 3);
    const hits = this.historyByIds(roomId, rows.map(r => r.id), through);
    return hits.slice(0, limit);
  }

  // 跨项目只读入口与 visibleMemory 隔离，查到来源不授予修改、删除或派工权限。
  historyByIds(roomId: string, ids: number[], through: number): ScopedMemoryHit[] {
    const rows = this.database.all<{ id: number; workspaceId: string; roomId: string; title: string; workspaceName: string;
      body: string; createdAt: number }>(`SELECT e.id,e.workspace_id AS workspaceId,e.room_id AS roomId,
        r.title,w.name AS workspaceName,e.content_text AS body,e.created_at AS createdAt
      FROM json_each(?) AS wanted JOIN events e ON e.id=wanted.value
      JOIN rooms r ON r.id=e.room_id JOIN workspaces w ON w.id=e.workspace_id
      WHERE e.room_id<>? AND e.id<=? AND ${reusableHistory}
      ORDER BY wanted.key`, JSON.stringify(ids), roomId, through);
    return rows.filter(row => !sensitive(row.body) && !sensitive(row.title)).map(({ body, ...record }) => ({
      ...record, scope: "room", sourceEventId: record.id, sourceKind: "message", snippet: body.slice(0, 240),
    }));
  }

  visibleHistory(roomId: string, ids: number[], through: number) {
    return ids.length > 0 && this.historyByIds(roomId, ids, through).length === ids.length;
  }

  withdrawnMessage(event: RoomEvent) {
    const id = event.kind === "human_message" || event.kind === "memory.confirmed" ? event.id :
      event.kind === "agent_message" ? (event.payload as { requestEventId?: number } | undefined)?.requestEventId : undefined;
    return id != null && this.withdrawnSource(id, true);
  }

  readMemorySection(context: MemoryContext, selector: MemorySectionSelector): MemorySectionResult | undefined {
    const visible = visibleMemory(context, "all", "item");
    const select = `SELECT ${scopedMemoryColumns}, item.raw_text AS text FROM memory_items AS item`;
    type SectionRow = ScopedMemoryRow & { text: string };
    if (selector.itemId !== undefined) {
      const row = this.database.get<SectionRow>(`${select} WHERE item.id = ? AND ${visible.sql}`, selector.itemId, ...visible.values);
      return row && sectionResult(decodeScopedMemory(row), row.text);
    }
    if (selector.docId === undefined) return;
    const doc = this.findKnowledge(context, selector.docId);
    if (!doc) return;
    if (selector.sectionPath !== undefined) {
      const row = this.database.get<SectionRow>(`${select} WHERE item.doc_id = ? AND item.section_path = ? AND ${visible.sql}
        ORDER BY item.section_order LIMIT 1`, doc.docId, selector.sectionPath, ...visible.values);
      return row && sectionResult(decodeScopedMemory(row), row.text);
    }
    const rows = this.database.statement(`SELECT item.id AS sectionId, item.section_path AS sectionPath, item.title, item.summary
      FROM memory_items AS item WHERE item.doc_id = ? AND ${visible.sql} ORDER BY item.section_order`)
      .iterate(doc.docId, ...visible.values) as Iterable<SectionIndexItem>;
    return indexResult(decodeKnowledgeIndex(doc), rows);
  }
}
