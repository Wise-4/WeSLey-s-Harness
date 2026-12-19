import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { DecisionCard, DecisionInput, MemoryCandidate, RoomHistoryContext, RoomHistoryPage } from "@myharness/shared";
import { summarizeWorkerCombinations, type AttributedWorkerFeedback, type RecordedWorkerAttempt, type WorkerExecutionSnapshot } from "../../../shared/src/worker-evidence.js";
import type { MemoryProfileEvidence } from "../../../shared/src/memory-evidence.js";
import { workerFeedbackSampleSize, type RoomMilestone, type WorkMilestone, type AgentHistoryDetail, type AgentHistoryEntry, type AgentHistoryPage,
  type AgentParticipant, type DiffReviewNote, type TurnActivity, type KnowledgeDoc, type KnowledgeDocIndex, type MemoryContext, type MemoryScopeFilter, type MemorySectionResult, type MemorySectionSelector,
  type MessageImage, type RoleProfile, type RoomEvent, type RoomEventKind, type RoomQueueItem, type RoomRecord, type RoomRoleOverride, type RoomSearchPage,
  type ScopedMemoryHit, type TaskState, type TeamConfig, type WorkerAttempt, type WorkerExperience,
  type WorkerFailure, type WorkerOutcome, type WorkerTestEvidence, type WorkspaceRecord, type WorkspaceSettings } from "@myharness/shared";
import type { WorkspaceProject } from "@myharness/shared";
import { decodeKnowledgeDoc, decodeKnowledgeIndex, decodeKnowledgeSource, decodeScopedMemory, globalMemoryWorkspace, indexResult,
  memoryOwner, memoryProfileDocPrefix, sectionResult, visibleMemory, type KnowledgeDocInput, type KnowledgeDocRow, type KnowledgeDocSource,
  type ScopedMemoryRow, type SectionIndexItem } from "./knowledge.js";
import { buildSearchMatch, indexSearchText } from "./memory-tokenizer.js";
import { preferenceKind, repeatedPreference, samePreference, sensitive, reusableHistory, unrecorded } from "./memory-safety.js";
import { dialogueText, roomActivityKinds, roomMilestoneLabels, suggestedTeam, type AcpConfigOptionView, type OperatorInstructions } from "@myharness/shared";
import { backfillRoomSearch, backfillTaskMemory, candidateSchema, knowledgeIndexes, memoryItemColumns, roomSearchSchema, schema } from "./schema.js";
import { TaskIndex } from "./task-index.js";
import type { WorkAttemptReceipt } from "../../../shared/src/work-context.js";

export type { KnowledgeDocInput, KnowledgeDocSource } from "./knowledge.js";

export type { RoomEvent, RoomRecord, WorkspaceRecord };

export type RoomEventInput = Pick<RoomEvent, "actorType" | "actorId" | "contentText" | "payload"> & {
  kind: RoomEventKind;
  mandateEpoch?: number;
};

export interface RoomRoleSessionRecord {
  roomId: string;
  roleId: string;
  acpSessionId?: string;
  cwd?: string;
  profileVersion: number;
  override?: Pick<RoomRoleOverride, "model" | "effort" | "speedTier">;
  lastSeenEventId?: number;
  routingContext?: string;
  memoryDigest?: string;
  sessionStatus: string;
  updatedAt: number;
}

export interface MemoryItemInput {
  workspaceId: string;
  roomId?: string;
  sourceEventId?: number;
  sourceKind: Exclude<ScopedMemoryHit["sourceKind"], "message">;
  title: string;
  rawText: string;
  fileRefs?: string[];
}

export type MemoryHit = Omit<ScopedMemoryHit, "scope" | "docId" | "sectionId" | "sectionPath">;

const pendingCandidate = `state='pending' AND (workspace_id=? OR
  target='preference' AND workspace_id IS NULL AND room_id IS NULL AND source_event_id IS NULL)`;
const candidateColumns = `id,target,key,content,reason,created_at AS createdAt,
  room_id AS roomId,source_event_id AS sourceEventId,previous_json AS previousJson`;
type CandidateRow = MemoryCandidate & { previousJson: string | null };
function decodeCandidate({ roomId, sourceEventId, previousJson, ...item }: CandidateRow): MemoryCandidate {
  return { ...item, ...(roomId && { roomId, sourceEventId }),
    ...(previousJson && { previous: JSON.parse(previousJson) as MemoryCandidate["previous"] }) };
}

const workspaceColumns = "id, name, repo_root AS repoRoot, default_branch AS defaultBranch, created_at AS createdAt, settings_json AS settingsJson, deleted_at AS deletedAt";
type WorkspaceRow = Omit<WorkspaceRecord, "settings" | "projects"> & { settingsJson: string | null };
type WorkspaceProjectRow = Omit<WorkspaceProject, "settings"> & { settingsJson: string | null };
const decodeProject = ({ settingsJson, ...project }: WorkspaceProjectRow): WorkspaceProject =>
  ({ ...project, settings: settingsJson === null ? undefined : JSON.parse(settingsJson) as WorkspaceSettings });
const decodeWorkspace = (row: WorkspaceRow, projects: WorkspaceProject[]): WorkspaceRecord => {
  const { settingsJson, ...workspace } = row;
  const primary = projects[0];
  return { ...workspace, repoRoot: primary?.repoRoot ?? workspace.repoRoot,
    defaultBranch: primary?.defaultBranch ?? workspace.defaultBranch,
    settings: primary?.settings ?? (settingsJson === null ? undefined : JSON.parse(settingsJson) as WorkspaceSettings),
    projects };
};
const roleColumns = `id, handle, display_name AS displayName, avatar, acp_command AS acpCommand, acp_args_json AS acpArgsJson,
  model, effort, speed_tier AS speedTier, role_prompt AS rolePrompt, profile_version AS profileVersion,
  default_access AS defaultAccess, isolate_host_plugins AS isolateHostPlugins, routing_json AS routingJson`;
const roomColumns = `id, workspace_id AS workspaceId, project_root AS projectRoot, title, status, task_state_json AS taskStateJson,
  created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt`;
const eventFields = `id, room_id AS roomId, workspace_id AS workspaceId, seq, kind, actor_type AS actorType,
  actor_id AS actorId, mandate_epoch AS mandateEpoch, content_text AS contentText, created_at AS createdAt`;
const eventColumns = `${eventFields}, payload_json AS payloadJson`;
const diffReviewColumns = `id, version, head, task_branch AS taskBranch, anchor_json AS anchorJson, body, revision,
  dispatch_event_id AS dispatchEventId, remediation_head AS remediationHead, unchanged, resolved_head AS resolvedHead`;
type DiffReviewRow = Pick<DiffReviewNote, "id" | "version" | "head" | "taskBranch" | "body" | "revision"> & {
  anchorJson: string; dispatchEventId: number | null; remediationHead: string | null; unchanged: number; resolvedHead: string | null;
};
const decodeDiffReviewNote = ({ anchorJson, dispatchEventId, remediationHead, unchanged, resolvedHead, ...note }: DiffReviewRow): DiffReviewNote =>
  ({ ...note, anchor: JSON.parse(anchorJson) as DiffReviewNote["anchor"], dispatchEventId: dispatchEventId ?? undefined,
    remediationHead: remediationHead ?? undefined, unchanged: unchanged ? true : undefined, resolvedHead: resolvedHead ?? undefined });
const agentHistoryKinds = "'agent_message', 'agent_assigned', 'agent_artifact', 'tool_denied'";
const agentHistorySystemKinds = "'agent_silent', 'test_result'";
const sessionColumns = `room_id AS roomId, role_id AS roleId, acp_session_id AS acpSessionId, cwd,
  profile_version AS profileVersion, override_json AS overrideJson, last_seen_event_id AS lastSeenEventId,
  routing_context AS routingContext, session_status AS sessionStatus, updated_at AS updatedAt`;
const memoryHitColumns = `item.id, item.room_id AS roomId, item.source_event_id AS sourceEventId,
  item.source_kind AS sourceKind, item.title, substr(item.raw_text, 1, 240) AS snippet, item.created_at AS createdAt`;
const scopedMemoryColumns = `${memoryHitColumns}, item.scope, item.doc_id AS docId, item.section_path AS sectionPath`;
const knowledgeDocColumns = `doc.id AS docId, doc.scope, doc.workspace_id AS workspaceId, doc.room_id AS roomId, doc.title,
  doc.summary, doc.tags_json AS tagsJson, doc.source_path AS sourcePath, doc.import_root AS importRoot,
  doc.content_hash AS contentHash, doc.updated_at AS updatedAt, doc.archived_at AS archivedAt,
  (SELECT COUNT(*) FROM memory_items WHERE doc_id = doc.id) AS sectionCount`;
const memoryPageSize = (limit: number) => Math.max(0, Math.min(100, limit));

type RoleRow = Omit<RoleProfile, "avatar" | "isolateHostPlugins" | "acpArgs" | "model" | "effort" | "speedTier"> & {
  routingJson: string | null;
  avatar: string | null;
  isolateHostPlugins: number | null;
  acpArgsJson: string;
  model: string | null;
  effort: NonNullable<RoleProfile["effort"]> | null;
  speedTier: NonNullable<RoleProfile["speedTier"]> | null;
};
type RoomRow = Omit<RoomRecord, "taskState"> & { taskStateJson: string };
type EventRow = Omit<RoomEvent, "contentText" | "payload"> & { contentText: string | null; payloadJson: string | null };
type StoredOrganization = Omit<NonNullable<TaskState["organization"]>, "phase" | "resumePhase"> & {
  phase?: string;
  resumePhase?: string;
};
type StoredTaskState = Omit<TaskState, "organization"> & { organization?: StoredOrganization };
type SessionRow = Omit<RoomRoleSessionRecord, "acpSessionId" | "cwd" | "override" | "lastSeenEventId" | "routingContext"> & {
  acpSessionId: string | null;
  cwd: string | null;
  overrideJson: string | null;
  lastSeenEventId: number | null;
  routingContext: string | null;
};
function decodeRole({ avatar, isolateHostPlugins, acpArgsJson, model, effort, speedTier, routingJson, ...fields }: RoleRow): RoleProfile {
  return {
    ...fields,
    ...(avatar !== null && { avatar }),
    ...(isolateHostPlugins !== null && { isolateHostPlugins: isolateHostPlugins === 1 }),
    acpArgs: JSON.parse(acpArgsJson) as string[],
    ...(model !== null && { model }),
    ...(effort !== null && { effort }),
    ...(speedTier !== null && { speedTier }),
    ...(routingJson !== null && { routing: JSON.parse(routingJson) as RoleProfile["routing"] }),
  };
}

function decodeRoom({ taskStateJson, projectRoot, ...fields }: RoomRow): RoomRecord {
  return { ...fields, ...(projectRoot && { projectRoot }), taskState: JSON.parse(taskStateJson) as TaskState };
}

function decodeEvent({ contentText, payloadJson, ...fields }: EventRow): RoomEvent {
  return {
    ...fields,
    ...(contentText !== null && { contentText }),
    ...(payloadJson !== null && { payload: JSON.parse(payloadJson) as unknown }),
  };
}

function decodeSession({ acpSessionId, cwd, overrideJson, lastSeenEventId, routingContext, ...fields }: SessionRow): RoomRoleSessionRecord {
  return {
    ...fields,
    ...(acpSessionId !== null && { acpSessionId }),
    ...(cwd !== null && { cwd }),
    ...(overrideJson !== null && { override: JSON.parse(overrideJson) as RoomRoleSessionRecord["override"] }),
    ...(lastSeenEventId !== null && { lastSeenEventId }),
    ...(routingContext !== null && { routingContext }),
  };
}

export class Store {
  readonly tasks: TaskIndex;
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private transactionDepth = 0;

  onKnowledgeChange?: (changedItemId?: number) => void;
  onCandidatesChanged?: () => void;

  constructor(readonly dbPath: string) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.tasks = new TaskIndex(sql => this.statement(sql));
    try {
      this.db.exec("PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      this.db.function("search_text", { deterministic: true }, (text) => indexSearchText(text as string));
      this.transaction(() => {
        const needsTaskBackfill = !this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_memories'").get();
        this.db.exec(schema);
        if (needsTaskBackfill) this.db.exec(backfillTaskMemory);
        // 旧表可能在删房后复用末尾候选的 ID，旧页面的确认不能命中新记录。
        if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_candidates' AND sql NOT LIKE '%AUTOINCREMENT%'").get()) {
          this.db.exec(`ALTER TABLE memory_candidates RENAME TO previous_candidates;
            DROP INDEX memory_candidate_origin;
            DROP INDEX memory_candidates_pending;
            DROP INDEX memory_candidate_source;
            ${candidateSchema}
            INSERT INTO memory_candidates (id,target,key,workspace_id,room_id,source_event_id,content,reason,created_at,state)
            SELECT id,target,key,workspace_id,room_id,source_event_id,content,reason,created_at,state FROM previous_candidates;
            DROP TABLE previous_candidates;`);
          this.retireLegacyCandidates();
        }
        if (!this.db.prepare("PRAGMA table_info(workspaces)").all().some(({ name }) => name === "settings_json")) {
          this.db.exec("ALTER TABLE workspaces ADD COLUMN settings_json TEXT");
        }
        if (!this.db.prepare("PRAGMA table_info(workspaces)").all().some(({ name }) => name === "deleted_at")) {
          this.db.exec("ALTER TABLE workspaces ADD COLUMN deleted_at INTEGER");
        }
        const roleFields = new Set(this.db.prepare("PRAGMA table_info(roles)").all().map(({ name }) => name));
        if (!roleFields.has("avatar")) {
          this.db.exec("ALTER TABLE roles ADD COLUMN avatar TEXT");
        }
        if (!roleFields.has("isolate_host_plugins")) {
          this.db.exec("ALTER TABLE roles ADD COLUMN isolate_host_plugins INTEGER");
        }
        if (!roleFields.has("routing_json")) this.db.exec("ALTER TABLE roles ADD COLUMN routing_json TEXT");
        if (!this.db.prepare("PRAGMA table_info(room_role_sessions)").all().some(({ name }) => name === "routing_context")) {
          this.db.exec("ALTER TABLE room_role_sessions ADD COLUMN routing_context TEXT");
        }
        const attemptFields = new Set(this.db.prepare("PRAGMA table_info(worker_attempts)").all().map(({ name }) => name));
        if (!attemptFields.has("execution_json")) this.db.exec("ALTER TABLE worker_attempts ADD COLUMN execution_json TEXT");
        if (!attemptFields.has("failure_kind")) this.db.exec("ALTER TABLE worker_attempts ADD COLUMN failure_kind TEXT");
        if (!attemptFields.has("task_source_event_id")) this.db.exec("ALTER TABLE worker_attempts ADD COLUMN task_source_event_id INTEGER");
        const roomFields = new Set(this.db.prepare("PRAGMA table_info(rooms)").all().map(({ name }) => name));
        if (!roomFields.has("archived_at")) this.db.exec("ALTER TABLE rooms ADD COLUMN archived_at INTEGER");
        if (!roomFields.has("project_root")) this.db.exec("ALTER TABLE rooms ADD COLUMN project_root TEXT");
        this.db.exec(`UPDATE rooms SET project_root = (SELECT repo_root FROM workspaces WHERE id = rooms.workspace_id)
          WHERE project_root IS NULL`);
        this.db.exec(`INSERT INTO workspace_projects (workspace_id, repo_root, name, default_branch, settings_json, position, created_at)
          SELECT w.id, w.repo_root, w.name, w.default_branch, w.settings_json, 0, w.created_at
          FROM workspaces AS w WHERE w.id <> '${globalMemoryWorkspace}'
            AND NOT EXISTS (SELECT 1 FROM workspace_projects AS p WHERE p.workspace_id = w.id)`);
        const fields = new Set(this.db.prepare("PRAGMA table_info(memory_items)").all().map(({ name }) => name));
        for (const [name, definition] of Object.entries(memoryItemColumns)) {
          if (!fields.has(name)) this.db.exec(`ALTER TABLE memory_items ADD COLUMN ${name} ${definition}`);
        }
        if (!this.db.prepare("PRAGMA table_info(knowledge_docs)").all().some(({ name }) => name === "archived_at")) {
          this.db.exec("ALTER TABLE knowledge_docs ADD COLUMN archived_at INTEGER");
        }
        this.db.exec(knowledgeIndexes);
        const needsRoomSearchBackfill = !this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'room_search_entries'").get();
        this.db.exec(roomSearchSchema);
        if (needsRoomSearchBackfill) this.db.exec(backfillRoomSearch);
        this.db.prepare(`INSERT INTO workspaces (id, name, repo_root, default_branch, created_at)
          VALUES (?, ?, ?, '', 0) ON CONFLICT (id) DO NOTHING`).run(globalMemoryWorkspace, globalMemoryWorkspace, globalMemoryWorkspace);
        this.normalizeLegacyNeonState();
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

  operatorInstructions(): OperatorInstructions {
    return this.get<OperatorInstructions>("SELECT text, scope, revision FROM operator_instructions WHERE id = 1")!;
  }

  saveOperatorInstructions(text: string, scope: OperatorInstructions["scope"], expectedRevision: number): OperatorInstructions | undefined {
    return this.get<OperatorInstructions>(`UPDATE operator_instructions
      SET revision = revision + (text <> ? OR scope <> ?), text = ?, scope = ?
      WHERE id = 1 AND revision = ? RETURNING text, scope, revision`, text, scope, text, scope, expectedRevision);
  }

  workspaceProjects(workspaceId: string): WorkspaceProject[] {
    return this.all<WorkspaceProjectRow>(`SELECT repo_root AS repoRoot, name, default_branch AS defaultBranch,
      settings_json AS settingsJson, position, created_at AS createdAt FROM workspace_projects
      WHERE workspace_id = ? ORDER BY position, repo_root`, workspaceId).map(decodeProject);
  }

  listWorkspaces(includeDeleted = false): WorkspaceRecord[] {
    const rows = this.all<WorkspaceRow>(`SELECT ${workspaceColumns} FROM workspaces WHERE id <> ?${includeDeleted ? "" : " AND deleted_at IS NULL"}
      ORDER BY created_at, id`, globalMemoryWorkspace);
    const projects = new Map<string, WorkspaceProject[]>();
    for (const row of this.all<WorkspaceProjectRow & { workspaceId: string }>(`SELECT workspace_id AS workspaceId,
      repo_root AS repoRoot, name, default_branch AS defaultBranch, settings_json AS settingsJson, position, created_at AS createdAt
      FROM workspace_projects ORDER BY workspace_id, position, repo_root`)) {
      const { workspaceId, ...project } = row;
      const entries = projects.get(workspaceId) ?? [];
      entries.push(decodeProject(project));
      projects.set(workspaceId, entries);
    }
    return rows.map(row => decodeWorkspace(row, projects.get(row.id) ?? []));
  }

  getWorkspace(id: string, includeDeleted = false): WorkspaceRecord | undefined {
    if (id === globalMemoryWorkspace) return;
    const workspace = this.get<WorkspaceRow>(`SELECT ${workspaceColumns} FROM workspaces WHERE id = ?${includeDeleted ? "" : " AND deleted_at IS NULL"}`, id);
    return workspace && decodeWorkspace(workspace, this.workspaceProjects(id));
  }

  putWorkspace(workspace: WorkspaceRecord, storageRoot?: string): void {
    const { id, name, repoRoot, defaultBranch, createdAt, settings } = workspace;
    const projects = workspace.projects ?? [{ repoRoot, name, defaultBranch, createdAt, position: 0, settings }];
    if (id === globalMemoryWorkspace) throw new Error("Reserved workspace ID");
    const primary = projects[0];
    const stored = this.get<{ repoRoot: string }>("SELECT repo_root AS repoRoot FROM workspaces WHERE id = ?", id)?.repoRoot;
    const preferred = projects.length === 1 ? primary?.repoRoot : undefined;
    const occupied = preferred
      ? this.get<{ id: string }>("SELECT id FROM workspaces WHERE repo_root = ? AND id <> ?", preferred, id)
      : undefined;
    const key = storageRoot ?? (projects.length === 1
      ? preferred && !occupied ? preferred : "__workspace__:" + id
      : stored?.startsWith("__workspace__:") ? stored : "__workspace__:" + id);
    this.transaction(() => {
      this.statement(`INSERT INTO workspaces (id, name, repo_root, default_branch, created_at, settings_json, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, repo_root = excluded.repo_root, default_branch = excluded.default_branch,
          settings_json = excluded.settings_json`)
        .run(id, name, key, primary?.defaultBranch ?? defaultBranch, createdAt,
          (primary?.settings ?? settings) ? JSON.stringify(primary?.settings ?? settings) : null, workspace.deletedAt ?? null);
      this.replaceWorkspaceProjects(id, projects);
    });
  }

  replaceWorkspaceProjects(workspaceId: string, projects: readonly WorkspaceProject[]): void {
    this.statement("DELETE FROM workspace_projects WHERE workspace_id = ?").run(workspaceId);
    const insert = this.statement(`INSERT INTO workspace_projects (workspace_id, repo_root, name, default_branch, settings_json, position, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const [position, project] of projects.entries()) {
      insert.run(workspaceId, project.repoRoot, project.name, project.defaultBranch,
        project.settings ? JSON.stringify(project.settings) : null, position, project.createdAt);
    }
  }

  setWorkspaceDeleted(id: string, deletedAt: number | null): void {
    this.statement("UPDATE workspaces SET deleted_at = ? WHERE id = ?").run(deletedAt, id);
  }

  listRoles(): RoleProfile[] {
    return this.all<RoleRow>(`SELECT ${roleColumns} FROM roles ORDER BY handle`).map(decodeRole);
  }

  /** At most one indexed lookup per registered role. Only picker options can leave the original room. */
  recentRoleOptions(command: string, args: string[]) {
    const rows = this.all<{ roleId: string; profileVersion: number; options: string | null }>(`
      SELECT r.id AS roleId, r.profile_version AS profileVersion, json_extract(e.payload_json,'$.configOptions') AS options
      FROM roles r JOIN events e ON e.id=(
        SELECT id FROM events WHERE actor_id=r.id AND kind='agent_message' ORDER BY id DESC LIMIT 1
      ) WHERE r.acp_command=? AND r.acp_args_json=?
        AND coalesce(json_extract(e.payload_json,'$.profileVersion'),1)=r.profile_version`, command, JSON.stringify(args));
    return rows.flatMap(({roleId, profileVersion, options}) => {
      if (!options) return [];
      const configOptions = (JSON.parse(options) as AcpConfigOptionView[])
        .filter(({key}) => key === "model" || key === "effort" || key === "speed");
      return configOptions.length ? [{ roleId, profileVersion, configOptions }] : [];
    });
  }

  defaultTeam(): TeamConfig | undefined {
    const team = suggestedTeam(this.listRoles());
    if (team.astraRoleId) return team;
  }

  getRole(id: string): RoleProfile | undefined {
    const row = this.get<RoleRow>(`SELECT ${roleColumns} FROM roles WHERE id = ?`, id);
    return row && decodeRole(row);
  }

  putRole(role: RoleProfile): void {
    this.statement(`INSERT INTO roles (id, handle, display_name, avatar, acp_command, acp_args_json, model, effort, speed_tier,
      role_prompt, profile_version, default_access, isolate_host_plugins, routing_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET handle = excluded.handle, display_name = excluded.display_name,
        avatar = excluded.avatar, acp_command = excluded.acp_command, acp_args_json = excluded.acp_args_json, model = excluded.model,
        effort = excluded.effort, speed_tier = excluded.speed_tier, role_prompt = excluded.role_prompt,
        profile_version = excluded.profile_version, default_access = excluded.default_access,
        isolate_host_plugins = excluded.isolate_host_plugins, routing_json = excluded.routing_json, updated_at = excluded.updated_at`)
      .run(role.id, role.handle, role.displayName, role.avatar ?? null, role.acpCommand, JSON.stringify(role.acpArgs), role.model ?? null,
        role.effort ?? null, role.speedTier ?? null, role.rolePrompt, role.profileVersion, role.defaultAccess,
        role.isolateHostPlugins === undefined ? null : Number(role.isolateHostPlugins), JSON.stringify(role.routing) ?? null, Date.now());
  }

  startWorkerAttempt(room: RoomRecord, roleId: string, attempt: Pick<WorkerAttempt, "nodeId" | "turnId" | "startedAt" | "reworkOf">,
    source = room.taskState.taskSourceEventId): void {
    this.statement(`INSERT INTO worker_attempts (workspace_id, room_id, role_id, node_id, turn_id, started_at, rework_of, task_source_event_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (turn_id) DO NOTHING`)
      .run(room.workspaceId, room.id, roleId, attempt.nodeId, attempt.turnId, attempt.startedAt, attempt.reworkOf ?? null,
        source ?? null);
  }

  recordWorkerExecution(turnId: string, execution: WorkerExecutionSnapshot): void {
    this.statement("UPDATE worker_attempts SET execution_json = ? WHERE turn_id = ? AND execution_json IS NULL AND outcome IS NULL")
      .run(JSON.stringify(execution), turnId);
  }

  finishWorkerAttempt(turnId: string, outcome: WorkerOutcome, durationMs: number, failure?: WorkerFailure): void {
    this.statement("UPDATE worker_attempts SET outcome = ?, duration_ms = ?, failure_kind = ? WHERE turn_id = ? AND outcome IS NULL")
      .run(outcome, durationMs, failure ?? null, turnId);
  }

  recordWorkerTest(turnId: string, test: WorkerTestEvidence): void {
    this.statement("UPDATE worker_attempts SET test_json = ? WHERE turn_id = ? AND outcome = 'completed' AND test_json IS NULL")
      .run(JSON.stringify(test), turnId);
  }

  recordWorkerConflict(roomId: string, nodeId: string): void {
    this.statement(`UPDATE worker_attempts SET merge_conflict = 1 WHERE turn_id = (
      SELECT turn_id FROM worker_attempts WHERE room_id = ? AND node_id = ? AND outcome = 'completed'
      ORDER BY started_at DESC, rowid DESC LIMIT 1
    )`).run(roomId, nodeId);
  }

  hasFinishedWorkerAttempt(roomId: string, nodeId: string): boolean {
    return !!this.get("SELECT 1 FROM worker_attempts WHERE room_id = ? AND node_id = ? AND outcome IS NOT NULL LIMIT 1", roomId, nodeId);
  }

  workerExperience(workspaceId: string, roleId: string): WorkerExperience {
    const row = this.get<{ note: string; revision: number; updatedAt: number; sourceJson: string | null }>(`
      SELECT note, revision, updated_at AS updatedAt, source_json AS sourceJson FROM worker_experience WHERE workspace_id = ? AND role_id = ?`,
      workspaceId, roleId);
    if (!row) return { note: "", revision: 0 };
    const { sourceJson, ...experience } = row;
    return sourceJson ? { ...experience, source: JSON.parse(sourceJson) as WorkerExperience["source"] } : experience;
  }

  saveWorkerExperience(workspaceId: string, roleId: string, note: string, expectedRevision: number, source?: WorkerExperience["source"]): WorkerExperience | undefined {
    return this.transaction(() => {
      const current = this.workerExperience(workspaceId, roleId);
      if (current.revision !== expectedRevision) return;
      if (note === current.note && JSON.stringify(source) === JSON.stringify(current.source)) return current;
      const revision = current.revision + 1;
      const updatedAt = Date.now();
      this.statement(`INSERT INTO worker_experience (workspace_id, role_id, note, revision, updated_at, source_json) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (workspace_id, role_id) DO UPDATE SET note = excluded.note, revision = excluded.revision,
          updated_at = excluded.updated_at, source_json = excluded.source_json`)
        .run(workspaceId, roleId, note, revision, updatedAt, JSON.stringify(source) ?? null);
      return { note, revision, updatedAt, source };
    });
  }

  workerFeedback(workspaceId: string, roleId: string): AttributedWorkerFeedback {
    type Row = Pick<WorkerAttempt, "roomId" | "nodeId" | "turnId" | "startedAt"> & {
      outcome: WorkerOutcome | null; durationMs: number | null; testJson: string | null; conflict: number; reworkOf: string | null;
      executionJson: string | null; taskSourceEventId: number | null; failure: WorkerFailure | null;
    };
    const attempts = this.all<Row>(`
      WITH recent AS (
        SELECT room_id, node_id FROM worker_attempts WHERE workspace_id = ? AND role_id = ? GROUP BY room_id, node_id
        ORDER BY MAX(started_at) DESC, room_id, node_id LIMIT ?
      )
      SELECT room_id AS roomId, node_id AS nodeId, turn_id AS turnId, started_at AS startedAt, outcome,
        duration_ms AS durationMs, test_json AS testJson, merge_conflict AS conflict, rework_of AS reworkOf,
        execution_json AS executionJson, task_source_event_id AS taskSourceEventId, failure_kind AS failure
      FROM worker_attempts WHERE workspace_id = ? AND role_id = ? AND (room_id, node_id) IN (SELECT room_id, node_id FROM recent)
      ORDER BY started_at DESC, rowid DESC`, workspaceId, roleId, workerFeedbackSampleSize, workspaceId, roleId);
    const recorded: RecordedWorkerAttempt[] = attempts.map(({ outcome, durationMs, testJson, conflict, reworkOf, executionJson, taskSourceEventId, failure, ...attempt }) => ({
      ...attempt, ...(outcome !== null && { outcome }), ...(durationMs !== null && { durationMs }),
      ...(failure && { failure }),
      ...(testJson !== null && { test: JSON.parse(testJson) as WorkerTestEvidence }),
      conflict: !!conflict, ...(reworkOf !== null && { reworkOf }),
      ...(executionJson !== null && { execution: JSON.parse(executionJson) as WorkerExecutionSnapshot }),
      ...(taskSourceEventId !== null && { taskSourceEventId }),
    }));
    return { experience: this.workerExperience(workspaceId, roleId), attempts: recorded,
      ...(recorded.length && { combinations: summarizeWorkerCombinations(recorded) }) };
  }

  deleteRole(roleId: string): void {
    this.transaction(() => {
      this.statement("DELETE FROM room_role_sessions WHERE role_id = ?").run(roleId);
      this.statement("DELETE FROM roles WHERE id = ?").run(roleId);
    });
  }

  listRooms(): RoomRecord[];
  listRooms(workspaceId: string, archive?: "active" | "archived" | "all"): Array<RoomRecord & { lastActivityId: number }>;
  listRooms(workspaceId?: string, archive: "active" | "archived" | "all" = "active"): RoomRecord[] {
    if (workspaceId === undefined) {
      return this.all<RoomRow>(`SELECT ${roomColumns} FROM rooms ORDER BY created_at, id`).map(decodeRoom);
    }
    if (workspaceId === globalMemoryWorkspace) return [];
    type ListedRoom = RoomRow & { lastActivityId: number };
    const activity = `COALESCE((SELECT id FROM events WHERE room_id = rooms.id AND kind IN
      (${roomActivityKinds.map(() => "?").join(",")}) AND coalesce(json_extract(payload_json,'$.audience'),'') <> 'progress' ORDER BY id DESC LIMIT 1), 0) AS lastActivityId`;
    const archiveClause = archive === "all" ? "" : archive === "active" ? " AND archived_at IS NULL" : " AND archived_at IS NOT NULL";
    return this.all<ListedRoom>(`SELECT ${roomColumns}, ${activity} FROM rooms WHERE workspace_id = ?${archiveClause} ORDER BY created_at, id`,
      ...roomActivityKinds, workspaceId).map(({ lastActivityId, ...room }) => ({ ...decodeRoom(room), lastActivityId }));
  }

  searchRooms(workspaceId: string, query: string, beforeId: number, limit: number): RoomSearchPage {
    const terms = buildSearchMatch(query);
    if (!terms) return { hits: [] };
    // Intersect workspace postings inside FTS before fetching bounded snippets.
    const match = `workspace_token : "${Buffer.from(workspaceId).toString("hex")}" AND indexed_text : (${terms})`;
    const rows = this.all<RoomSearchPage["hits"][number] & { id: number }>(`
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
    const row = this.get<RoomRow>(`SELECT ${roomColumns} FROM rooms WHERE id = ?`, id);
    return row && decodeRoom(row);
  }

  listDiffReviewNotes(roomId: string): DiffReviewNote[] {
    return this.all<DiffReviewRow>(`SELECT ${diffReviewColumns} FROM diff_review_notes WHERE room_id = ? ORDER BY rowid`, roomId)
      .map(decodeDiffReviewNote);
  }

  getDiffReviewNote(roomId: string, id: string): DiffReviewNote | undefined {
    const row = this.get<DiffReviewRow>(`SELECT ${diffReviewColumns} FROM diff_review_notes WHERE room_id = ? AND id = ?`, roomId, id);
    return row && decodeDiffReviewNote(row);
  }

  addDiffReviewNote(roomId: string, note: DiffReviewNote, tree: string): boolean {
    return this.statement(`INSERT INTO diff_review_notes (room_id, id, version, head, tree, task_branch, anchor_json, body)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (room_id, version, anchor_json) DO NOTHING`)
      .run(roomId, note.id, note.version, note.head, tree, note.taskBranch, JSON.stringify(note.anchor), note.body).changes === 1;
  }

  updateDiffReviewNote(roomId: string, id: string, revision: number, body: string): boolean {
    return this.statement(`UPDATE diff_review_notes SET body = ?, revision = revision + 1
      WHERE room_id = ? AND id = ? AND revision = ? AND dispatch_event_id IS NULL`).run(body, roomId, id, revision).changes === 1;
  }

  deleteDiffReviewNote(roomId: string, id: string, revision: number): boolean {
    return this.statement(`DELETE FROM diff_review_notes WHERE room_id = ? AND id = ? AND revision = ? AND dispatch_event_id IS NULL`)
      .run(roomId, id, revision).changes === 1;
  }

  dispatchDiffReviewNote(roomId: string, id: string, revision: number, eventId: number): boolean {
    return this.statement(`UPDATE diff_review_notes SET dispatch_event_id = ?, revision = revision + 1
      WHERE room_id = ? AND id = ? AND revision = ? AND dispatch_event_id IS NULL`).run(eventId, roomId, id, revision).changes === 1;
  }

  diffReviewBaseHead(roomId: string, eventId: number): string | undefined {
    return this.get<{ head: string }>("SELECT head FROM diff_review_notes WHERE room_id = ? AND dispatch_event_id = ? LIMIT 1", roomId, eventId)?.head;
  }

  recordDiffRemediation(roomId: string, eventId: number, tree: string, commit: string): void {
    this.statement(`UPDATE diff_review_notes SET remediation_head = CASE WHEN tree <> ? THEN ? END,
      unchanged = tree = ?, revision = revision + 1
      WHERE room_id = ? AND dispatch_event_id = ? AND remediation_head IS NULL AND unchanged = 0`)
      .run(tree, commit, tree, roomId, eventId);
  }

  resolveDiffReviewNote(roomId: string, id: string, revision: number, head: string): boolean {
    return this.statement(`UPDATE diff_review_notes SET resolved_head = ?, revision = revision + 1 WHERE room_id = ?
      AND id = ? AND revision = ? AND remediation_head IS NOT NULL AND resolved_head IS NULL`)
      .run(head, roomId, id, revision).changes === 1;
  }

  createRoom({ id, workspaceId, projectRoot, title, status, taskState, createdAt, updatedAt, archivedAt }: RoomRecord): void {
    if (workspaceId === globalMemoryWorkspace) throw new Error("Reserved workspace ID");
    const root = projectRoot ?? this.workspaceProjects(workspaceId)[0]?.repoRoot ??
      this.get<{ repoRoot: string }>("SELECT repo_root AS repoRoot FROM workspaces WHERE id = ?", workspaceId)?.repoRoot;
    this.statement(`INSERT INTO rooms (id, workspace_id, project_root, title, status, mandate_epoch, task_branch,
      worktree_path, base_commit_sha, task_state_json, created_at, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, workspaceId, root ?? null, title, status, taskState.mandateEpoch,
        taskState.taskBranch ?? null, taskState.worktreePath ?? null, taskState.baseCommitSha ?? null,
        JSON.stringify(taskState), createdAt, updatedAt, archivedAt ?? null);
  }

  updateRoom({ id, title, status, taskState, updatedAt }: RoomRecord): void {
    this.statement(`UPDATE rooms SET title = ?, status = ?, mandate_epoch = ?, task_branch = ?,
      worktree_path = ?, base_commit_sha = ?, task_state_json = ?, updated_at = ? WHERE id = ?`)
      .run(title, status, taskState.mandateEpoch, taskState.taskBranch ?? null,
        taskState.worktreePath ?? null, taskState.baseCommitSha ?? null, JSON.stringify(taskState), updatedAt, id);
  }

  private normalizeLegacyNeonState(): void {
    const rooms = this.all<{ id: string; status: RoomRecord["status"]; taskStateJson: string; mandateEpoch: number }>(
      `SELECT id, status, task_state_json AS taskStateJson, mandate_epoch AS mandateEpoch FROM rooms
       WHERE json_extract(task_state_json, '$.organization.phase') = 'neon'
          OR json_extract(task_state_json, '$.organization.resumePhase') = 'neon'`);
    for (const row of rooms) {
      const state = JSON.parse(row.taskStateJson) as StoredTaskState;
      const org = state.organization;
      if (!org) continue;
      let retired = false;
      if (org.phase === "neon") {
        org.phase = "done";
        delete org.resumePhase;
        delete org.decision;
        retired = true;
      } else if (org.resumePhase === "neon") {
        if (org.phase === "decision" && state.mainline?.authorization?.status === "active" && !org.engineering?.result) {
          org.resumePhase = "astra";
        } else {
          if (org.phase === "decision") {
            org.phase = "done";
            delete org.decision;
            retired = true;
          }
          delete org.resumePhase;
        }
      }
      if (!retired) {
        this.statement("UPDATE rooms SET task_state_json = ? WHERE id = ?").run(JSON.stringify(state), row.id);
        continue;
      }
      state.mandateEpoch = (state.mandateEpoch ?? row.mandateEpoch) + 1;
      if (state.mainline?.authorization?.status === "active") {
        state.mainline = { ...state.mainline, authorization: { ...state.mainline.authorization,
          status: org.engineering?.result ? "completed" : "withdrawn" } };
      }
      const protectedProcess = !!state.processCheck || !!state.ownedProcessIds?.length;
      if (protectedProcess) state.inboxGroup = "decision";
      else {
        state.inboxGroup = state.finalCommitSha && state.finalCommitSha !== state.deliveredTaskSha ? "merge" : "idle";
        delete state.pauseReason;
      }
      this.statement("UPDATE rooms SET status = ?, mandate_epoch = ?, task_state_json = ? WHERE id = ?")
        .run(protectedProcess ? row.status : "idle", state.mandateEpoch, JSON.stringify(state), row.id);
    }
    const queued = this.all<{ id: string; inputJson: string; neonRoleId: string | null }>(
      `SELECT q.id, q.input_json AS inputJson, json_extract(r.task_state_json, '$.team.neonRoleId') AS neonRoleId
       FROM room_message_queue q JOIN rooms r ON r.id = q.room_id
       WHERE json_extract(q.input_json, '$.queuedRoute.kind') = 'neon'
          OR json_type(q.input_json, '$.queuedTarget.plan') IS NOT NULL
          OR json_type(q.input_json, '$.queuedTarget.revision') IS NOT NULL
          OR (json_extract(q.input_json, '$.queuedRoute.kind') = 'direct'
              AND json_extract(q.input_json, '$.mode') = 'work'
              AND json_extract(q.input_json, '$.queuedRoute.roleId') = json_extract(r.task_state_json, '$.team.neonRoleId'))`);
    for (const row of queued) {
      const input = JSON.parse(row.inputJson) as Record<string, unknown>;
      const queuedRoute = input.queuedRoute;
      if (!queuedRoute || typeof queuedRoute !== "object" || Array.isArray(queuedRoute)) continue;
      const route = queuedRoute as Record<string, unknown>;
      const queuedTarget = input.queuedTarget && typeof input.queuedTarget === "object" && !Array.isArray(input.queuedTarget)
        ? input.queuedTarget as Record<string, unknown> : undefined;
      const legacyRoute = route.kind === "neon";
      const legacyWork = route.kind === "direct" &&
        (queuedTarget?.plan === true || (input.mode === "work" && route.roleId === row.neonRoleId));
      if (legacyRoute) input.queuedRoute = { kind: "direct", roleId: route.roleId };
      if (legacyRoute || legacyWork) {
        input.mode = "consult";
        delete input.proposal;
        delete input.proposalRef;
        delete input.handoff;
        delete input.reviewTaskHead;
        const existing = input.queuedConversation && typeof input.queuedConversation === "object"
          ? input.queuedConversation as Record<string, unknown> : undefined;
        input.queuedConversation = { selected: existing?.selected ?? null, access: "readonly" };
      }
      if (queuedTarget) {
        if (typeof queuedTarget.taskSourceEventId === "number") input.queuedTarget = { taskSourceEventId: queuedTarget.taskSourceEventId };
        else delete input.queuedTarget;
      }
      this.statement("UPDATE room_message_queue SET input_json = ? WHERE id = ?").run(JSON.stringify(input), row.id);
    }
  }

  setRoomArchived(id: string, archivedAt: number | null, updatedAt: number): void {
    this.statement("UPDATE rooms SET archived_at = ?, updated_at = ? WHERE id = ?").run(archivedAt, updatedAt, id);
  }

  archiveRooms(roomIds: readonly string[], archivedAt: number): number {
    if (!roomIds.length) return 0;
    return Number(this.statement(`UPDATE rooms SET archived_at = ?, updated_at = ?
      WHERE archived_at IS NULL AND id IN (SELECT value FROM json_each(?))`).run(archivedAt, archivedAt, JSON.stringify(roomIds)).changes);
  }

  deleteRoom(roomId: string): void {
    this.transaction(() => {
      this.statement("DELETE FROM memory_items WHERE room_id = ?").run(roomId);
      this.statement("DELETE FROM room_role_sessions WHERE room_id = ?").run(roomId);
      this.statement("DELETE FROM events WHERE room_id = ?").run(roomId);
      this.statement("DELETE FROM rooms WHERE id = ?").run(roomId);
    });
  }

  queuedRoomIds(): string[] {
    return this.all<{ roomId: string }>("SELECT DISTINCT room_id AS roomId FROM room_message_queue").map(({ roomId }) => roomId);
  }

  queueItems(roomId: string): RoomQueueItem[] {
    return this.all<Omit<RoomQueueItem, "roleIds"> & { roleIdsJson: string }>(
      `SELECT id, text, role_ids_json AS roleIdsJson, created_at AS createdAt
       FROM room_message_queue WHERE room_id = ? ORDER BY position`, roomId)
      .map(({ roleIdsJson, ...item }) => ({ ...item, roleIds: JSON.parse(roleIdsJson) as string[] }));
  }

  queueHead(roomId: string): { id: string; input: string } | undefined {
    return this.get("SELECT id, input_json AS input FROM room_message_queue WHERE room_id = ? ORDER BY position LIMIT 1", roomId);
  }

  hasQueuedMessage(roomId: string, id?: string): boolean {
    return (id === undefined
      ? this.get("SELECT 1 FROM room_message_queue WHERE room_id = ? LIMIT 1", roomId)
      : this.get("SELECT 1 FROM room_message_queue WHERE room_id = ? AND id = ?", roomId, id)) !== undefined;
  }

  queueUsage(roomId: string): { size: number; imageBytes: number } {
    return this.get("SELECT COUNT(*) AS size, COALESCE(SUM(image_bytes), 0) AS imageBytes FROM room_message_queue WHERE room_id = ?", roomId)!;
  }

  enqueueMessage(roomId: string, item: RoomQueueItem, inputJson: string, imageBytes: number): void {
    this.statement(`INSERT INTO room_message_queue (room_id, id, text, role_ids_json, created_at, input_json, image_bytes)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(roomId, item.id, item.text, JSON.stringify(item.roleIds), item.createdAt, inputJson, imageBytes);
  }

  deleteQueuedMessages(roomId: string, id?: string): boolean {
    const result = id === undefined
      ? this.statement("DELETE FROM room_message_queue WHERE room_id = ?").run(roomId)
      : this.statement("DELETE FROM room_message_queue WHERE room_id = ? AND id = ?").run(roomId, id);
    return Number(result.changes) > 0;
  }

  appendEvent(room: RoomRecord, event: RoomEventInput): RoomEvent {
    const row = this.statement(`INSERT INTO events (room_id, workspace_id, seq, kind, actor_type, actor_id, mandate_epoch,
      content_text, payload_json, created_at)
      VALUES (?, ?, COALESCE((SELECT MAX(seq) FROM events WHERE room_id = ?), 0) + 1, ?, ?, ?, ?, ?, ?, ?)
      RETURNING ${eventColumns}`).get(room.id, room.workspaceId, room.id, event.kind, event.actorType, event.actorId,
      event.mandateEpoch ?? room.taskState.mandateEpoch, event.contentText ?? null, JSON.stringify(event.payload) ?? null,
      Date.now()) as EventRow;
    if (event.kind === "human_message" || event.kind === "agent_message") this.onKnowledgeChange?.();
    if (event.kind!=="context_prepared" && event.kind!=="agent_silent") this.tasks.onPending?.();
    return decodeEvent(row);
  }

  listRoomEventsByKind(roomId: string, kind: RoomEventKind): RoomEvent[] {
    return this.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND kind = ? ORDER BY id DESC`, roomId, kind)
      .map(decodeEvent);
  }

  roomEventPage(roomId: string, beforeId: number | undefined, limit: number): RoomHistoryPage {
    const rows = beforeId === undefined
      ? this.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? ORDER BY id DESC LIMIT ?`, roomId, limit + 1)
      : this.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?`, roomId, beforeId, limit + 1);
    const events = rows.slice(0, limit).reverse().map(decodeEvent);
    return { events, hasMoreEvents: rows.length > limit,
      ...(beforeId !== undefined && { historyContext: this.historyContext(roomId, events) }) };
  }

  // 房间事件 ID 跨房间交错，用两次有界索引查找，不能用 ID 加减推断距离。
  roomEventWindow(roomId: string, id: number, limit: number, around: boolean): RoomHistoryPage | undefined {
    const earlier = around ? Math.floor(limit / 2) : 0;
    const before = around ? this.all<EventRow>(`SELECT ${eventColumns} FROM events
      WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?`, roomId, id, earlier + 1) : [];
    const later = limit - Math.min(earlier, before.length);
    const after = this.all<EventRow>(`SELECT ${eventColumns} FROM events
      WHERE room_id = ? AND id ${around ? ">=" : ">"} ? ORDER BY id LIMIT ?`, roomId, id, later + 1);
    if (around && after[0]?.id !== id) return;
    const events = [...before.slice(0, earlier).reverse(), ...after.slice(0, later)].map(decodeEvent);
    return { events, hasMoreEvents: !around || before.length > earlier, hasNewerEvents: after.length > later,
      historyContext: this.historyContext(roomId, events) };
  }

  // 补上窗口外的结果，避免旧拍板重新变成待选、已撤销的记忆重新显示为有效。
  private historyContext(roomId: string, events: RoomEvent[]): RoomHistoryContext | undefined {
    const cards: string[] = [], updates: number[] = [];
    for (const event of events) {
      if (event.kind === "decision_requested") cards.push((event.payload as DecisionCard).id);
      if (event.kind === "memory.updated") updates.push(event.id);
    }
    if (!cards.length && !updates.length) return;
    return this.historyOutcomes(roomId, events.at(-1)!.id, cards, updates);
  }

  // 断线补查只从原事件提取拍板卡 ID 或记忆更新 ID，不读取正文。
  roomHistoryContext(roomId: string, ids: number[]): RoomHistoryContext | undefined {
    const events = this.all<{ id: number; kind: string; cardId: string }>(`SELECT id, kind,
      json_extract(payload_json, '$.id') AS cardId FROM events WHERE room_id = ?
      AND id IN (SELECT value FROM json_each(?)) AND kind IN ('decision_requested', 'memory.updated')`, roomId, JSON.stringify(ids));
    if (events.length !== ids.length) return;
    const cards: string[] = [], updates: number[] = [];
    for (const event of events) {
      if (event.kind === "decision_requested") cards.push(event.cardId);
      else updates.push(event.id);
    }
    return this.historyOutcomes(roomId, Math.min(...ids), cards, updates);
  }

  private historyOutcomes(roomId: string, last: number, cards: string[], updates: number[]): RoomHistoryContext {
    const context: RoomHistoryContext = {};
    if (cards.length) context.answers = this.all<{ cardId: string; optionId: string | null; text: string | null }>(
      `SELECT json_extract(payload_json, '$.cardId') AS cardId,
        json_extract(payload_json, '$.optionId') AS optionId, json_extract(payload_json, '$.text') AS text
      FROM events WHERE room_id = ? AND id > ? AND kind = 'human_message'
        AND json_extract(payload_json, '$.cardId') IS NOT NULL
        AND json_extract(payload_json, '$.cardId') IN (SELECT value FROM json_each(?))`, roomId, last, JSON.stringify(cards))
      .map(({ cardId, optionId, text }): DecisionInput => optionId === null
        ? { cardId, text: text! } : { cardId, optionId, ...(text !== null && { text }) });
    if (updates.length) context.undone = this.all<{ id: number }>(`SELECT json_extract(payload_json, '$.eventId') AS id
      FROM events WHERE room_id = ? AND id > ? AND kind = 'memory.undone'
        AND json_extract(payload_json, '$.eventId') IN (SELECT value FROM json_each(?))`, roomId, last, JSON.stringify(updates))
      .map(row => row.id);
    return context;
  }

  agentParticipants(roomId: string): AgentParticipant[] {
    return this.all<AgentParticipant>(`SELECT actor_id AS roleId, SUM(kind = 'agent_message') AS turns, MAX(created_at) AS lastAt
      FROM events WHERE room_id = ? AND kind IN (${agentHistoryKinds}) GROUP BY actor_id
      ORDER BY lastAt DESC, roleId`, roomId);
  }

  agentHistory(roomId: string, roleId: string, scope: { nodeId?: string; taskId?: number; legacyAncestor?: boolean },
    beforeId = Number.MAX_SAFE_INTEGER, limit = 12): AgentHistoryPage {
    const rows = this.all<Omit<AgentHistoryEntry, "hasDiff"> & { hasDiff: number }>(`WITH history AS (
      SELECT e.*, COALESCE(json_extract(payload_json, '$.nodeId'), json_extract(payload_json, '$.instanceId')) AS nodeId
      FROM events AS e WHERE room_id = ? AND id < ? AND kind IN (${agentHistoryKinds}) AND actor_id = ?
      UNION ALL
      SELECT e.*, json_extract(payload_json, '$.nodeId') AS nodeId FROM events AS e
      WHERE room_id = ? AND id < ? AND kind IN (${agentHistorySystemKinds})
        AND kind = 'agent_silent' AND json_extract(payload_json, '$.roleId') = ?
      UNION ALL
      SELECT e.*, CASE WHEN COUNT(*) = 1 THEN json_extract(node.value, '$.id') END AS nodeId
      FROM events AS e, json_each(e.payload_json, '$.history.nodes') AS node
      WHERE e.room_id = ? AND e.id < ? AND e.kind IN (${agentHistorySystemKinds}) AND e.kind = 'test_result'
        AND json_extract(node.value, '$.roleId') = ? AND (? IS NULL OR json_extract(node.value, '$.id') = ?)
      GROUP BY e.id
    )
    SELECT id, kind, created_at AS createdAt, substr(content_text, 1, 180) AS preview, nodeId,
      json_extract(payload_json, '$.stopReason') AS stopReason,
      json_extract(payload_json, '$.commit') AS "commit",
      CASE WHEN kind = 'test_result' THEN json_extract(payload_json, '$.history.exitCode') END AS exitCode,
      (kind = 'agent_artifact' OR (kind = 'test_result' AND json_extract(payload_json, '$.history.refId') IS NOT NULL)) AS hasDiff
    FROM history WHERE nodeId = ? OR (
      (? IS NULL OR COALESCE(json_extract(payload_json, '$.taskSourceEventId'), json_extract(payload_json, '$.requestEventId')) = ?)
      AND (? IS NULL OR (? = 1 AND nodeId IS NULL AND kind = 'agent_message')))
    ORDER BY id DESC LIMIT ?`, roomId, beforeId, roleId, roomId, beforeId, roleId, roomId, beforeId, roleId, scope.nodeId ?? null, scope.nodeId ?? null,
    scope.nodeId ?? null, scope.taskId ?? null, scope.taskId ?? null, scope.nodeId ?? null, scope.legacyAncestor ? 1 : 0, limit + 1);
    const entries = rows.slice(0, limit).map(({ id, kind, createdAt, preview, nodeId, stopReason, commit, exitCode, hasDiff }) => ({
      id, kind, createdAt, hasDiff: !!hasDiff,
      ...(preview && { preview }), ...(nodeId && { nodeId }), ...(stopReason && { stopReason }), ...(commit && { commit }),
      ...(exitCode != null && { exitCode }),
    }));
    return { entries, ...(rows.length > limit && { beforeId: entries.at(-1)!.id }) };
  }

  agentHistoryDetail(roomId: string, id: number): AgentHistoryDetail | undefined {
    const row = this.get<{ text: string | null; activity: string | null }>(`SELECT content_text AS text,
      CASE WHEN kind = 'agent_message' THEN json_extract(payload_json, '$.activity') END AS activity
      FROM events WHERE room_id = ? AND id = ? AND kind IN (${agentHistoryKinds}, ${agentHistorySystemKinds})`, roomId, id);
    if (!row) return;
    const activity = row.activity ? JSON.parse(row.activity) as TurnActivity : undefined;
    const tools = activity?.toolActivity?.length
      ? activity.toolActivity.map(({ title, kind, status }) => ({ title, kind, status }))
      : activity?.tool.map((title) => ({ title }));
    return { ...(row.text !== null && { text: row.text }), ...(tools?.length && { tools, toolCount: activity?.toolCount ?? tools.length }) };
  }

  workMilestones(roomId: string, taskId: number, afterId: number): WorkMilestone[] {
    // 只投影和该次委托有关的元数据，避免将工具输出和完整 Diff 带到进展栏。
    const rows = this.statement(`WITH ids AS (
      SELECT id FROM events WHERE room_id = $room AND id > $after AND json_extract(payload_json,'$.taskSourceEventId') = $task
        AND kind IN ('human_message','decision_requested','work_proposed','agent_assigned','work_inputs_bound','work_progress',
          'agent_artifact','test_result','work_audit','technical_result','commit_created','briefing')
        AND (kind <> 'agent_assigned' OR json_extract(payload_json,'$.planItemKey') IS NOT NULL)
        AND (kind <> 'human_message' OR json_extract(payload_json,'$.mode') IN ('steer','supplement')
          OR json_extract(payload_json,'$.cardId') IS NOT NULL)
      UNION SELECT $task
      UNION SELECT json_extract(payload_json,'$.proposalEventId') FROM events WHERE room_id=$room AND id=$task
    )
    SELECT id,kind,created_at AS createdAt,$task AS taskSourceEventId,
      substr(trim(COALESCE(json_extract(payload_json,'$.question'),json_extract(payload_json,'$.summary'),content_text,
        json_extract(payload_json,'$.commit'),'')),1,160) AS summary,
      json_extract(payload_json,'$.nodeId') AS nodeId,
      json_extract(payload_json,'$.planItemKey') AS planItemKey,
      coalesce(json_extract(payload_json,'$.tree'),json_extract(payload_json,'$.snapshot.worktreeTree')) AS tree,
      CASE WHEN kind='test_result' THEN CASE WHEN json_extract(payload_json,'$.timedOut') THEN -1
        ELSE coalesce(json_extract(payload_json,'$.code'),-1) END END AS exitCode,
      json_extract(payload_json,'$.verdict') AS verdict,json_extract(payload_json,'$.stage') AS stage
    FROM events WHERE room_id=$room AND id IN (SELECT id FROM ids) AND id>$after ORDER BY id`)
      .all({ room: roomId, task: taskId, after: afterId }) as unknown as WorkMilestone[];
    for (const entry of rows) {
      for (const key of ["nodeId", "planItemKey", "tree", "verdict", "stage", "exitCode"] as const) {
        if (entry[key] == null) delete entry[key];
      }
    }
    return rows;
  }

  acceptedEventId(roomId: string, taskId: number, acceptedAt: number) {
    return this.get<{id:number}>(`SELECT id FROM events WHERE room_id=? AND kind='technical_result'
      AND json_extract(payload_json,'$.taskSourceEventId')=? AND json_extract(payload_json,'$.acceptedAt')=?
      ORDER BY id DESC LIMIT 1`,roomId,taskId,acceptedAt)?.id;
  }

  roomMilestones(roomId: string, afterId: number): RoomMilestone[] {
    const kinds = Object.keys(roomMilestoneLabels);
    return this.all<RoomMilestone>(`SELECT id, kind, created_at AS createdAt, substr(trim(COALESCE(
        CASE kind WHEN 'decision_requested' THEN json_extract(payload_json, '$.question')
          WHEN 'briefing' THEN json_extract(payload_json, '$.summary') END, content_text, '')), 1, 160) AS summary
      FROM events WHERE room_id = ? AND id > ? AND kind IN (${kinds.map(() => "?").join(", ")})
        AND (kind <> 'human_message' OR json_extract(payload_json, '$.cardId') IS NULL)
        AND (kind <> 'test_result' OR json_extract(payload_json, '$.code') <> 0
          OR json_extract(payload_json, '$.timedOut') = 1 OR json_extract(payload_json, '$.signal') IS NOT NULL)
        AND (kind <> 'agent_message' OR json_extract(payload_json, '$.stopReason') <> 'end_turn'
          OR json_extract(payload_json, '$.emptyFailure') IS NOT NULL)
      ORDER BY id`, roomId, afterId, ...kinds).map((row) => ({
        ...row, summary: row.summary.trimStart().split(/\r?\n/, 1)[0]!.trim(),
      }));
  }

  roomEventCursor(roomId: string): number {
    return this.get<{ id: number }>("SELECT id FROM events WHERE room_id = ? ORDER BY id DESC LIMIT 1", roomId)?.id ?? 0;
  }

  /** Pre-focus V9 rooms: only an observed read-only direct ACP turn is proof of the addressee. */
  legacyConversation(room: RoomRecord): TaskState["conversation"] {
    // 去掉 h.id 的列亲和性，SQLite 才能按 direct_context_request 的 JSON 表达式等值查找。
    const rows = this.all<{ id: number; roleId: string | null }>(`SELECT h.id, CASE WHEN json_extract(h.payload_json,'$.mode')='work' THEN NULL ELSE (
      SELECT json_extract(p.payload_json,'$.roleId') FROM events p
      WHERE p.room_id=h.room_id AND p.kind='context_prepared' AND json_extract(p.payload_json,'$.requestEventId')=+h.id
        AND json_extract(p.payload_json,'$.tier')='direct' AND json_extract(p.payload_json,'$.access')='readonly'
      ORDER BY p.id DESC LIMIT 1) END AS roleId FROM events h
      WHERE h.room_id=? AND h.id>? AND h.kind='human_message' AND json_extract(h.payload_json,'$.cardId') IS NULL
      AND coalesce(json_extract(h.payload_json,'$.mode'),'') NOT IN ('steer','supplement')
      ORDER BY h.id DESC LIMIT 16`,
      room.id,room.taskState.taskSourceEventId ?? 0);
    const latest = rows[0];
    if (!latest?.roleId) return null;
    let anchorEventId = latest.id;
    for (const row of rows) {
      if (row.roleId !== latest.roleId) break;
      anchorEventId = row.id;
    }
    return {roleId: latest.roleId, requestEventId: latest.id, anchorEventId};
  }

  conversationStopReason(roomId: string, focus: NonNullable<TaskState["conversation"]>) {
    return this.get<{stopReason:string}>(`SELECT json_extract(payload_json,'$.stopReason') AS stopReason FROM events
      WHERE room_id=? AND actor_id=? AND kind='agent_message' AND json_extract(payload_json,'$.sideDiscussion')=1
      AND json_extract(payload_json,'$.requestEventId')=? ORDER BY id DESC LIMIT 1`,
      roomId,focus.roleId,focus.requestEventId)?.stopReason;
  }

  /** A resume click is not permission to repeat an uncertain write. Keep even a previous unresolved attempt in scope. */
  directResumeAccess(room: RoomRecord, focus: NonNullable<TaskState["conversation"]>): "readonly" | "edit" | "reconcile" {
    const edit = this.get<{ uncertain: number }>(`SELECT max(NOT EXISTS (
      SELECT 1 FROM events r WHERE r.room_id=p.room_id AND r.actor_id=? AND r.kind='agent_message'
        AND json_extract(r.payload_json,'$.sideDiscussion')=1 AND json_extract(r.payload_json,'$.requestEventId')=?
        AND json_extract(r.payload_json,'$.turnId')=json_extract(p.payload_json,'$.turnId')
        AND json_extract(r.payload_json,'$.mayHaveWritten')=0
    )) AS uncertain FROM events p WHERE p.room_id=? AND p.kind='context_prepared'
        AND json_extract(p.payload_json,'$.tier')='direct' AND json_extract(p.payload_json,'$.roleId')=?
        AND json_extract(p.payload_json,'$.requestEventId')=? AND json_extract(p.payload_json,'$.access')='edit'
      GROUP BY p.room_id`, focus.roleId, focus.requestEventId, room.id, focus.roleId, focus.requestEventId);
    if (edit) return edit.uncertain ? "reconcile" : "edit";
    const original = this.get<{ access: string | null }>("SELECT json_extract(payload_json,'$.directAccess') AS access FROM events WHERE room_id=? AND id=? AND kind='human_message'", room.id, focus.requestEventId);
    // The daemon writes context_prepared before submitting an edit prompt. Older direct requests were read-only.
    return original?.access === "edit" ? "edit" : "readonly";
  }

  conversationReplies(roomId: string, focus: NonNullable<TaskState["conversation"]>) {
    return this.all<{id:number; requestEventId:number; stopReason:string}>(`SELECT id,
      json_extract(payload_json,'$.requestEventId') AS requestEventId, json_extract(payload_json,'$.stopReason') AS stopReason
      FROM events WHERE room_id=? AND actor_id=? AND kind='agent_message'
        AND json_extract(payload_json,'$.sideDiscussion')=1
        AND json_extract(payload_json,'$.requestEventId') BETWEEN ? AND ? ORDER BY id DESC LIMIT 3`,
      roomId,focus.roleId,focus.anchorEventId,focus.requestEventId);
  }

  workAuditEvent(roomId: string, source: number, nodeId: string, revision: number) {
    return this.get<{id:number}>("SELECT id FROM events WHERE room_id=? AND kind='work_audit' AND json_extract(payload_json,'$.taskSourceEventId')=? AND json_extract(payload_json,'$.nodeId')=? AND json_extract(payload_json,'$.acceptanceRevision')=? ORDER BY id DESC LIMIT 1",roomId,source,nodeId,revision);
  }

  unconfirmedWrites(roomId: string, source: number, afterId: number) {
    return this.all<{id:number; nodeId:string | null}>(`SELECT p.id AS id,json_extract(p.payload_json,'$.nodeId') AS nodeId
      FROM events AS p WHERE p.room_id=? AND p.id>? AND p.kind='context_prepared'
      AND json_extract(p.payload_json,'$.taskSourceEventId')=? AND json_extract(p.payload_json,'$.access')='edit'
      AND json_extract(p.payload_json,'$.tier') IN ('subagent','astra') AND NOT EXISTS (
        SELECT 1 FROM events AS reply WHERE reply.room_id=p.room_id AND reply.id>p.id AND reply.kind='agent_message'
        AND json_extract(reply.payload_json,'$.turnId')=json_extract(p.payload_json,'$.turnId')
        AND json_extract(reply.payload_json,'$.stopReason') <> 'provider_error') ORDER BY p.id`,roomId,afterId,source);
  }

  workProposal(room: RoomRecord): RoomEvent | undefined {
    if (room.taskState.organization?.phase !== "done" || !room.taskState.taskSourceEventId) return;
    const row = this.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND kind = 'work_proposed'
      AND json_extract(payload_json, '$.taskSourceEventId') = ? AND id > ? ORDER BY id DESC LIMIT 1`,
      room.id, room.taskState.taskSourceEventId, room.taskState.proposalsClearedThrough ?? 0);
    return row && decodeEvent(row);
  }

  dialogueProposal(room: RoomRecord, roleId: string): RoomEvent | undefined {
    const after = Math.max(room.taskState.taskSourceEventId ?? 0, room.taskState.organization?.conversationPlanEventId ?? 0,
      room.taskState.proposalsClearedThrough ?? 0);
    const row = this.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id=?
      AND (actor_id IN (?,?) OR json_extract(payload_json,'$.astraRoleId')=?) AND kind='work_proposed'
      AND json_extract(payload_json,'$.scope')='dialogue' AND id>?
      ORDER BY id DESC LIMIT 1`, room.id, roleId, room.taskState.team?.neonRoleId ?? null, roleId, after);
    if (row) return decodeEvent(row);
    // Before proposal actions were available, a successful answer to an explicit request for a plan was the only record.
    const replies = this.all<{id: number; request: string}>(`SELECT r.id, h.content_text AS request
      FROM events r JOIN events h ON h.room_id=r.room_id AND h.id=json_extract(r.payload_json,'$.requestEventId')
      WHERE r.room_id=? AND r.actor_id=? AND r.kind='agent_message' AND h.kind='human_message'
      AND json_extract(r.payload_json,'$.sideDiscussion')=1 AND json_extract(r.payload_json,'$.stopReason')='end_turn'
      AND json_extract(r.payload_json,'$.requestEventId') IS NOT NULL
      AND json_extract(r.payload_json,'$.externalHistory') IS NULL
      AND r.id>? AND r.content_text<>'' ORDER BY r.id DESC LIMIT 16`,
      room.id, roleId, after);
    for (const { id, request } of replies) {
      if (/(?:后续.{0,12}(?:怎么做|如何推进)|(?:给|说|谈|讲|写|出|提供).{0,16}(?:方案|计划|思路)|怎么改|how (?:should|would) (?:we|you) proceed)/iu.test(request)) {
        return this.getEvent(room.workspaceId, id);
      }
    }
  }

  requestReceipt(roomId: string, id: string) {
    return this.get<{ digest: string; json: string }>("SELECT digest, response_json AS json FROM room_requests WHERE room_id = ? AND request_id = ?", roomId,id);
  }

  writeRequestReceipt(roomId: string, id: string, digest: string, result: unknown) {
    this.statement(`INSERT INTO room_requests VALUES (?,?,?,?) ON CONFLICT(room_id,request_id) DO UPDATE SET response_json = excluded.response_json
      WHERE digest = excluded.digest`).run(roomId, id, digest, JSON.stringify(result));
  }

  stoppedDialogueRequests(roomId: string, afterId: number, throughId: number) {
    return new Set(this.all<{ request: number }>(`SELECT json_extract(payload_json,'$.requestEventId') AS request
      FROM events WHERE room_id=? AND id>? AND id<=? AND kind='stopped' AND json_extract(payload_json,'$.beforePrompt')=1`,
      roomId, afterId, throughId).map(row => row.request));
  }

  /** Public context candidates. The event cutoff is applied before every bounded selection. */
  contextHistory(roomId: string, throughEventId: number, sourceEventIds: number[] = [], afterEventId = 0): RoomEvent[] {
    const rows = this.statement(`WITH messages AS (
      SELECT id FROM events WHERE room_id = $room AND id > $after AND id <= $through
        AND kind = 'human_message' AND content_text <> '' ORDER BY id DESC LIMIT 16
    ), updates AS (
      SELECT id FROM events WHERE room_id = $room AND id > $after AND id <= $through
        AND (kind IN ('decision_requested', 'briefing', 'test_result', 'commit_created', 'work_proposed', 'work_audit', 'technical_result') OR
          (kind = 'agent_message' AND actor_id IN (
            SELECT json_extract(task_state_json, '$.team.neonRoleId') FROM rooms WHERE id = $room
            UNION ALL SELECT json_extract(task_state_json, '$.team.astraRoleId') FROM rooms WHERE id = $room
          ))) ORDER BY id DESC LIMIT 12
    ), pinned AS (
      SELECT id FROM events WHERE room_id = $room AND id <= $through AND id IN (SELECT value FROM json_each($sources)) AND kind IN
        ('human_message', 'agent_message', 'briefing', 'decision_requested', 'test_result', 'commit_created', 'agent_assigned',
         'work_inputs_bound', 'work_proposed', 'work_audit', 'technical_result')
    )
    SELECT ${eventFields}, CASE WHEN kind <> 'agent_message' OR $after > 0 THEN payload_json
      ELSE json_object('externalHistory',json_extract(payload_json,'$.externalHistory'),
        'historyIds',json_extract(payload_json,'$.historyIds'),
        'requestEventId',json_extract(payload_json,'$.requestEventId')) END AS payloadJson
    FROM events WHERE id IN (
      SELECT id FROM messages UNION ALL SELECT id FROM updates UNION ALL SELECT id FROM pinned
    ) ORDER BY id`).all({ $room: roomId, $after: afterEventId, $through: throughEventId,
      $sources: JSON.stringify(sourceEventIds) }) as EventRow[];
    return rows.map(decodeEvent);
  }

  workAssignments(roomId: string, throughEventId: number, sourceEventIds: number[]) {
    if (!sourceEventIds.length) return [];
    return this.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE id IN (
      SELECT max(id) FROM events WHERE room_id=? AND id<=? AND kind IN ('agent_assigned','work_inputs_bound')
      AND json_extract(payload_json,'$.planItemKey') IS NOT NULL
      AND json_extract(payload_json,'$.taskSourceEventId') IN (SELECT value FROM json_each(?))
      GROUP BY json_extract(payload_json,'$.nodeId') ORDER BY max(id) DESC LIMIT 16
    ) ORDER BY id DESC`,roomId,throughEventId,JSON.stringify(sourceEventIds)).map(decodeEvent);
  }

  recallContext(roomId: string, throughEventId: number, query: string, limit = 8): RoomEvent[] {
    const terms = query.toLowerCase().match(/\p{Script=Han}+|[a-z][a-z0-9_$-]{2,}/gu) ?? [];
    const tokens = [...new Set(terms.flatMap(term => {
      const chars = [...term];
      return /\p{Script=Han}/u.test(term) ? chars.slice(1).map((_, index) => chars.slice(index, index + 2).join("")) : [term];
    }))].slice(0, 48);
    if (!tokens.length) return [];
    const match = tokens.map(token => buildSearchMatch(token)).filter(Boolean).join(" OR ");
    return this.all<EventRow>(`SELECT ${eventColumns.split(", ").map(column => "e." + column).join(", ")}
      FROM room_search_fts AS f
      JOIN room_search_entries AS entry ON entry.id = f.rowid
      JOIN events AS e ON e.id = entry.event_id AND e.room_id = entry.room_id
      WHERE room_search_fts MATCH ? AND e.room_id = ? AND e.id <= ? AND e.kind = 'human_message' AND ${unrecorded}
      ORDER BY bm25(room_search_fts), e.id DESC LIMIT ?`, match, roomId, throughEventId, limit)
      .map(decodeEvent);
  }

  workVerificationEvent(roomId: string, taskSourceEventId: number, tree: string, acceptanceRevision: number,
    command: WorkerTestEvidence["command"], throughEventId = Number.MAX_SAFE_INTEGER): RoomEvent | undefined {
    const row = this.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND id <= ?
      AND kind = 'test_result' AND json_extract(payload_json, '$.taskSourceEventId') = ?
      AND json_extract(payload_json, '$.tree') = ? AND json_extract(payload_json, '$.acceptanceRevision') = ?
      AND json_extract(payload_json, '$.command') = ? ORDER BY id DESC LIMIT 1`,
    roomId, throughEventId, taskSourceEventId, tree, acceptanceRevision, JSON.stringify(command));
    return row && decodeEvent(row);
  }

  /** Receipt identity comes from the original reply; current node summaries never enrich history. */
  taskAttemptReceipts(roomId: string, taskSourceEventId: number, throughEventId: number, limit = 24): WorkAttemptReceipt[] {
    const replies = this.all<{
      id: number; roleId: string; turnId: string; nodeId: string | null; stopReason: string | null;
      summary: string | null; summaryTruncated: number; testJson: string | null;
    }>(`SELECT e.id, e.actor_id AS roleId, json_extract(e.payload_json, '$.turnId') AS turnId,
      COALESCE(json_extract(e.payload_json, '$.nodeId'), json_extract(e.payload_json, '$.instanceId')) AS nodeId,
      json_extract(e.payload_json, '$.stopReason') AS stopReason, substr(e.content_text, 1, 640) AS summary,
      length(e.content_text) > 640 AS summaryTruncated, a.test_json AS testJson
      FROM events AS e LEFT JOIN worker_attempts AS a
        ON a.turn_id = json_extract(e.payload_json, '$.turnId') AND a.room_id = e.room_id AND a.role_id = e.actor_id
      WHERE e.room_id = ? AND e.id <= ? AND e.kind = 'agent_message'
        AND json_extract(e.payload_json,'$.externalHistory') IS NULL
        AND json_extract(e.payload_json, '$.turnId') IS NOT NULL
        AND COALESCE(json_extract(e.payload_json, '$.taskSourceEventId'), json_extract(e.payload_json, '$.requestEventId')) = ?
      ORDER BY e.id DESC LIMIT ?`, roomId, throughEventId, taskSourceEventId, limit);
    return replies.reverse().map(row => {
      const receipt: WorkAttemptReceipt = {
        replyEventId: row.id, turnId: row.turnId, roleId: row.roleId, taskSourceEventId,
        ...(row.nodeId && { nodeId: row.nodeId }), stopReason: row.stopReason ?? "unknown",
        summary: row.summary ?? "", summaryTruncated: !!row.summaryTruncated,
        verification: { state: "unknown" },
      };
      if (row.stopReason !== "end_turn" || !row.nodeId) return receipt;
      const next = this.get<{ id: number | null }>(`SELECT MIN(id) AS id FROM events WHERE room_id = ? AND id > ?
        AND kind = 'agent_message'
        AND COALESCE(json_extract(payload_json, '$.nodeId'), json_extract(payload_json, '$.instanceId')) = ?
        AND json_extract(payload_json, '$.turnId') IS NOT NULL`, roomId, row.id, row.nodeId)?.id;
      const events = this.all<EventRow>(`SELECT ${eventColumns} FROM events WHERE room_id = ? AND id > ? AND id <= ?
        AND kind IN ('test_result', 'agent_artifact') AND json_extract(payload_json, '$.nodeId') = ?
        AND COALESCE(json_extract(payload_json, '$.taskSourceEventId'), json_extract(payload_json, '$.requestEventId')) = ?
        AND (json_extract(payload_json, '$.turnId') = ? OR
          (json_extract(payload_json, '$.turnId') IS NULL AND id < ?))
        ORDER BY id`, roomId, row.id, throughEventId, row.nodeId, taskSourceEventId, row.turnId,
        next ?? Number.MAX_SAFE_INTEGER).map(decodeEvent);
      const savedTest = row.testJson ? JSON.parse(row.testJson) as WorkerTestEvidence : undefined;
      const checks = events.filter(event => {
        if (event.kind !== "test_result") return false;
        const payload = event.payload as {
          turnId?: string; tree?: string; command?: WorkerTestEvidence["command"]; code?: number;
          exitCode?: number; timedOut?: boolean;
        };
        if (!payload.tree || !payload.command || (!payload.timedOut && payload.exitCode === undefined && payload.code === undefined)) return false;
        return payload.turnId === row.turnId || savedTest && payload.tree === savedTest.tree &&
          JSON.stringify(payload.command) === JSON.stringify(savedTest.command) &&
          (payload.exitCode ?? (payload.timedOut ? -1 : payload.code ?? -1)) === savedTest.exitCode;
      });
      if (checks.length === 1) {
        const check = checks[0]!;
        const payload = check.payload as {
          tree: string; command: WorkerTestEvidence["command"]; code?: number; exitCode?: number; timedOut?: boolean;
        };
        receipt.verification = { state: "recorded", eventId: check.id, command: payload.command,
          tree: payload.tree, exitCode: payload.exitCode ?? (payload.timedOut ? -1 : payload.code ?? -1),
          timedOut: !!payload.timedOut };
      }
      const artifacts = events.filter(event => event.kind === "agent_artifact");
      if (artifacts.length === 1) {
        const artifact = artifacts[0]!;
        const { commit } = artifact.payload as { commit: string };
        receipt.artifact = { eventId: artifact.id, commit };
      }
      return receipt;
    });
  }

  getEvent(workspaceId: string, eventId: number): RoomEvent | undefined {
    const row = this.get<EventRow>(`SELECT ${eventColumns} FROM events WHERE workspace_id = ? AND id = ?`, workspaceId, eventId);
    return row && decodeEvent(row);
  }

  hasMemoryUndo(roomId: string, eventId: number): boolean {
    return this.get("SELECT 1 FROM events WHERE room_id = ? AND kind = 'memory.undone' AND json_extract(payload_json, '$.eventId') = ? LIMIT 1",
      roomId, eventId) !== undefined;
  }

  hasMemoryUpdate(id: number, entryId: string): boolean {
    return !!this.get(`SELECT 1 FROM events WHERE id=? AND kind='memory.updated'
      AND json_extract(payload_json,'$.entryId')=?`,id,entryId);
  }

  // 直聊和工程共用回执。保留旧命中的身份用于核对，不把旧授权带到下一轮。
  historyReadAt(roomId: string, roleId: string, cursor: number): number[] {
    const row = this.get<{ ids: string }>(`SELECT json_extract(payload_json,'$.historyIds') AS ids FROM events
      WHERE room_id=? AND actor_id=? AND id>? AND kind='agent_message' AND json_extract(payload_json,'$.externalHistory')=1
        AND json_extract(payload_json,'$.contextDelivery.throughEventId')=? ORDER BY id DESC LIMIT 1`, roomId,roleId,cursor,cursor);
    return row?.ids ? JSON.parse(row.ids) : [];
  }

  visibleHistory(roomId: string, ids: number[], through: number) {
    return ids.length > 0 && this.historyByIds(roomId,ids,through).length === ids.length;
  }

  withdrawnMessage(event: RoomEvent) {
    const id = event.kind === "human_message" || event.kind === "memory.confirmed" ? event.id :
      event.kind === "agent_message" ? (event.payload as {requestEventId?:number} | undefined)?.requestEventId : undefined;
    return id != null && this.withdrawnSource(id,true);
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

  getRoomRoleSession(roomId: string, roleId: string): RoomRoleSessionRecord | undefined {
    const row = this.get<SessionRow>(`SELECT ${sessionColumns} FROM room_role_sessions WHERE room_id = ? AND role_id = ?`,
      roomId, roleId);
    return row && decodeSession(row);
  }

  listRoomRoleSessions(roomId: string): RoomRoleSessionRecord[] {
    return this.all<SessionRow>(`SELECT ${sessionColumns} FROM room_role_sessions WHERE room_id = ? ORDER BY role_id`, roomId)
      .map(decodeSession);
  }

  getDialogueSession(roomId: string, roleId: string): RoomRoleSessionRecord | undefined {
    const row = this.get<{ checkpoint: string }>(
      "SELECT checkpoint_json AS checkpoint FROM room_dialogue_sessions WHERE room_id=? AND role_id=?", roomId, roleId);
    return row && JSON.parse(row.checkpoint) as RoomRoleSessionRecord;
  }

  dialogueAccessAt(roomId: string, roleId: string, cursor: number) {
    return this.get<{ access: "edit" | "readonly" }>(`SELECT json_extract(payload_json,'$.access') AS access
      FROM events WHERE room_id=? AND id>? AND kind='context_prepared'
        AND json_extract(payload_json,'$.tier')='direct' AND json_extract(payload_json,'$.roleId')=?
        AND json_extract(payload_json,'$.throughEventId')=? ORDER BY id LIMIT 1`, roomId, cursor, roleId, cursor)?.access;
  }

  putDialogueSession(session: RoomRoleSessionRecord): void {
    this.statement(`INSERT INTO room_dialogue_sessions VALUES (?,?,?)
      ON CONFLICT (room_id, role_id) DO UPDATE SET checkpoint_json=excluded.checkpoint_json`)
      .run(session.roomId, session.roleId, JSON.stringify(session));
  }

  resetDialogueSession(roomId: string, roleId: string): void {
    this.statement("DELETE FROM room_dialogue_sessions WHERE room_id=? AND role_id=?").run(roomId, roleId);
  }

  putRoomRoleSession(session: RoomRoleSessionRecord): void {
    this.statement(`INSERT INTO room_role_sessions (room_id, role_id, acp_session_id, cwd, profile_version, override_json,
      last_seen_event_id, routing_context, session_status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (room_id, role_id) DO UPDATE SET acp_session_id = excluded.acp_session_id, cwd = excluded.cwd,
        profile_version = excluded.profile_version, override_json = excluded.override_json, last_seen_event_id = excluded.last_seen_event_id,
        routing_context = excluded.routing_context, session_status = excluded.session_status, updated_at = excluded.updated_at`)
      .run(session.roomId, session.roleId, session.acpSessionId ?? null, session.cwd ?? null, session.profileVersion,
        JSON.stringify(session.override) ?? null, session.lastSeenEventId ?? null, session.routingContext ?? null, session.sessionStatus, session.updatedAt);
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
    const indexedText = indexSearchText(`${item.title}\n${item.rawText}`);
    const row = this.statement(`INSERT INTO memory_items (workspace_id, room_id, source_event_id, source_kind, title,
      raw_text, indexed_text, file_refs_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, source_event_id, source_kind) DO UPDATE SET title = excluded.title,
        raw_text = excluded.raw_text, indexed_text = excluded.indexed_text, file_refs_json = excluded.file_refs_json
      RETURNING id`).get(item.workspaceId, roomId ?? null, item.sourceEventId ?? null, item.sourceKind, item.title,
      item.rawText, indexedText, JSON.stringify(item.fileRefs ?? []), Date.now()) as { id: number };
    this.onKnowledgeChange?.(row.id);
    return row.id;
  }

  private knowledgeRows(context: MemoryContext, scope: MemoryScopeFilter, limit: number, offset: number,
    archive: "active" | "archived" | "all" = "active"): KnowledgeDocRow[] {
    const visible = visibleMemory(context, scope, "doc");
    const archived = archive === "active" ? " AND doc.archived_at IS NULL" : archive === "archived" ? " AND doc.archived_at IS NOT NULL" : "";
    return this.all<KnowledgeDocRow>(`SELECT ${knowledgeDocColumns} FROM knowledge_docs AS doc WHERE ${visible.sql}${archived}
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
    return this.all<{ docId: string; title: string; workspaceId: string; updatedAt: number }>(`SELECT doc.id AS docId, doc.title,
      doc.workspace_id AS workspaceId, doc.updated_at AS updatedAt FROM knowledge_docs AS doc
      WHERE doc.archived_at IS NULL AND doc.id NOT LIKE '${memoryProfileDocPrefix}%'
      ${workspaceId ? "AND doc.workspace_id = ?" : ""} ORDER BY doc.updated_at, doc.id`, ...(workspaceId ? [workspaceId] : []));
  }

  archiveKnowledgeDocs(docIds: readonly string[], archivedAt: number): number {
    if (!docIds.length) return 0;
    return Number(this.statement(`UPDATE knowledge_docs SET archived_at = ? WHERE archived_at IS NULL
      AND id IN (SELECT value FROM json_each(?))`).run(archivedAt, JSON.stringify(docIds)).changes);
  }

  setKnowledgeArchived(docId: string, archivedAt: number | null): boolean {
    return this.statement("UPDATE knowledge_docs SET archived_at = ? WHERE id = ?").run(archivedAt, docId).changes === 1;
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

  proposeMemory(key: string, content: string, reason: string, source?: RoomEvent,
    target: MemoryCandidate["target"] = "preference", previous?: MemoryCandidate["previous"]) {
    const snapshot = previous ? JSON.stringify(previous) : null;
    // 已经处理的旧请求不能换种说法再次弹出。原条目换版后的新请求仍可产生新选择。
    const alternatives = this.all<{content:string; state:string}>(`SELECT content,state FROM memory_candidates
      WHERE target=? AND coalesce(workspace_id,'')=? AND key=?
        AND (state='pending' OR source_event_id=? OR previous_json IS ?)`,
      target, source?.workspaceId ?? "", key, source?.id ?? null, snapshot);
    const compare = target === "preference" && key.startsWith("reply-");
    const prior = alternatives.find(item => item.content === content || compare && samePreference(item.content, content));
    if (prior) return prior.state === "pending";
    const { changes } = this.statement(`INSERT INTO memory_candidates(target,key,workspace_id,room_id,source_event_id,content,reason,created_at,previous_json)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(target, key, source?.workspaceId ?? null,
      source?.roomId ?? null, source?.id ?? null, content, reason, Date.now(), snapshot);
    if (changes) this.onCandidatesChanged?.();
    return true;
  }

  // 候选只在来源项目展示。个人偏好一旦生效，各项目基于旧版本的建议一并失效。
  retireCandidates(target: MemoryCandidate["target"], workspaceId: string | undefined, key: string) {
    const { changes } = this.statement(`UPDATE memory_candidates SET state='dismissed'
      WHERE state='pending' AND target=? AND key=? AND (target='preference' OR workspace_id=?)`)
      .run(target, key, workspaceId ?? null);
    if (changes) this.onCandidatesChanged?.();
  }

  private retireLegacyCandidates() {
    // 旧建议没有原条目快照，不能用它替换随后生效或已经撤销的偏好。
    this.statement(`UPDATE memory_candidates AS c SET state='dismissed'
      WHERE c.state='pending' AND c.target='preference' AND c.previous_json IS NULL AND EXISTS (
        SELECT 1 FROM events AS change WHERE change.kind='memory.updated'
          AND json_extract(change.payload_json,'$.entryId')=? || c.key
          AND (change.id > coalesce(c.source_event_id,0) OR
            json_extract(change.payload_json,'$.action')='upsert' AND NOT EXISTS (
              SELECT 1 FROM events AS undid WHERE undid.kind='memory.undone' AND undid.room_id=change.room_id
                AND json_extract(undid.payload_json,'$.eventId')=change.id)))`).run(memoryProfileDocPrefix + "preference:");
  }

  candidateCount(workspaceId: string) {
    return this.get<{ count: number }>(`SELECT count(*) AS count FROM memory_candidates
      WHERE ${pendingCandidate}`,workspaceId)!.count;
  }

  candidates(workspaceId: string): MemoryCandidate[] {
    return this.all<CandidateRow>(`SELECT ${candidateColumns} FROM memory_candidates
      WHERE ${pendingCandidate} ORDER BY id DESC`, workspaceId)
      .map(decodeCandidate);
  }

  decideCandidate(id: number, workspaceId: string, state: "accepted" | "dismissed") {
    const row = this.get<CandidateRow>(`UPDATE memory_candidates SET state=?
      WHERE id=? AND ${pendingCandidate}
      RETURNING ${candidateColumns}`, state, id, workspaceId);
    return row && decodeCandidate(row);
  }

  memorySourceUsed(sourceId: number): boolean {
    // 包括已经撤销的写入，防止重启或重复投递使它再次生效。
    return !!this.get(`SELECT 1 FROM events WHERE kind='memory.updated'
      AND json_extract(payload_json,'$.provenance.sourceEventId')=? UNION ALL
      SELECT 1 FROM memory_candidates WHERE source_event_id=? AND target='preference' AND state<>'pending' LIMIT 1`, sourceId, sourceId);
  }

  withdrawnSource(sourceId: number, wholeMessage = false): boolean {
    const writes = this.all<{ id: number; roomId: string; entryId: string }>(`SELECT id, room_id AS roomId,
      json_extract(payload_json,'$.entryId') AS entryId FROM events WHERE kind='memory.updated'
      AND json_extract(payload_json,'$.provenance.sourceEventId') IN (
        SELECT ? UNION ALL SELECT id FROM events WHERE kind='memory.confirmed'
          AND json_extract(payload_json,'$.sourceEventId')=?)`, sourceId, sourceId);
    // 同一条原话可明确保存多项。整段交接须避开任一已撤销项，其余条目仍可按键生效。
    const withdrawn = (write: typeof writes[number]) => this.hasMemoryUndo(write.roomId, write.id) || this.hasNewerMemoryUpdate(write.entryId, write.id);
    if (!wholeMessage) return writes.length > 0 && writes.every(withdrawn);
    // 跨房确认后若确认房间已删除，候选仍保留在原房间，不能把原话重新当作未处理的历史。
    return writes.some(withdrawn) || !!this.get(`SELECT 1 FROM memory_candidates c
      WHERE c.source_event_id=? AND c.state='accepted' AND NOT EXISTS (
        SELECT 1 FROM events confirmation WHERE confirmation.kind='memory.confirmed'
          AND json_extract(confirmation.payload_json,'$.sourceEventId')=c.source_event_id
          AND json_extract(confirmation.payload_json,'$.candidateId')=c.id) LIMIT 1`, sourceId);
  }

  revokedSince(workspaceId: string, after: number): boolean {
    // 新树的实测回执不否定旧树当时的结果。只有撤销、删除或更正条目才让宿主丢弃旧上下文。
    return !!this.get(`SELECT 1 FROM events WHERE id>? AND
      (kind='memory.undone' OR kind='memory.updated' AND json_type(payload_json,'$.before') IS NOT NULL
        AND json_extract(payload_json,'$.provenance.kind') IS NOT 'observed')
      AND (workspace_id=? OR json_extract(payload_json,'$.target')='preference') LIMIT 1`, after, workspaceId);
  }

  preferenceRevision(key: string) {
    // 撤销也划分版本。撤销前的一次要求不能和撤销后的新请求一起计为“反复提出”。
    return this.get<{revision:number}>(`SELECT coalesce(max(coalesce(undone.id, saved.id)),0) AS revision
      FROM events saved LEFT JOIN events undone ON undone.room_id=saved.room_id AND undone.kind='memory.undone'
        AND json_extract(undone.payload_json,'$.eventId')=saved.id
      WHERE saved.kind='memory.updated' AND json_extract(saved.payload_json,'$.entryId')=?`,
      memoryProfileDocPrefix + "preference:" + key)!.revision;
  }

  previousPreference(source: RoomEvent, phrase: string): boolean {
    const { key, value } = preferenceKind(phrase);
    const variants: Record<string,string[]> = { 结论:["结论","重点"], 依据:["依据","证据"], 中文:["中文","汉语"],
      英文:["英文","英语"], 日文:["日文","日语"], 简短:["简短","简洁","简明","简要"], 详细:["详细","详尽"] };
    const match = (variants[value] ?? [value]).map(buildSearchMatch).join(" OR ");
    // FTS 仅用于缩小查询。回放原句，与本轮共用同一套临时、引述、疑问及凭据过滤。
    const rows = this.statement(`SELECT e.content_text AS text, r.handle FROM room_search_fts AS f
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
    const rows = this.all<Omit<MemoryProfileEvidence, "provenance"> & { provenanceJson: string }>(`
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
      const indexedSection = (path: string, heading: string, text: string) => indexSearchText(`${keywords}${path}\n${heading}\n${text}`);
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
      this.onKnowledgeChange?.();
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

  searchScopedMemory(context: MemoryContext, query: string, scope: MemoryScopeFilter, limit = 20, offset = 0,
    throughEventId = Number.MAX_SAFE_INTEGER, archive: "active" | "archived" | "all" = "all"): ScopedMemoryHit[] {
    const match = buildSearchMatch(query);
    if (!match) return [];
    const visible = visibleMemory(context, scope, "item");
    const archived = archive === "all" ? "" : archive === "active"
      ? " AND (item.doc_id IS NULL OR NOT EXISTS (SELECT 1 FROM knowledge_docs AS doc WHERE doc.id = item.doc_id AND doc.archived_at IS NOT NULL))"
      : " AND EXISTS (SELECT 1 FROM knowledge_docs AS doc WHERE doc.id = item.doc_id AND doc.archived_at IS NOT NULL)";
    return this.all<ScopedMemoryRow>(`SELECT ${scopedMemoryColumns} FROM memory_fts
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
    return this.all<ScopedMemoryRow>(`SELECT ${scopedMemoryColumns} FROM memory_items AS item
      WHERE item.id IN (SELECT value FROM json_each(?)) AND ${visible.sql}${archived}
        AND (item.source_event_id IS NULL OR item.source_event_id <= ?)`, JSON.stringify(ids), ...visible.values, through)
      .map(decodeScopedMemory);
  }

  historyMatches(roomId: string, query: string, through: number, limit: number) {
    const match = buildSearchMatch(query);
    if (!match) return [];
    const rows = this.all<{id:number}>(`SELECT e.id FROM room_search_fts f
      JOIN room_search_entries hit ON f.rowid=hit.id JOIN events e ON e.id=hit.event_id
      WHERE room_search_fts MATCH ? AND e.room_id<>? AND e.id<=? AND ${reusableHistory}
      ORDER BY bm25(room_search_fts),e.id DESC LIMIT ?`, match, roomId, through, limit * 3);
    const hits = this.historyByIds(roomId, rows.map(r => r.id), through);
    return hits.slice(0, limit);
  }

  // 跨项目只读入口与 visibleMemory 隔离，查到来源不授予修改、删除或派工权限。
  historyByIds(roomId: string, ids: number[], through: number): ScopedMemoryHit[] {
    const rows = this.all<{ id: number; workspaceId: string; roomId: string; title: string; workspaceName: string;
      body: string; createdAt: number }>(`SELECT e.id,e.workspace_id AS workspaceId,e.room_id AS roomId,
        r.title,w.name AS workspaceName,e.content_text AS body,e.created_at AS createdAt
      FROM json_each(?) AS wanted JOIN events e ON e.id=wanted.value
      JOIN rooms r ON r.id=e.room_id JOIN workspaces w ON w.id=e.workspace_id
      WHERE e.room_id<>? AND e.id<=? AND ${reusableHistory}
      ORDER BY wanted.key`, JSON.stringify(ids), roomId, through);
    return rows.filter(row => !sensitive(row.body) && !sensitive(row.title)).map(({body,...record}) => ({
      ...record, scope:"room", sourceEventId:record.id, sourceKind:"message", snippet:body.slice(0,240),
    }));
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
