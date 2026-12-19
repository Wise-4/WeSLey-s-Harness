import { roomActivityKinds, type RoomRecord, type RoomSearchPage } from "@myharness/shared";
import { globalMemoryWorkspace } from "./knowledge.js";
import { buildSearchMatch } from "./memory-tokenizer.js";
import type { StoreDatabase } from "./store-database.js";
import type { WorkspaceStore } from "./workspace-store.js";

const roomColumns = `id, workspace_id AS workspaceId, project_root AS projectRoot, title, status, task_state_json AS taskStateJson,
  created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt, state_revision AS stateRevision`;
type RoomRow = Omit<RoomRecord, "taskState"> & { taskStateJson: string };

function decodeRoom({ taskStateJson, projectRoot, ...fields }: RoomRow): RoomRecord {
  return { ...fields, ...(projectRoot && { projectRoot }), taskState: JSON.parse(taskStateJson) as RoomRecord["taskState"] };
}

export class RoomStore {
  constructor(private readonly database: StoreDatabase, private readonly workspaces: WorkspaceStore) { }

  listRooms(): RoomRecord[];
  listRooms(workspaceId: string, archive?: "active" | "archived" | "all"): Array<RoomRecord & { lastActivityId: number }>;
  listRooms(workspaceId?: string, archive: "active" | "archived" | "all" = "active"): RoomRecord[] {
    if (workspaceId === undefined) {
      return this.database.all<RoomRow>(`SELECT ${roomColumns} FROM rooms ORDER BY created_at, id`).map(decodeRoom);
    }
    if (workspaceId === globalMemoryWorkspace) return [];
    type ListedRoom = RoomRow & { lastActivityId: number };
    const activity = `COALESCE((SELECT id FROM events WHERE room_id = rooms.id AND kind IN
      (${roomActivityKinds.map(() => "?").join(",")}) AND coalesce(json_extract(payload_json,'$.audience'),'') <> 'progress' ORDER BY id DESC LIMIT 1), 0) AS lastActivityId`;
    const archiveClause = archive === "all" ? "" : archive === "active" ? " AND archived_at IS NULL" : " AND archived_at IS NOT NULL";
    return this.database.all<ListedRoom>(`SELECT ${roomColumns}, ${activity} FROM rooms WHERE workspace_id = ?${archiveClause} ORDER BY created_at, id`,
      ...roomActivityKinds, workspaceId).map(({ lastActivityId, ...room }) => ({ ...decodeRoom(room), lastActivityId }));
  }

  searchRooms(workspaceId: string, query: string, beforeId: number, limit: number): RoomSearchPage {
    const terms = buildSearchMatch(query);
    if (!terms) return { hits: [] };
    // Intersect workspace postings inside FTS before fetching bounded snippets.
    const match = `workspace_token : "${Buffer.from(workspaceId).toString("hex")}" AND indexed_text : (${terms})`;
    const rows = this.database.all<RoomSearchPage["hits"][number] & { id: number }>(`
      WITH matches AS MATERIALIZED (
        SELECT rowid AS id FROM room_search_fts WHERE room_search_fts MATCH ? AND rowid < ?
        ORDER BY rowid DESC LIMIT ?
      )
      SELECT matches.id, room.id AS roomId, room.title, room.archived_at AS archivedAt, entry.event_id AS eventId,
        substr(ltrim(event.content_text), 1, 160) AS snippet
      FROM matches
      JOIN room_search_entries AS entry ON entry.id = matches.id
      JOIN rooms AS room ON room.id = entry.room_id AND room.workspace_id = ?
      LEFT JOIN events AS event ON event.id = entry.event_id AND event.room_id = room.id
      ORDER BY matches.id DESC`, match, beforeId, limit + 1, workspaceId);
    const page = rows.slice(0, limit);
    return {
      hits: page.map(({ id: _id, ...hit }) => hit),
      ...(rows.length > limit && { beforeId: page.at(-1)!.id }),
    };
  }

  getRoom(id: string): RoomRecord | undefined {
    const row = this.database.get<RoomRow>(`SELECT ${roomColumns} FROM rooms WHERE id = ?`, id);
    return row && decodeRoom(row);
  }

  createRoom(room: RoomRecord): void {
    const { id, workspaceId, projectRoot, title, status, taskState, createdAt, updatedAt, archivedAt } = room;
    if (workspaceId === globalMemoryWorkspace) throw new Error("Reserved workspace ID");
    const root = projectRoot ?? this.workspaces.workspaceProjects(workspaceId)[0]?.repoRoot ??
      this.database.get<{ repoRoot: string }>("SELECT repo_root AS repoRoot FROM workspaces WHERE id = ?", workspaceId)?.repoRoot;
    this.database.statement(`INSERT INTO rooms (id, workspace_id, project_root, title, status, mandate_epoch, task_branch,
      worktree_path, base_commit_sha, task_state_json, created_at, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, workspaceId, root ?? null, title, status, taskState.mandateEpoch,
        taskState.taskBranch ?? null, taskState.worktreePath ?? null, taskState.baseCommitSha ?? null,
        JSON.stringify(taskState), createdAt, updatedAt, archivedAt ?? null);
    room.stateRevision = 0;
  }

  updateRoom(room: RoomRecord): void {
    const row = this.database.get<{ stateRevision: number }>(`UPDATE rooms SET title = ?, status = ?, mandate_epoch = ?, task_branch = ?,
      worktree_path = ?, base_commit_sha = ?, task_state_json = ?, updated_at = ?, state_revision = state_revision + 1
      WHERE id = ? RETURNING state_revision AS stateRevision`, room.title, room.status, room.taskState.mandateEpoch,
      room.taskState.taskBranch ?? null, room.taskState.worktreePath ?? null, room.taskState.baseCommitSha ?? null,
      JSON.stringify(room.taskState), room.updatedAt, room.id);
    if (row) room.stateRevision = row.stateRevision;
  }

  setRoomArchived(id: string, archivedAt: number | null, updatedAt: number): number {
    const row = this.database.get<{ stateRevision: number }>(`UPDATE rooms SET archived_at = ?, updated_at = ?,
      state_revision = state_revision + 1 WHERE id = ? RETURNING state_revision AS stateRevision`, archivedAt, updatedAt, id);
    return row?.stateRevision ?? 0;
  }

  archiveRooms(roomIds: readonly string[], archivedAt: number): number {
    if (!roomIds.length) return 0;
    return Number(this.database.statement(`UPDATE rooms SET archived_at = ?, updated_at = ?, state_revision = state_revision + 1
      WHERE archived_at IS NULL AND id IN (SELECT value FROM json_each(?))`).run(archivedAt, archivedAt, JSON.stringify(roomIds)).changes);
  }

  deleteRoom(roomId: string): void {
    this.database.transaction(() => {
      this.database.statement("DELETE FROM memory_items WHERE room_id = ?").run(roomId);
      this.database.statement("DELETE FROM room_role_sessions WHERE room_id = ?").run(roomId);
      this.database.statement("DELETE FROM events WHERE room_id = ?").run(roomId);
      this.database.statement("DELETE FROM rooms WHERE id = ?").run(roomId);
    });
  }
}
