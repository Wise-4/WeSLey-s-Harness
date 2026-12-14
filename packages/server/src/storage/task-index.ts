import type { SQLInputValue, StatementSync } from "node:sqlite";
import type { TaskMemory } from "@myharness/shared";
import { indexSearchText } from "./memory-tokenizer.js";

type Detail = Omit<TaskMemory, "roomTitle" | "workspaceName" | "archived" | "excluded">;
type RecordRow = { detail: string; roomTitle: string; workspaceName: string; archived: number; excluded: number };
const fields = `SELECT m.detail_json AS detail,r.title AS roomTitle,w.name AS workspaceName,
  r.archived_at IS NOT NULL AS archived,m.excluded
  FROM task_memories m JOIN rooms r ON r.id=m.room_id JOIN workspaces w ON w.id=m.workspace_id`;

/** 任务摘要有独立的查询入口。它不会混入个人偏好、项目事实或普通全文检索。 */
export class TaskIndex {
  onPending?: () => void;

  constructor(private readonly statement: (sql: string) => StatementSync) { }

  pending(limit: number) {
    return this.statement(`SELECT p.event_id AS id,p.task_event_id AS taskId,e.workspace_id AS workspaceId
      FROM task_memory_pending p JOIN events e ON e.id=p.event_id ORDER BY p.event_id LIMIT ?`)
      .all(limit) as { id: number; taskId: number; workspaceId: string }[];
  }

  finish(id: number) {
    this.statement("DELETE FROM task_memory_pending WHERE event_id=?").run(id);
  }

  remove(taskId: number) {
    this.statement("DELETE FROM task_memories WHERE task_event_id=?").run(taskId);
  }

  afterProposal(roomId: string, proposalId: number) {
    return !!this.statement(`SELECT 1 FROM events WHERE room_id=? AND id>? AND kind='human_message'
      AND json_extract(payload_json,'$.handoff') IS NOT NULL LIMIT 1`).get(roomId, proposalId);
  }

  // 展示只保留少数原件。撤销检查必须覆盖全部依据，包含未展开的原话和纠偏。
  dependencies(taskId: number) {
    const row = this.statement("SELECT dependencies_json FROM task_memories WHERE task_event_id=?")
      .get(taskId) as { dependencies_json: string };
    return JSON.parse(row.dependencies_json) as number[];
  }

  save(entry: Detail, title: string, dependencies: number[], replaces?: number) {
    const prior = replaces ? this.bySource(replaces) : undefined;
    if (prior?.roomId === entry.roomId) this.remove(prior.taskEventId);
    const { taskEventId, sourceEventId, roomId, workspaceId, goal, summary, cause, reuse } = entry;
    const { changes } = this.statement(`INSERT INTO task_memories(task_event_id,source_event_id,room_id,workspace_id,detail_json,dependencies_json,excluded)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(task_event_id) DO UPDATE SET
        source_event_id=excluded.source_event_id, detail_json=excluded.detail_json, dependencies_json=excluded.dependencies_json
      WHERE task_memories.source_event_id < excluded.source_event_id`)
      .run(taskEventId, sourceEventId, roomId, workspaceId, JSON.stringify(entry), JSON.stringify(dependencies),
        Number(prior?.roomId === roomId && prior.excluded));
    if (changes) this.statement("INSERT OR REPLACE INTO task_memory_fts(rowid,title,indexed_text) VALUES(?,?,?)")
      .run(taskEventId, indexSearchText(title), indexSearchText([goal, summary, cause, reuse, ...entry.corrections, ...entry.remaining, ...entry.progress ?? []].join(" ")));
  }

  setExcluded(roomId: string, sourceId: number, excluded: boolean) {
    const result = this.statement("UPDATE task_memories SET excluded=? WHERE room_id=? AND source_event_id=?")
      .run(Number(excluded), roomId, sourceId);
    return !!result.changes;
  }

  private read(clause: string, ...args: SQLInputValue[]): TaskMemory[] {
    const records = this.statement(fields + " " + clause).all(...args) as RecordRow[];
    return records.map(({ detail, archived, excluded, ...names }) => ({
      ...JSON.parse(detail) as Detail, ...names, archived: !!archived, excluded: !!excluded,
    }));
  }

  bySource(sourceId: number) {
    return this.read("WHERE m.source_event_id=?", sourceId)[0];
  }

  byTask(taskId: number) {
    return this.read("WHERE m.task_event_id=?", taskId)[0];
  }

  list(workspaceId: string, before: number, limit: number, archive: "active" | "archived" | "all" = "active") {
    const filter = archive === "active" ? " AND r.archived_at IS NULL" : archive === "archived" ? " AND r.archived_at IS NOT NULL" : "";
    return this.read("WHERE m.workspace_id=? AND m.source_event_id<?" + filter + " ORDER BY m.source_event_id DESC LIMIT ?", workspaceId, before, limit);
  }

  candidates(roomId: string, through: number, match?: string, workspaceId?: string, includeArchived = false, projectRoot?: string) {
    const filter = "m.room_id<>? AND m.source_event_id<=? AND m.excluded=0" + (includeArchived ? "" : " AND r.archived_at IS NULL") +
      (workspaceId ? " AND m.workspace_id=?" : "") + (projectRoot ? " AND r.project_root=?" : "");
    const params = [roomId, through, ...workspaceId ? [workspaceId] : [], ...projectRoot ? [projectRoot] : []];
    if (!match) return this.read("WHERE " + filter + " ORDER BY m.source_event_id DESC LIMIT 24", ...params);
    return this.read(`JOIN task_memory_fts ON task_memory_fts.rowid=m.task_event_id
      WHERE ${filter} AND task_memory_fts MATCH ?
      ORDER BY bm25(task_memory_fts),m.source_event_id DESC LIMIT 40`, ...params, match);
  }

  alreadySelected(roomId: string, replyId: number) {
    return !!this.statement(`SELECT 1 FROM events WHERE room_id=? AND kind='human_message'
      AND json_extract(payload_json,'$.handoff.replyEventId')=? LIMIT 1`).get(roomId, replyId);
  }
}
