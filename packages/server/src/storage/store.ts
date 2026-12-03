import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { KnowledgeDoc, KnowledgeDocIndex, MemoryContext, MemoryScopeFilter, MemorySectionResult, MemorySectionSelector,
  MessageImage, RoleProfile, RoomEventKind, RoomRoleOverride, RoomStatus, ScopedMemoryHit, TaskState, WorkspaceSettings, WorkspaceToolGrant } from "@myharness/shared";
import { decodeKnowledgeDoc, decodeKnowledgeIndex, decodeKnowledgeSource, decodeScopedMemory, globalMemoryWorkspace, indexResult,
  memoryOwner, memoryProfileDocPrefix, sectionResult, visibleMemory, type KnowledgeDocInput, type KnowledgeDocRow, type KnowledgeDocSource,
  type ScopedMemoryRow, type SectionIndexItem } from "./knowledge.js";
import { tokenizeForMemory } from "./memory-tokenizer.js";
import { roomActivityKinds } from "@myharness/shared";
import { knowledgeIndexes, memoryItemColumns, schema } from "./schema.js";

export type { KnowledgeDocInput, KnowledgeDocSource } from "./knowledge.js";

export interface WorkspaceRecord {
  id: string;
  name: string;
  repoRoot: string;
  defaultBranch: string;
  createdAt: number;
  settings?: WorkspaceSettings;
}

export interface RoomRecord {
  id: string;
  workspaceId: string;
  title: string;
  status: RoomStatus;
  taskState: TaskState;
  createdAt: number;
  updatedAt: number;
}

export interface RoomEvent {
  id: number;
  roomId: string;
  workspaceId: string;
  seq: number;
  kind: RoomEventKind;
  actorType: "human" | "agent" | "system";
  actorId: string;
  mandateEpoch: number;
  contentText?: string;
  payload?: unknown;
  createdAt: number;
}

export type RoomEventInput = Pick<RoomEvent, "kind" | "actorType" | "actorId" | "contentText" | "payload"> & {
  mandateEpoch?: number;
};

export interface PlanRecord {
  id: string;
  roomId: string;
  version: number;
  sourceEventId: number;
  summaryMd: string;
  constraints: string[];
  status: "draft" | "active" | "superseded";
  createdAt: number;
}

export interface RoomRoleSessionRecord {
  roomId: string;
  roleId: string;
  acpSessionId?: string;
  cwd?: string;
  profileVersion: number;
  override?: Pick<RoomRoleOverride, "model" | "effort" | "speedTier">;
  lastSeenEventId?: number;
  sessionStatus: string;
  updatedAt: number;
}

export interface MemoryItemInput {
  workspaceId: string;
  roomId?: string;
  sourceEventId?: number;
  sourceKind: "plan" | "experiment" | "audit" | "conclusion" | "imported";
  title: string;
  rawText: string;
  fileRefs?: string[];
}

export interface MemoryHit {
  id: number;
  roomId?: string;
  sourceEventId?: number;
  sourceKind: MemoryItemInput["sourceKind"];
  title: string;
  snippet: string;
  createdAt: number;
}

const workspaceColumns = "id, name, repo_root AS repoRoot, default_branch AS defaultBranch, created_at AS createdAt, settings_json AS settingsJson";
type WorkspaceRow = Omit<WorkspaceRecord, "settings"> & { settingsJson: string | null };
const decodeWorkspace = ({ settingsJson, ...workspace }: WorkspaceRow): WorkspaceRecord =>
  ({ ...workspace, settings: settingsJson === null ? undefined : JSON.parse(settingsJson) as WorkspaceSettings });
const roleColumns = `id, handle, display_name AS displayName, avatar, acp_command AS acpCommand, acp_args_json AS acpArgsJson,
  model, effort, speed_tier AS speedTier, role_prompt AS rolePrompt, profile_version AS profileVersion,
  default_access AS defaultAccess, isolate_host_plugins AS isolateHostPlugins`;
const roomColumns = `id, workspace_id AS workspaceId, title, status, task_state_json AS taskStateJson,
  created_at AS createdAt, updated_at AS updatedAt`;
const eventColumns = `id, room_id AS roomId, workspace_id AS workspaceId, seq, kind, actor_type AS actorType,
  actor_id AS actorId, mandate_epoch AS mandateEpoch, content_text AS contentText, payload_json AS payloadJson,
  created_at AS createdAt`;
const planColumns = `id, room_id AS roomId, version, source_event_id AS sourceEventId, summary_md AS summaryMd,
  constraints_json AS constraintsJson, status, created_at AS createdAt`;
const sessionColumns = `room_id AS roomId, role_id AS roleId, acp_session_id AS acpSessionId, cwd,
  profile_version AS profileVersion, override_json AS overrideJson, last_seen_event_id AS lastSeenEventId,
  session_status AS sessionStatus, updated_at AS updatedAt`;
const memoryHitColumns = `item.id, item.room_id AS roomId, item.source_event_id AS sourceEventId,
  item.source_kind AS sourceKind, item.title, substr(item.raw_text, 1, 240) AS snippet, item.created_at AS createdAt`;
const scopedMemoryColumns = `${memoryHitColumns}, item.scope, item.doc_id AS docId, item.section_path AS sectionPath`;
const knowledgeDocColumns = `doc.id AS docId, doc.scope, doc.workspace_id AS workspaceId, doc.room_id AS roomId, doc.title,
  doc.summary, doc.tags_json AS tagsJson, doc.source_path AS sourcePath, doc.import_root AS importRoot,
  doc.content_hash AS contentHash, doc.updated_at AS updatedAt,
  (SELECT COUNT(*) FROM memory_items WHERE doc_id = doc.id) AS sectionCount`;
const memoryPageSize = (limit: number) => Math.max(0, Math.min(100, limit));
const memoryIndexText = (text: string) => tokenizeForMemory(text).map(({ indexed }) => indexed).join(" ");
const memoryMatch = (query: string) => tokenizeForMemory(query).map(({ match }) => match).join(" AND ");

type RoleRow = Omit<RoleProfile, "avatar" | "isolateHostPlugins" | "acpArgs" | "model" | "effort" | "speedTier"> & {
  avatar: string | null;
  isolateHostPlugins: number | null;
  acpArgsJson: string;
  model: string | null;
  effort: NonNullable<RoleProfile["effort"]> | null;
  speedTier: NonNullable<RoleProfile["speedTier"]> | null;
};
type RoomRow = Omit<RoomRecord, "taskState"> & { taskStateJson: string };
type EventRow = Omit<RoomEvent, "contentText" | "payload"> & { contentText: string | null; payloadJson: string | null };
type PlanRow = Omit<PlanRecord, "constraints"> & { constraintsJson: string };
type SessionRow = Omit<RoomRoleSessionRecord, "acpSessionId" | "cwd" | "override" | "lastSeenEventId"> & {
  acpSessionId: string | null;
  cwd: string | null;
  overrideJson: string | null;
  lastSeenEventId: number | null;
};
function decodeRole({ avatar, isolateHostPlugins, acpArgsJson, model, effort, speedTier, ...fields }: RoleRow): RoleProfile {
  return {
    ...fields,
    ...(avatar !== null && { avatar }),
    ...(isolateHostPlugins !== null && { isolateHostPlugins: isolateHostPlugins === 1 }),
    acpArgs: JSON.parse(acpArgsJson) as string[],
    ...(model !== null && { model }),
    ...(effort !== null && { effort }),
    ...(speedTier !== null && { speedTier }),
  };
}

function decodeRoom({ taskStateJson, ...fields }: RoomRow): RoomRecord {
  return { ...fields, taskState: JSON.parse(taskStateJson) as TaskState };
}

function decodeEvent({ contentText, payloadJson, ...fields }: EventRow): RoomEvent {
  return {
    ...fields,
    ...(contentText !== null && { contentText }),
    ...(payloadJson !== null && { payload: JSON.parse(payloadJson) as unknown }),
  };
}

function decodeSession({ acpSessionId, cwd, overrideJson, lastSeenEventId, ...fields }: SessionRow): RoomRoleSessionRecord {
  return {
    ...fields,
    ...(acpSessionId !== null && { acpSessionId }),
    ...(cwd !== null && { cwd }),
    ...(overrideJson !== null && { override: JSON.parse(overrideJson) as RoomRoleSessionRecord["override"] }),
    ...(lastSeenEventId !== null && { lastSeenEventId }),
  };
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private transactionDepth = 0;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      this.transaction(() => {
        this.db.exec(schema);
        if (!this.db.prepare("PRAGMA table_info(workspaces)").all().some(({ name }) => name === "settings_json")) {
          this.db.exec("ALTER TABLE workspaces ADD COLUMN settings_json TEXT");
        }
        const roleFields = new Set(this.db.prepare("PRAGMA table_info(roles)").all().map(({ name }) => name));
        if (!roleFields.has("avatar")) {
          this.db.exec("ALTER TABLE roles ADD COLUMN avatar TEXT");
        }
        if (!roleFields.has("isolate_host_plugins")) {
          this.db.exec("ALTER TABLE roles ADD COLUMN isolate_host_plugins INTEGER");
        }
        const fields = new Set(this.db.prepare("PRAGMA table_info(memory_items)").all().map(({ name }) => name));
        for (const [name, definition] of Object.entries(memoryItemColumns)) {
          if (!fields.has(name)) this.db.exec(`ALTER TABLE memory_items ADD COLUMN ${name} ${definition}`);
        }
        this.db.exec(knowledgeIndexes);
        this.db.prepare(`INSERT INTO workspaces (id, name, repo_root, default_branch, created_at)
          VALUES (?, ?, ?, '', 0) ON CONFLICT (id) DO NOTHING`).run(globalMemoryWorkspace, globalMemoryWorkspace, globalMemoryWorkspace);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(action: () => T): T {
    const nested = this.transactionDepth > 0;
    this.db.exec(nested ? "SAVEPOINT store_write" : "BEGIN IMMEDIATE");
    this.transactionDepth++;
    try {
      const result = action();
      this.db.exec(nested ? "RELEASE SAVEPOINT store_write" : "COMMIT");
      return result;
    } catch (error) {
      this.db.exec(nested ? "ROLLBACK TO SAVEPOINT store_write; RELEASE SAVEPOINT store_write" : "ROLLBACK");
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private get<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.statement(sql).get(...values) as T | undefined;
  }

  private all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.statement(sql).all(...values) as T[];
  }

  listWorkspaces(): WorkspaceRecord[] {
    return this.all<WorkspaceRow>(`SELECT ${workspaceColumns} FROM workspaces WHERE id <> ? ORDER BY created_at, id`,
      globalMemoryWorkspace).map(decodeWorkspace);
  }

  getWorkspace(id: string): WorkspaceRecord | undefined {
    if (id === globalMemoryWorkspace) return;
    const workspace = this.get<WorkspaceRow>(`SELECT ${workspaceColumns} FROM workspaces WHERE id = ?`, id);
    return workspace && decodeWorkspace(workspace);
  }

  putWorkspace({ id, name, repoRoot, defaultBranch, createdAt, settings }: WorkspaceRecord): void {
    if (id === globalMemoryWorkspace) throw new Error("Reserved workspace ID");
    this.statement(`INSERT INTO workspaces (id, name, repo_root, default_branch, created_at, settings_json) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, repo_root = excluded.repo_root,
        default_branch = excluded.default_branch, settings_json = excluded.settings_json`)
      .run(id, name, repoRoot, defaultBranch, createdAt, settings ? JSON.stringify(settings) : null);
  }

  listRoles(): RoleProfile[] {
    return this.all<RoleRow>(`SELECT ${roleColumns} FROM roles ORDER BY handle`).map(decodeRole);
  }

  getRole(id: string): RoleProfile | undefined {
    const row = this.get<RoleRow>(`SELECT ${roleColumns} FROM roles WHERE id = ?`, id);
    return row && decodeRole(row);
  }

  putRole(role: RoleProfile): void {
    this.statement(`INSERT INTO roles (id, handle, display_name, avatar, acp_command, acp_args_json, model, effort, speed_tier,
      role_prompt, profile_version, default_access, isolate_host_plugins, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET handle = excluded.handle, display_name = excluded.display_name,
        avatar = excluded.avatar, acp_command = excluded.acp_command, acp_args_json = excluded.acp_args_json, model = excluded.model,
        effort = excluded.effort, speed_tier = excluded.speed_tier, role_prompt = excluded.role_prompt,
        profile_version = excluded.profile_version, default_access = excluded.default_access,
        isolate_host_plugins = excluded.isolate_host_plugins, updated_at = excluded.updated_at`)
      .run(role.id, role.handle, role.displayName, role.avatar ?? null, role.acpCommand, JSON.stringify(role.acpArgs), role.model ?? null,
        role.effort ?? null, role.speedTier ?? null, role.rolePrompt, role.profileVersion, role.defaultAccess,
        role.isolateHostPlugins === undefined ? null : Number(role.isolateHostPlugins), Date.now());
  }

  deleteRole(roleId: string): void {
    this.transaction(() => {
      this.statement("DELETE FROM room_role_sessions WHERE role_id = ?").run(roleId);
      this.statement("DELETE FROM roles WHERE id = ?").run(roleId);
    });
  }

  listRooms(): RoomRecord[];
  listRooms(workspaceId: string): Array<RoomRecord & { lastActivityId: number }>;
  listRooms(workspaceId?: string): RoomRecord[] {
    if (workspaceId === undefined) {
      return this.all<RoomRow>(`SELECT ${roomColumns} FROM rooms ORDER BY created_at, id`).map(decodeRoom);
    }
    if (workspaceId === globalMemoryWorkspace) return [];
    type ListedRoom = RoomRow & { lastActivityId: number };
    const activity = `COALESCE((SELECT id FROM events WHERE room_id = rooms.id AND kind IN
      (${roomActivityKinds.map(() => "?").join(",")}) ORDER BY id DESC LIMIT 1), 0) AS lastActivityId`;
    return this.all<ListedRoom>(`SELECT ${roomColumns}, ${activity} FROM rooms WHERE workspace_id = ? ORDER BY created_at, id`,
      ...roomActivityKinds, workspaceId).map(({ lastActivityId, ...room }) => ({ ...decodeRoom(room), lastActivityId }));
  }

  getRoom(id: string): RoomRecord | undefined {
    const row = this.get<RoomRow>(`SELECT ${roomColumns} FROM rooms WHERE id = ?`, id);
    return row && decodeRoom(row);
  }

  createRoom({ id, workspaceId, title, status, taskState, createdAt, updatedAt }: RoomRecord): void {
    if (workspaceId === globalMemoryWorkspace) throw new Error("Reserved workspace ID");
    this.statement(`INSERT INTO rooms (id, workspace_id, title, status, mandate_epoch, active_plan_version, task_branch,
      worktree_path, base_commit_sha, task_state_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, workspaceId, title, status, taskState.mandateEpoch, taskState.activePlanVersion,
        taskState.taskBranch ?? null, taskState.worktreePath ?? null, taskState.baseCommitSha ?? null,
        JSON.stringify(taskState), createdAt, updatedAt);
  }

  updateRoom({ id, title, status, taskState, updatedAt }: RoomRecord): void {
    this.statement(`UPDATE rooms SET title = ?, status = ?, mandate_epoch = ?, active_plan_version = ?, task_branch = ?,
      worktree_path = ?, base_commit_sha = ?, task_state_json = ?, updated_at = ? WHERE id = ?`)
      .run(title, status, taskState.mandateEpoch, taskState.activePlanVersion, taskState.taskBranch ?? null,
        taskState.worktreePath ?? null, taskState.baseCommitSha ?? null, JSON.stringify(taskState), updatedAt, id);
  }

  deleteRoom(roomId: string): void {
    this.transaction(() => {
      this.statement("DELETE FROM memory_items WHERE room_id = ?").run(roomId);
      this.statement("DELETE FROM plans WHERE room_id = ?").run(roomId);
      this.statement("DELETE FROM room_role_sessions WHERE room_id = ?").run(roomId);
      this.statement("DELETE FROM events WHERE room_id = ?").run(roomId);
      this.statement("DELETE FROM rooms WHERE id = ?").run(roomId);
    });
  }

  appendEvent(room: RoomRecord, event: RoomEventInput): RoomEvent {
    const row = this.statement(`INSERT INTO events (room_id, workspace_id, seq, kind, actor_type, actor_id, mandate_epoch,
      content_text, payload_json, created_at)
      VALUES (?, ?, COALESCE((SELECT MAX(seq) FROM events WHERE room_id = ?), 0) + 1, ?, ?, ?, ?, ?, ?, ?)
      RETURNING ${eventColumns}`).get(room.id, room.workspaceId, room.id, event.kind, event.actorType, event.actorId,
      event.mandateEpoch ?? room.taskState.mandateEpoch, event.contentText ?? null, JSON.stringify(event.payload) ?? null,
      Date.now()) as EventRow;
    return decodeEvent(row);
  }

  listEvents(roomId: string, afterId = 0): RoomEvent[] {
    return this.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND id > ? ORDER BY id`, roomId, afterId)
      .map(decodeEvent);
  }

  listRoomEventsByKind(roomId: string, kind: RoomEventKind): RoomEvent[] {
    return this.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND kind = ? ORDER BY id DESC`, roomId, kind)
      .map(decodeEvent);
  }

  roomEventPage(roomId: string, beforeId: number | undefined, limit: number): { events: RoomEvent[]; hasMoreEvents: boolean } {
    const rows = beforeId === undefined
      ? this.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? ORDER BY id DESC LIMIT ?`, roomId, limit + 1)
      : this.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?`, roomId, beforeId, limit + 1);
    return { events: rows.slice(0, limit).reverse().map(decodeEvent), hasMoreEvents: rows.length > limit };
  }

  roomEventCursor(roomId: string): number {
    return this.get<{ id: number }>("SELECT id FROM events WHERE room_id = ? ORDER BY id DESC LIMIT 1", roomId)?.id ?? 0;
  }

  promptEvents(roomId: string, afterId: number, throughEpoch: number): RoomEvent[] {
    return this.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND id > ? AND mandate_epoch <= ?
      AND content_text <> '' ORDER BY id DESC LIMIT 20`, roomId, afterId, throughEpoch).reverse().map(decodeEvent);
  }

  readonlyResumeSource(roomId: string): RoomEvent | undefined {
    const row = this.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND
      (kind IN ('direct_start', 'plan_adopted', 'commit_created') OR kind = 'human_message' AND
      json_extract(payload_json, '$.intent') IN ('discuss', 'coordinate', 'interrupt', 'leader')) ORDER BY id DESC LIMIT 1`, roomId);
    return row && decodeEvent(row);
  }

  latestRestart(roomId: string): RoomEvent | undefined {
    const row = this.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND kind = 'restart_detected'
      ORDER BY id DESC LIMIT 1`, roomId);
    return row && decodeEvent(row);
  }

  getEvent(workspaceId: string, eventId: number): RoomEvent | undefined {
    const row = this.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE workspace_id = ? AND id = ?`, workspaceId, eventId);
    return row && decodeEvent(row);
  }

  hasMemoryUndo(roomId: string, eventId: number): boolean {
    return this.get("SELECT 1 FROM events WHERE room_id = ? AND kind = 'memory.undone' AND json_extract(payload_json, '$.eventId') = ? LIMIT 1",
      roomId, eventId) !== undefined;
  }

  hasNewerMemoryUpdate(entryId: string, eventId: number): boolean {
    return this.get(`SELECT 1 FROM events AS update_event
      WHERE update_event.id > ? AND update_event.kind = 'memory.updated' AND json_extract(update_event.payload_json, '$.entryId') = ?
        AND NOT EXISTS (
          SELECT 1 FROM events AS undo_event
          WHERE undo_event.room_id = update_event.room_id AND undo_event.kind = 'memory.undone'
            AND json_extract(undo_event.payload_json, '$.eventId') = update_event.id
        )
      LIMIT 1`, eventId, entryId) !== undefined;
  }

  getMessageImage(roomId: string, id: string): MessageImage | undefined {
    const row = this.get<{ value: string }>(`SELECT image.value FROM events, json_each(events.payload_json, '$.attachments') AS image
      WHERE events.room_id = ? AND events.kind = 'human_message' AND json_extract(image.value, '$.id') = ? LIMIT 1`, roomId, id);
    return row && JSON.parse(row.value) as MessageImage;
  }

  putWorkspaceToolGrant(workspaceId: string, grantKey: string, label: string): void {
    this.statement(`INSERT INTO workspace_tool_grants (workspace_id, grant_key, label, created_at)
      VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, grant_key) DO NOTHING`).run(workspaceId, grantKey, label, Date.now());
  }

  hasWorkspaceToolGrant(workspaceId: string, grantKey: string): boolean {
    return this.statement("SELECT 1 FROM workspace_tool_grants WHERE workspace_id = ? AND grant_key = ?")
      .get(workspaceId, grantKey) !== undefined;
  }

  listWorkspaceToolGrants(workspaceId: string): WorkspaceToolGrant[] {
    return this.all<WorkspaceToolGrant>(`SELECT workspace_id AS workspaceId, grant_key AS grantKey, label, created_at AS createdAt
      FROM workspace_tool_grants WHERE workspace_id = ? ORDER BY created_at DESC, grant_key`, workspaceId);
  }

  deleteWorkspaceToolGrant(workspaceId: string, grantKey: string): boolean {
    return !!this.statement("DELETE FROM workspace_tool_grants WHERE workspace_id = ? AND grant_key = ?")
      .run(workspaceId, grantKey).changes;
  }

  getPlan(roomId: string): PlanRecord | undefined {
    const row = this.get<PlanRow>(`SELECT ${planColumns} FROM plans WHERE room_id = ? AND status = 'active'`, roomId);
    if (row) {
      const { constraintsJson, ...fields } = row;
      return { ...fields, constraints: JSON.parse(constraintsJson) as string[] };
    }
  }

  latestPlanVersion(roomId: string): number {
    const row = this.statement("SELECT COALESCE(MAX(version), 0) AS version FROM plans WHERE room_id = ?")
      .get(roomId) as { version: number };
    return row.version;
  }

  supersedePlan(roomId: string): void {
    this.statement("UPDATE plans SET status = 'superseded' WHERE room_id = ? AND status = 'active'").run(roomId);
  }

  adoptPlan(plan: PlanRecord): void {
    this.transaction(() => {
      this.supersedePlan(plan.roomId);
      this.statement(`INSERT INTO plans (id, room_id, version, source_event_id, summary_md, constraints_json, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`).run(plan.id, plan.roomId, plan.version, plan.sourceEventId, plan.summaryMd,
        JSON.stringify(plan.constraints), plan.createdAt);
    });
  }

  getRoomRoleSession(roomId: string, roleId: string): RoomRoleSessionRecord | undefined {
    const row = this.get<SessionRow>(`SELECT ${sessionColumns} FROM room_role_sessions WHERE room_id = ? AND role_id = ?`,
      roomId, roleId);
    return row && decodeSession(row);
  }

  listRoomRoleSessions(roomId: string): RoomRoleSessionRecord[] {
    return this.all<SessionRow>(`SELECT ${sessionColumns} FROM room_role_sessions WHERE room_id = ? ORDER BY role_id`, roomId)
      .map(decodeSession);
  }

  putRoomRoleSession(session: RoomRoleSessionRecord): void {
    this.statement(`INSERT INTO room_role_sessions (room_id, role_id, acp_session_id, cwd, profile_version, override_json,
      last_seen_event_id, session_status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (room_id, role_id) DO UPDATE SET acp_session_id = excluded.acp_session_id, cwd = excluded.cwd,
        profile_version = excluded.profile_version, override_json = excluded.override_json, last_seen_event_id = excluded.last_seen_event_id,
        session_status = excluded.session_status, updated_at = excluded.updated_at`)
      .run(session.roomId, session.roleId, session.acpSessionId ?? null, session.cwd ?? null, session.profileVersion,
        JSON.stringify(session.override) ?? null, session.lastSeenEventId ?? null, session.sessionStatus, session.updatedAt);
  }

  indexMemory(item: MemoryItemInput): number {
    let roomId = item.roomId;
    if (item.sourceEventId !== undefined) {
      const source = this.get<{ roomId: string }>("SELECT room_id AS roomId FROM events WHERE workspace_id = ? AND id = ?",
        item.workspaceId, item.sourceEventId);
      if (!source || (roomId !== undefined && roomId !== source.roomId)) {
        throw new Error("Memory source event must belong to the supplied workspace and room");
      }
      roomId = source.roomId;
    }
    const indexedText = memoryIndexText(`${item.title}\n${item.rawText}`);
    const row = this.statement(`INSERT INTO memory_items (workspace_id, room_id, source_event_id, source_kind, title,
      raw_text, indexed_text, file_refs_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, source_event_id, source_kind) DO UPDATE SET title = excluded.title,
        raw_text = excluded.raw_text, indexed_text = excluded.indexed_text, file_refs_json = excluded.file_refs_json
      RETURNING id`).get(item.workspaceId, roomId ?? null, item.sourceEventId ?? null, item.sourceKind, item.title,
      item.rawText, indexedText, JSON.stringify(item.fileRefs ?? []), Date.now()) as { id: number };
    return row.id;
  }

  searchMemory(workspaceId: string, query: string, limit = 10): MemoryHit[] {
    return this.searchScopedMemory({ workspaceId }, query, "workspace", limit)
      .map(({ scope, docId, sectionId, sectionPath, ...hit }) => hit);
  }

  private knowledgeRows(context: MemoryContext, scope: MemoryScopeFilter, limit: number, offset: number): KnowledgeDocRow[] {
    const visible = visibleMemory(context, scope, "doc");
    return this.all<KnowledgeDocRow>(`SELECT ${knowledgeDocColumns} FROM knowledge_docs AS doc WHERE ${visible.sql}
      ORDER BY doc.updated_at DESC, doc.id LIMIT ? OFFSET ?`, ...visible.values, memoryPageSize(limit), Math.max(0, offset));
  }

  listKnowledge(context: MemoryContext, scope: MemoryScopeFilter, limit = 20, offset = 0): KnowledgeDoc[] {
    return this.knowledgeRows(context, scope, limit, offset).map(decodeKnowledgeDoc);
  }

  listKnowledgeIndex(context: MemoryContext, scope: MemoryScopeFilter, limit = 20, offset = 0): KnowledgeDocIndex[] {
    return this.knowledgeRows(context, scope, limit, offset).map(decodeKnowledgeIndex);
  }

  private findKnowledge(context: MemoryContext, docId: string): KnowledgeDocRow | undefined {
    const visible = visibleMemory(context, "all", "doc");
    return this.get<KnowledgeDocRow>(`SELECT ${knowledgeDocColumns} FROM knowledge_docs AS doc
      WHERE doc.id = ? AND ${visible.sql}`, docId, ...visible.values);
  }

  getKnowledgeDocSource(context: MemoryContext, docId: string): KnowledgeDocSource | undefined {
    const row = this.findKnowledge(context, docId);
    return row && decodeKnowledgeSource(row);
  }

  memoryProfileRevision(docId: string): string | undefined {
    return this.get<{ revision: string }>("SELECT content_hash AS revision FROM knowledge_docs WHERE id = ?", docId)?.revision;
  }

  putMemoryProfile(docId: string, input?: KnowledgeDocInput): void {
    if (!input) {
      this.statement("DELETE FROM knowledge_docs WHERE id = ?").run(docId);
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
    return this.transaction(() => {
      const prior = managedId ? this.get<KnowledgeDocRow>(`SELECT ${knowledgeDocColumns} FROM knowledge_docs AS doc WHERE doc.id = ?`, managedId)
        : sourcePath === undefined ? undefined : this.get<KnowledgeDocRow>(`SELECT ${knowledgeDocColumns}
        FROM knowledge_docs AS doc WHERE doc.scope = ? AND doc.workspace_id = ? AND doc.room_id IS ? AND doc.source_path = ?`,
        scope, workspaceId, roomId, sourcePath);
      const importRoot = input.importRoot ?? prior?.importRoot ?? null;
      const sameContent = prior?.contentHash === contentHash;
      if (sameContent && prior.title === title && prior.summary === summary && prior.tagsJson === tagsJson && prior.importRoot === importRoot) {
        return { doc: decodeKnowledgeDoc(prior), status: "unchanged" };
      }
      const docId = managedId ?? prior?.docId ?? randomUUID();
      const updatedAt = Date.now();
      this.statement(`INSERT INTO knowledge_docs (id, workspace_id, room_id, scope, title, summary, tags_json,
        source_path, import_root, content_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET title = excluded.title, summary = excluded.summary, tags_json = excluded.tags_json,
          import_root = excluded.import_root, content_hash = excluded.content_hash, updated_at = excluded.updated_at`)
        .run(docId, workspaceId, roomId, scope, title, summary, tagsJson, sourcePath ?? null, importRoot, contentHash, updatedAt);

      const keywords = `${title}\n${tags.join(" ")}\n`;
      const indexedSection = (path: string, heading: string, text: string) => memoryIndexText(`${keywords}${path}\n${heading}\n${text}`);
      if (!sameContent) {
        if (prior) this.statement("DELETE FROM memory_items WHERE doc_id = ?").run(docId);
        const insert = this.statement(`INSERT INTO memory_items (workspace_id, room_id, source_kind, title, raw_text,
          indexed_text, file_refs_json, created_at, scope, doc_id, section_path, section_order, summary)
          VALUES (?, ?, 'imported', ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?)`);
        sections.forEach((item, order) => {
          insert.run(workspaceId, roomId, item.title, item.text, indexedSection(item.sectionPath, item.title, item.text),
            updatedAt, scope, docId, item.sectionPath, order, item.summary);
        });
      } else if (prior.title !== title || prior.tagsJson !== tagsJson) {
        const rows = this.all<{ id: number; path: string; title: string; text: string }>(`SELECT id, section_path AS path,
          title, raw_text AS text FROM memory_items WHERE doc_id = ?`, docId);
        const update = this.statement("UPDATE memory_items SET indexed_text = ? WHERE id = ?");
        for (const row of rows) update.run(indexedSection(row.path, row.title, row.text), row.id);
      }
      return { status: prior ? "updated" : "imported", doc: { docId, scope, title, summary, tags, updatedAt,
        sectionCount: sameContent ? prior.sectionCount : sections.length, ...(sourcePath !== undefined && { sourcePath }) } };
    });
  }

  deleteMissingKnowledge(context: MemoryContext, scope: "workspace" | "global", importRoot: string, sourcePaths: readonly string[]): number {
    const visible = visibleMemory(context, scope, "doc");
    const deleted = this.statement(`DELETE FROM knowledge_docs AS doc WHERE ${visible.sql} AND doc.import_root = ?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value = doc.source_path)`)
      .run(...visible.values, importRoot, JSON.stringify(sourcePaths));
    return Number(deleted.changes);
  }

  deleteKnowledgeDoc(context: MemoryContext, docId: string): boolean {
    if (docId.startsWith(memoryProfileDocPrefix)) return false;
    const visible = visibleMemory(context, "all", "doc");
    return !!this.statement(`DELETE FROM knowledge_docs AS doc WHERE doc.id = ? AND ${visible.sql}`).run(docId, ...visible.values).changes;
  }

  deleteMemoryItem(context: MemoryContext, id: number): boolean {
    const visible = visibleMemory(context, "all", "item");
    return !!this.statement(`DELETE FROM memory_items AS item WHERE item.id = ? AND ${visible.sql}
      AND (item.doc_id IS NULL OR item.doc_id NOT LIKE ?)`).run(id, ...visible.values, memoryProfileDocPrefix + "%").changes;
  }

  searchScopedMemory(context: MemoryContext, query: string, scope: MemoryScopeFilter, limit = 20, offset = 0): ScopedMemoryHit[] {
    const match = memoryMatch(query);
    if (!match) return [];
    const visible = visibleMemory(context, scope, "item");
    return this.all<ScopedMemoryRow>(`SELECT ${scopedMemoryColumns} FROM memory_fts
      JOIN memory_items AS item ON item.id = memory_fts.rowid WHERE memory_fts MATCH ? AND ${visible.sql}
      ORDER BY bm25(memory_fts), item.id DESC LIMIT ? OFFSET ?`, match, ...visible.values, memoryPageSize(limit), Math.max(0, offset))
      .map(decodeScopedMemory);
  }

  readMemorySection(context: MemoryContext, selector: MemorySectionSelector): MemorySectionResult | undefined {
    const visible = visibleMemory(context, "all", "item");
    const select = `SELECT ${scopedMemoryColumns}, item.raw_text AS text FROM memory_items AS item`;
    type SectionRow = ScopedMemoryRow & { text: string };
    if (selector.itemId !== undefined) {
      const row = this.get<SectionRow>(`${select} WHERE item.id = ? AND ${visible.sql}`, selector.itemId, ...visible.values);
      return row && sectionResult(decodeScopedMemory(row), row.text);
    }
    if (selector.docId === undefined) return;
    const doc = this.findKnowledge(context, selector.docId);
    if (!doc) return;
    if (selector.sectionPath !== undefined) {
      const row = this.get<SectionRow>(`${select} WHERE item.doc_id = ? AND item.section_path = ? AND ${visible.sql}
        ORDER BY item.section_order LIMIT 1`, doc.docId, selector.sectionPath, ...visible.values);
      return row && sectionResult(decodeScopedMemory(row), row.text);
    }
    const rows = this.statement(`SELECT item.id AS sectionId, item.section_path AS sectionPath, item.title, item.summary
      FROM memory_items AS item WHERE item.doc_id = ? AND ${visible.sql} ORDER BY item.section_order`)
      .iterate(doc.docId, ...visible.values) as Iterable<SectionIndexItem>;
    return indexResult(decodeKnowledgeIndex(doc), rows);
  }
}
